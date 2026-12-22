import json
import threading
import time
from datetime import datetime
from pathlib import Path

from confluent_kafka import Consumer, KafkaException

from simulator import Journey

routes = json.loads(Path("routes.json").read_text(encoding="utf-8"))
journeys = {r["route_id"]: Journey(r) for r in routes}
platforms = {}
reverse = {}
for route in routes:
    key = route["route_id"]
    reverse[key] = next(r["route_id"] for r in routes
                        if r["number"] == route["number"] and r["route_id"] != key)
    for seq, stop in enumerate(route["stops"]):
        platforms[f"{key}-{seq}"] = stop["platform"]

latest = {}
lock = threading.Lock()


def consume():
    while True:
        consumer = Consumer({
            "bootstrap.servers": "kafka:9092", "group.id": "map-live",
            "enable.auto.commit": False, "auto.offset.reset": "latest",
            "fetch.wait.max.ms": 100,
        })
        try:
            consumer.subscribe(["bus.gps"])
            while True:
                message = consumer.poll(1)
                if message is None or message.error():
                    continue
                try:
                    event = json.loads(message.value())
                    if event["route_id"] not in journeys or "elapsed" not in event:
                        continue
                    timestamp = datetime.fromisoformat(event["observed_at"]).timestamp()
                    bus = event["vehicle_id"]
                    if not time.time() - 30 < timestamp <= time.time() + 2:
                        continue
                    with lock:
                        if bus not in latest or timestamp > latest[bus][0]:
                            latest[bus] = (timestamp, event)
                except (ValueError, KeyError, TypeError):
                    continue
        except KafkaException as error:
            print(error, flush=True)
            time.sleep(2)
        finally:
            consumer.close()


def snapshot():
    now = time.time()
    with lock:
        return [event for timestamp, event in latest.values() if now - timestamp < 30]


def forecast(stop_key):
    target = platforms.get(stop_key)
    now = time.time()
    result = []
    for event in snapshot():
        key = event["route_id"]
        stamp = datetime.fromisoformat(event["observed_at"]).timestamp()
        factor = event["factor"]
        start = stamp - event["elapsed"] * factor
        # Include the following return trip and the next cycle for passed stops.
        for leg in (key, reverse[key], key):
            journey = journeys[leg]
            route = journey.route
            for stop in route["stops"]:
                if stop["platform"] != target:
                    continue
                arrival = start + journey.arrivals[stop["index"]] * factor
                if arrival + 15 * factor < now:
                    continue
                result.append({"route_id": leg, "vehicle": event["vehicle_id"], "number": route["number"],
                               "destination": route["name"].split(" → ")[1],
                               "arrival": arrival})
                break
            else:
                start += journey.arrivals[-1] * factor
                continue
            break
    return sorted(result, key=lambda row: row["arrival"])
