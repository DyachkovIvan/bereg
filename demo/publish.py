import base64
import json
import math
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

import psycopg

BASE_URL = "http://geoserver:8080/geoserver/rest"
AUTH = base64.b64encode(b"admin:bus-demo-admin").decode()


def request(path, payload=None):
    body = json.dumps(payload).encode() if payload is not None else None
    headers = {"Authorization": f"Basic {AUTH}", "Content-Type": "application/json"}
    with urlopen(Request(BASE_URL + path, data=body, headers=headers), timeout=10) as response:
        return response.status


def ensure(path, collection, payload):
    try:
        request(path)
    except HTTPError as error:
        if error.code != 404:
            raise
        request(collection, payload)


def platform_polygon(route, stop):
    # Align a 24 x 4 m rectangle to the local road tangent at the boarding point.
    points = route["points"]
    i = stop["index"]
    a, b = points[max(0, i - 1)], points[min(len(points) - 1, i + 1)]
    lon, lat = stop["center"]
    scale = 111320 * math.cos(math.radians(lat))
    angle = math.atan2((b[1] - a[1]) * 111320, (b[0] - a[0]) * scale)
    x, y = math.cos(angle), math.sin(angle)
    corners = [
        [lon + (u*x - v*y)/scale, lat + (u*y + v*x)/111320]
        for u, v in [(-12,-2), (12,-2), (12,2), (-12,2), (-12,-2)]
    ]
    return json.dumps({"type": "Polygon", "coordinates": [corners]})


def main():
    routes = json.loads(Path("routes.json").read_text(encoding="utf-8"))
    with psycopg.connect("host=postgis dbname=transport user=transport password=transport") as db:
        with db.cursor() as cursor:
            cursor.execute(Path("schema.sql").read_text())
            for route in routes:
                geometry = json.dumps({"type": "LineString", "coordinates": route["points"]})
                cursor.execute(
                    """
                    INSERT INTO spb_routes (route_id, number, name, color, geom)
                    VALUES (%s, %s, %s, %s, ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326))
                    ON CONFLICT (route_id) DO UPDATE SET
                        number = EXCLUDED.number, name = EXCLUDED.name, color = EXCLUDED.color, geom = EXCLUDED.geom
                    """,
                    (route["route_id"], route["number"], route["name"], route["color"], geometry),
                )

                for seq, stop in enumerate(route["stops"]):
                    cursor.execute(
                        """
                        INSERT INTO spb_stops (stop_key, route_id, seq, name, geom)
                        VALUES (%s, %s, %s, %s,
                            ST_SetSRID(ST_GeomFromGeoJSON(%s),4326))
                        ON CONFLICT (stop_key) DO UPDATE SET
                            name = EXCLUDED.name, geom = EXCLUDED.geom
                        """,
                        (f"{route['route_id']}-{seq}", route["route_id"], seq, stop["name"], platform_polygon(route, stop)),
                    )

                    cursor.execute("""
                        INSERT INTO platforms VALUES (%s,%s,ST_SetSRID(ST_GeomFromGeoJSON(%s),4326))
                        ON CONFLICT (osm_id) DO UPDATE SET geom=EXCLUDED.geom, name=EXCLUDED.name
                    """, (int(stop["platform"]), stop["name"], platform_polygon(route, stop)))
                    cursor.execute("""
                        INSERT INTO route_platforms VALUES (%s,%s,%s)
                        ON CONFLICT (route_id,seq) DO UPDATE SET osm_id=EXCLUDED.osm_id
                    """, (route["route_id"], seq, int(stop["platform"])))
            cursor.execute("DELETE FROM bus_history WHERE observed_at < now() - interval '24 hours'")

    for attempt in range(90):
        try:
            request("/workspaces.json")
            break
        except (URLError, TimeoutError):
            if attempt == 89:
                raise
            time.sleep(2)

    ensure("/workspaces/transport.json", "/workspaces", {"workspace": {"name": "transport"}})
    stores = "/workspaces/transport/datastores"
    ensure(stores + "/postgis.json", stores, {
        "dataStore": {"name": "postgis", "connectionParameters": {"entry": [
            {"@key": key, "$": value} for key, value in {
                "dbtype": "postgis", "host": "postgis", "port": "5432",
                "database": "transport", "schema": "public",
                "user": "transport", "passwd": "transport",
            }.items()
        ]}}
    })
    layers = stores + "/postgis/featuretypes"
    bounds = {"minx": 29.55, "miny": 59.76, "maxx": 30.35, "maxy": 60.05, "crs": "EPSG:4326"}
    for name in ("spb_routes", "spb_live", "spb_stops", "spb_custom"):
        ensure(layers + f"/{name}.json", layers, {
            "featureType": {
                "name": name, "nativeName": name, "srs": "EPSG:4326",
                "nativeBoundingBox": bounds, "latLonBoundingBox": bounds,
                "enabled": True,
            }
        })
    print("Published routes, vehicles and stop polygons", flush=True)


if __name__ == "__main__":
    main()
