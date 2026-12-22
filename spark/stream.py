from itertools import chain

import psycopg
from pyspark.sql import SparkSession, functions as F

DB = "host=postgis dbname=transport user=transport password=transport"
SCHEMA = """
    vehicle_id STRING, route_id STRING, observed_at STRING, planned_at DOUBLE,
    lon DOUBLE, lat DOUBLE, speed_kmh DOUBLE, bearing DOUBLE, next_stop STRING
"""
UPSERT = """
    INSERT INTO spb_live
        (vehicle_id, route_id, observed_at, speed_kmh, bearing, next_stop, delay_sec, avg_speed, geom)
    VALUES (%s,%s,%s,%s,%s,%s,%s,%s,ST_SetSRID(ST_MakePoint(%s,%s),4326))
    ON CONFLICT (vehicle_id) DO UPDATE SET
        route_id = EXCLUDED.route_id, observed_at = EXCLUDED.observed_at,
        speed_kmh = EXCLUDED.speed_kmh, bearing = EXCLUDED.bearing,
        next_stop = EXCLUDED.next_stop, delay_sec = EXCLUDED.delay_sec,
        avg_speed = EXCLUDED.avg_speed, geom = EXCLUDED.geom
    WHERE EXCLUDED.observed_at >= spb_live.observed_at
"""


def write_partition(rows):
    first = next(rows, None)
    if first is None:
        return
    with psycopg.connect(DB) as db, db.cursor() as cursor:
        cursor.executemany(UPSERT, chain([first], rows))


def save_positions(batch, _batch_id):
    positions = batch.select(
        "vehicle_id", "latest.route_id",
        F.date_format("latest.observed_at", "yyyy-MM-dd'T'HH:mm:ss.SSSSSS'Z'").alias("gps_time"),
        "latest.speed_kmh", "latest.bearing", "latest.next_stop",
        F.round(F.col("latest.observed_at").cast("double") - F.col("latest.planned_at")).cast("int"),
        F.round("avg_speed", 1), "latest.lon", "latest.lat",
    )
    positions.sortWithinPartitions("vehicle_id", "gps_time").foreachPartition(write_partition)


def main():
    spark = SparkSession.builder.appName("Petersburg bus telemetry").getOrCreate()
    spark.sparkContext.setLogLevel("WARN")
    spark.conf.set("spark.sql.session.timeZone", "UTC")
    with psycopg.connect(DB) as db:
        route_ids = [r[0] for r in db.execute("SELECT route_id FROM spb_routes")]
    events = (
        spark.readStream.format("kafka")
        .option("kafka.bootstrap.servers", "kafka:9092")
        .option("subscribe", "bus.gps")
        .option("startingOffsets", "earliest")
        .option("maxOffsetsPerTrigger", 60000)
        .load()
        .select(F.from_json(F.col("value").cast("string"), SCHEMA).alias("event"))
        .select("event.*")
        .withColumn("observed_at", F.try_to_timestamp("observed_at"))
        .where(
            F.col("vehicle_id").isNotNull()
            & F.col("route_id").isin(route_ids)
            & F.col("next_stop").isNotNull()
            & F.col("observed_at").isNotNull()
            & (F.col("observed_at") <= F.current_timestamp() + F.expr("INTERVAL 30 SECONDS"))
            & (F.col("observed_at").cast("double") - F.col("planned_at")).between(-3600, 3600)
            & F.col("lon").between(29.55, 30.35)
            & F.col("lat").between(59.76, 60.05)
            & F.col("speed_kmh").between(0, 150)
            & (F.col("bearing") >= 0)
            & (F.col("bearing") < 360)
        )
    )
    # Each active minute is updated immediately, including late GPS samples.
    metrics = (
        events.withWatermark("observed_at", "30 seconds")
        .groupBy("vehicle_id", "route_id", F.window("observed_at", "1 minute"))
        .agg(F.avg("speed_kmh").alias("avg_speed"),
             F.max_by(F.struct("*"), "observed_at").alias("latest"))
    )
    query = (
        metrics.writeStream.outputMode("update").foreachBatch(save_positions)
        .option("checkpointLocation", "/checkpoints/spb-minute-v1")
        .trigger(processingTime="5 seconds")
        .start()
    )
    last_batch = -1
    while not query.awaitTermination(1):
        progress = query.lastProgress
        if progress and progress["batchId"] != last_batch:
            last_batch = progress["batchId"]
            print("BATCH", last_batch, progress["numInputRows"],
                  progress["durationMs"]["triggerExecution"], flush=True)


if __name__ == "__main__":
    main()
