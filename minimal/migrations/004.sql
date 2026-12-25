BEGIN IMMEDIATE;
CREATE TABLE catalog(
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    reviews TEXT NOT NULL CHECK(length(CAST(reviews AS BLOB))<=1048576)
) STRICT;
PRAGMA user_version=4;
COMMIT;
