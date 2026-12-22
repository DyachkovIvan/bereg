import json
import math
import os
import time
from bisect import bisect_right
from datetime import datetime, timezone
from pathlib import Path

from confluent_kafka import Producer


class Journey:
    """A model timetable with distance-based travel and stop dwell times."""

    def __init__(self, route):
        self.route = route
        self.stop_names = {s["index"]: s["name"] for s in route["stops"]}
        self.indices = sorted(self.stop_names)
        self.arrivals = [0]
        self.segments = []
        points = route["points"]
        for i, (start, end) in enumerate(zip(points, points[1:])):
            east = (end[0] - start[0]) * 111320 * math.cos(math.radians(start[1]))
            north = (end[1] - start[1]) * 111320
            length = math.hypot(east, north)
            dwell = 15 if i in self.stop_names else 0
            travel = max(length / 10, 0.001)
            self.arrivals.append(self.arrivals[-1] + dwell + travel)
            self.segments.append((dwell, travel, math.degrees(math.atan2(east, north)) % 360))

    def sample(self, seconds, factor, planned_start):
        elapsed = seconds / factor
        index = bisect_right(self.arrivals, elapsed) - 1
        dwell, travel, bearing = self.segments[index]
        moving = elapsed - self.arrivals[index] - dwell
        fraction = max(0, moving / travel)
        start, end = self.route["points"][index:index + 2]
        next_index = self.indices[bisect_right(self.indices, index)]
        return {
            "route_id": self.route["route_id"],
            "lon": start[0] + (end[0] - start[0]) * fraction,
            "lat": start[1] + (end[1] - start[1]) * fraction,
            "speed_kmh": round(36 / factor, 1) if moving >= 0 else 0,
            "bearing": bearing, "next_stop": self.stop_names[next_index],
            "planned_at": planned_start + elapsed,
            "elapsed": elapsed, "factor": factor,
        }


def delivery(error, _message):
    if error:
        print(f"Kafka delivery failed: {error}", flush=True)


def main():
    routes = json.loads(Path("routes.json").read_text(encoding="utf-8"))
    lines = {}
    for route in routes:
        lines.setdefault(route["number"], []).append(Journey(route))
    count = int(os.getenv("BUS_COUNT", "30"))
    interval = float(os.getenv("GPS_INTERVAL_SECONDS", "2"))
    if count < 1 or not math.isfinite(interval) or interval <= 0:
        raise ValueError("BUS_COUNT and GPS_INTERVAL_SECONDS must be positive")
    prefix = os.getenv("BUS_PREFIX", "BUS")
    fleet = []
    for i in range(count):
        pair = list(lines.values())[i % len(lines)]
        size = 1 + (count - 1 - i % len(lines)) // len(lines)
        phase = (i // len(lines) + 0.35) / size
        fleet.append((f"{prefix}-{i+1:04}", pair, phase, 1 + 0.04 * (i % 4)))
    producer = Producer({"bootstrap.servers": "kafka:9092", "enable.idempotence": True})
    try:
        while True:
            tick = time.monotonic()
            now = datetime.now(timezone.utc)
            for bus, (outbound, inbound), phase, factor in fleet:
                leg = outbound.arrivals[-1]
                period = (leg + inbound.arrivals[-1]) * factor
                offset = (now.timestamp() + phase * period) % period
                returning = offset >= leg * factor
                elapsed = offset - leg * factor if returning else offset
                journey = inbound if returning else outbound
                event = journey.sample(elapsed, factor, now.timestamp() - elapsed)
                event.update(vehicle_id=bus, observed_at=now.isoformat())
                while True:
                    try:
                        producer.produce("bus.gps", key=bus, value=json.dumps(event), on_delivery=delivery)
                        break
                    except BufferError:
                        producer.poll(0.5)
            producer.poll(0)
            time.sleep(max(0, interval - (time.monotonic() - tick)))
    finally:
        producer.flush(10)


if __name__ == "__main__":
    main()
