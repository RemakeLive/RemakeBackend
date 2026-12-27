BEGIN IMMEDIATE;
CREATE TABLE overlay_events(
    id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND 9007199254740991),
    owner TEXT NOT NULL CHECK(length(owner) BETWEEN 1 AND 64),
    overlay_id TEXT NOT NULL CHECK(length(overlay_id) BETWEEN 1 AND 64),
    kind TEXT NOT NULL CHECK(kind IN ('test','alert')),
    payload TEXT NOT NULL CHECK(length(CAST(payload AS BLOB)) BETWEEN 1 AND 4096)
) STRICT;
CREATE INDEX overlay_events_route ON overlay_events(owner,overlay_id,id);
PRAGMA user_version=6;
COMMIT;
