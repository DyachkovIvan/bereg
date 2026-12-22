CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE IF NOT EXISTS spb_routes (
    route_id text PRIMARY KEY,
    number text NOT NULL,
    name text NOT NULL,
    color text NOT NULL,
    geom geometry(LineString,4326) NOT NULL
);
CREATE TABLE IF NOT EXISTS spb_stops (
    stop_key text PRIMARY KEY,
    route_id text REFERENCES spb_routes NOT NULL,
    seq int NOT NULL,
    name text NOT NULL,
    geom geometry(Polygon,4326) NOT NULL
);
CREATE TABLE IF NOT EXISTS spb_live (
    vehicle_id text PRIMARY KEY,
    route_id text REFERENCES spb_routes NOT NULL,
    observed_at timestamptz NOT NULL,
    speed_kmh float NOT NULL,
    bearing float NOT NULL,
    next_stop text NOT NULL,
    delay_sec int NOT NULL,
    avg_speed float NOT NULL,
    geom geometry(Point,4326) NOT NULL
);
CREATE INDEX IF NOT EXISTS spb_live_geom ON spb_live USING gist(geom);
CREATE INDEX IF NOT EXISTS spb_stops_geom ON spb_stops USING gist(geom);

CREATE TABLE IF NOT EXISTS spb_custom (
    object_id text PRIMARY KEY,
    label text NOT NULL,
    attributes text NOT NULL,
    geom geometry(Geometry,4326) NOT NULL
);
CREATE INDEX IF NOT EXISTS spb_custom_geom ON spb_custom USING gist(geom);

CREATE INDEX IF NOT EXISTS spb_routes_geom ON spb_routes USING gist(geom);
CREATE INDEX IF NOT EXISTS spb_live_route ON spb_live(route_id);
CREATE TABLE IF NOT EXISTS platforms (
    osm_id bigint PRIMARY KEY,
    name text NOT NULL,
    geom geometry(Polygon,4326) NOT NULL CHECK (ST_IsValid(geom))
);
CREATE INDEX IF NOT EXISTS platforms_geom ON platforms USING gist(geom);
CREATE TABLE IF NOT EXISTS route_platforms (
    route_id text REFERENCES spb_routes NOT NULL,
    seq integer CHECK (seq >= 0),
    osm_id bigint REFERENCES platforms NOT NULL,
    PRIMARY KEY (route_id,seq)
);
CREATE INDEX IF NOT EXISTS route_platforms_osm ON route_platforms(osm_id);

CREATE TABLE IF NOT EXISTS bus_history (
    vehicle_id text,
    observed_at timestamptz,
    route_id text REFERENCES spb_routes NOT NULL,
    geom geometry(Point,4326) NOT NULL,
    PRIMARY KEY(vehicle_id,observed_at)
);
CREATE INDEX IF NOT EXISTS history_time ON bus_history(observed_at);
CREATE OR REPLACE FUNCTION archive_position() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO bus_history VALUES (NEW.vehicle_id,NEW.observed_at,NEW.route_id,NEW.geom)
    ON CONFLICT DO NOTHING;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER save_position AFTER INSERT OR UPDATE ON spb_live
FOR EACH ROW EXECUTE FUNCTION archive_position();
