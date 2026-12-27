BEGIN IMMEDIATE;
CREATE TABLE overlay_tokens(
    token_sha256 TEXT PRIMARY KEY CHECK(length(token_sha256)=64),
    id TEXT NOT NULL UNIQUE CHECK(length(id) BETWEEN 1 AND 64),
    owner TEXT NOT NULL CHECK(length(owner) BETWEEN 1 AND 64),
    overlay_id TEXT NOT NULL CHECK(length(overlay_id) BETWEEN 1 AND 64),
    scene TEXT NOT NULL CHECK(length(scene) BETWEEN 0 AND 64),
    revoked INTEGER NOT NULL CHECK(revoked IN (0,1))
) STRICT;
PRAGMA user_version=5;
COMMIT;
