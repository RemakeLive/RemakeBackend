BEGIN IMMEDIATE;
PRAGMA application_id=0x4D434C44;
PRAGMA user_version=3;
CREATE TABLE snapshots(
    owner TEXT PRIMARY KEY CHECK(length(owner) BETWEEN 1 AND 64),
    envelope TEXT NOT NULL CHECK(length(CAST(envelope AS BLOB)) <= 262144
      AND json_valid(envelope)
      AND json_extract(envelope,'$.schema') IS 'backup/v2'
      AND json_extract(envelope,'$.snapshot.owner') IS owner
      AND json_type(envelope,'$.snapshot.records') IS 'array'
      AND json_array_length(envelope,'$.snapshot.records') BETWEEN 1 AND 64)
) STRICT;
CREATE TABLE deleted_revision(
    owner TEXT PRIMARY KEY CHECK(length(owner) BETWEEN 1 AND 64),
    floor INTEGER NOT NULL CHECK(floor BETWEEN 1 AND 9007199254740991)
) STRICT;
CREATE TABLE instance(
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    binding TEXT NOT NULL,
    engine TEXT NOT NULL
) STRICT;
COMMIT;
