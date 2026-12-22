-- 1. Остановки маршрута 210 по направлениям и в порядке следования.
SELECT r.name AS direction, rp.seq + 1 AS position, p.name AS stop
FROM spb_routes r
JOIN route_platforms rp USING (route_id)
JOIN platforms p USING (osm_id)
WHERE r.number = '210'
ORDER BY r.route_id, rp.seq;

-- 2. Сколько машин с последним известным положением у каждого маршрута?
-- LEFT JOIN сохраняет маршруты без машин. Включены и устаревшие сигналы.
SELECT r.number, count(v.vehicle_id) AS buses
FROM spb_routes r LEFT JOIN spb_live v USING (route_id)
GROUP BY r.number ORDER BY r.number;

-- 3. Сколько записей остановок пересекают выбранный прямоугольник?
-- Одна физическая платформа может обслуживать несколько направлений.
SELECT count(*) AS stop_records
FROM spb_stops
WHERE ST_Intersects(geom, ST_MakeEnvelope(29.8, 59.86, 29.95, 59.90, 4326));

-- 4. Есть ли платформы дальше 50 метров от собственной трассы?
-- geography даёт расстояние в метрах. Ожидается 0 нарушений.
SELECT count(*) AS too_far
FROM spb_stops s JOIN spb_routes r USING (route_id)
WHERE NOT ST_DWithin(s.geom::geography, r.geom::geography, 50);

-- 5. Сравнение длины направлений и числа остановок на маршруте 210.
SELECT r.name, count(s.stop_key) AS stops,
       round((ST_Length(r.geom::geography) / 1000)::numeric, 2) AS km
FROM spb_routes r LEFT JOIN spb_stops s USING (route_id)
WHERE r.number = '210'
GROUP BY r.route_id ORDER BY r.route_id;

-- 6. Проверка валидности полигонов остановок.
SELECT count(*) AS total, count(*) FILTER (WHERE NOT ST_IsValid(geom)) AS invalid
FROM spb_stops;

-- 7. План отбора для маленькой области. Ищем индекс spb_stops_geom.
EXPLAIN SELECT * FROM spb_stops
WHERE ST_Intersects(geom, ST_MakeEnvelope(29.89, 59.88, 29.90, 59.89, 4326));
