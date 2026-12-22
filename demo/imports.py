import threading
import live
import hashlib
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import psycopg

DB = "host=postgis dbname=transport user=transport password=transport"
TYPES = {"Polygon", "MultiPolygon", "LineString", "MultiLineString", "Point", "MultiPoint"}
LIMIT = 2 * 1024 * 1024


def save_features(data, original=None):
    if not isinstance(data, dict) or "crs" in data:
        raise ValueError("Используйте GeoJSON WGS 84 без поля crs.")
    items = data.get("features") if data.get("type") == "FeatureCollection" else [data]
    if not isinstance(items, list) or not 1 <= len(items) <= 500:
        raise ValueError("Выберите от 1 до 500 объектов.")
    keys = []
    with psycopg.connect(DB) as db:
        db.execute("SET LOCAL statement_timeout = '4s'")
        if original:
            if len(items) != 1 or not db.execute(
                "DELETE FROM spb_custom WHERE object_id=%s RETURNING object_id", (original,)
            ).fetchone():
                raise ValueError("Объект изменён. Обновите карту.")
        for index, item in enumerate(items, 1):
            if not isinstance(item, dict):
                raise ValueError(f"Ошибка объекта {index}.")
            feature = item.get("type") == "Feature"
            geom = item.get("geometry") if feature else item
            props = (item.get("properties") or {}) if feature else {}
            if not isinstance(props, dict) or not isinstance(geom, dict) or geom.get("type") not in TYPES:
                raise ValueError(f"Объект {index} должен быть точкой, линией или полигоном.")
            label = str(props.get("name") or props.get("title") or f"Объект {index}")[:120]
            raw = json.dumps(geom, sort_keys=True, allow_nan=False)
            attributes = json.dumps(props, sort_keys=True, allow_nan=False)
            key = hashlib.sha256((raw + attributes).encode()).hexdigest()[:24]
            result = db.execute("""
                WITH input AS (SELECT ST_Force2D(ST_GeomFromGeoJSON(%s)) AS g)
                INSERT INTO spb_custom (object_id, label, attributes, geom)
                SELECT %s,%s,%s,g FROM input
                WHERE ST_SRID(g)=4326 AND ST_IsValid(g) AND NOT ST_IsEmpty(g)
                  AND ST_CoveredBy(g,ST_MakeEnvelope(-180,-90,180,90,4326))
                ON CONFLICT (object_id) DO UPDATE SET label=EXCLUDED.label
                RETURNING object_id
            """, (raw, key, label, attributes)).fetchone()
            if not result:
                raise ValueError(f"Проверьте геометрию и координаты объекта {index}.")
            keys.append(key)
    return list(dict.fromkeys(keys))


class ImportHandler(BaseHTTPRequestHandler):
    def reply(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_DELETE(self):
        if not self.path.startswith("/api/features/"):
            return self.reply(404, {})
        with psycopg.connect(DB) as db:
            db.execute("DELETE FROM spb_custom WHERE object_id=%s", (self.path.split("/")[-1],))
        self.reply(200, {"deleted": True})

    def do_GET(self):
        if self.path.startswith("/api/history/"):
            with psycopg.connect(DB) as db:
                rows = db.execute("""
                    SELECT ST_X(geom), ST_Y(geom) FROM bus_history
                    WHERE vehicle_id=%s AND observed_at > now() - interval '30 minutes'
                    ORDER BY observed_at
                """, (self.path.split("/")[-1],)).fetchall()
            return self.reply(200, rows)

        if self.path == "/api/live":
            return self.reply(200, live.snapshot())
        if self.path.startswith("/api/arrivals/"):
            return self.reply(200, live.forecast(self.path.split("/")[-1]))
        if not self.path.startswith("/api/zones/"):
            return self.reply(404, {"error": "Зона не найдена."})
        key = self.path.split("/")[-1]
        with psycopg.connect(DB) as db:
            row = db.execute("""
                SELECT count(*) FILTER (WHERE ST_Dimension(obj.geom)=1),
                       count(*) FILTER (WHERE ST_Dimension(obj.geom)=0)
                FROM spb_custom zone JOIN spb_custom obj
                  ON ST_Intersects(zone.geom, obj.geom)
                WHERE zone.object_id=%s AND ST_Dimension(zone.geom)=2
            """, (key,)).fetchone()
        self.reply(200, {"lines": row[0], "points": row[1]})

    def do_POST(self):
        if self.path != "/api/import" or self.headers.get_content_type() != "application/json":
            return self.reply(400, {"error": "Ожидается GeoJSON."})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= LIMIT:
                return self.reply(413, {"error": "Максимальный размер файла — 2 МБ."})
            data = json.loads(self.rfile.read(length))
            keys = save_features(data, self.headers.get("X-Replace-Object"))
        except (json.JSONDecodeError, UnicodeError, RecursionError):
            return self.reply(400, {"error": "Проверьте формат JSON."})
        except ValueError as error:
            return self.reply(400, {"error": str(error)})
        except psycopg.Error as error:
            self.log_error("%s", error)
            return self.reply(422, {"error": "Ошибка записи. Проверьте геометрию GeoJSON."})
        self.reply(200, {"keys": keys})


if __name__ == "__main__":
    threading.Thread(target=live.consume, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", 8000), ImportHandler).serve_forever()
