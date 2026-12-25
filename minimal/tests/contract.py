"""Build the v1 wire contract from the binary's JSON schemas."""

import hashlib
import hmac
import json
import subprocess
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[1]
raw = subprocess.check_output([root / "target/debug/minimal-cloud", "schema"])
schemas = json.loads(raw)
defs = {}
for schema in schemas.values():
    defs.update(schema.pop("$defs", {}))
    schema.pop("$schema")
    defs[schema["title"]] = schema
defs = json.loads(json.dumps(defs).replace("#/$defs/", "#/components/schemas/"))
docs = [
    dict(schema="preferences/v1", theme="dark", reduced_motion=True),
    dict(
        schema="plugin-selection/v1",
        plugin_id="acme.clock",
        version="1.2.3",
        enabled=True,
    ),
    dict(schema="variable/v1", name="counter", value=42),
    dict(schema="note/v1", text="Rehearsal"),
    dict(schema="task/v1", title="Check microphone", done=False),
]
records = [
    dict(id=id_, revision=1, document=doc)
    for id_, doc in zip(["desktop", "clock", "counter", "ideas", "check"], docs)
]
snapshot = dict(owner="alice", records=records)
data = (
    b"minimal-cloud/backup/v2\0" + json.dumps(snapshot, separators=(",", ":")).encode()
)
backup = dict(
    schema="backup/v2",
    snapshot=snapshot,
    mac=hmac.digest(bytes(range(32)), data, "sha256").hex(),
)


def ref(name):
    return {"$ref": "#/components/schemas/" + name}


def content(kind, example):
    return {"application/json": {"schema": kind, "example": example}}


def op(name, description, status=200, result=None, body=None, errors=()):
    success = {"description": "Success"}
    if result:
        success["content"] = content(*result)
    responses = {str(status): success}
    for code in [401, 500, *errors]:
        responses[str(code)] = {"description": reasons[code]}
    route = dict(operationId=name, description=description, responses=responses)
    if body:
        route["requestBody"] = dict(required=True, content=content(*body))
    return route


reasons = {
    400: "Malformed request or invalid revision query",
    401: "Missing or invalid bearer token",
    404: "No record or backup",
    409: "Revision, kind or destination conflict",
    413: "Body too large",
    415: "Expected JSON",
    422: "Invalid document, ID or backup",
    500: "Storage or integrity error",
    503: "Catalog changed or unavailable",
}
query = {
    "name": "expected_revision",
    "in": "query",
    "required": True,
    "schema": defs["Record"]["properties"]["revision"],
    "example": 1,
}
paths = {
    "/v1/documents": {
        "get": op(
            "listDocuments",
            "Caller records in insertion order.",
            result=({"type": "array", "maxItems": 64, "items": ref("Record")}, records),
        )
    },
    "/v1/documents/{id}": {
        "parameters": [
            {
                "name": "id",
                "in": "path",
                "required": True,
                "example": "clock",
                "schema": defs["Record"]["properties"]["id"],
            }
        ],
        "get": op(
            "getDocument",
            "Read one owned record.",
            result=(ref("Record"), records[1]),
            errors=[404, 422],
        ),
        "put": op(
            "putDocument",
            "Zero creates. Otherwise match the current revision and retain kind. 8192 bytes. Use the returned revision.",
            result=(ref("Record"), records[1]),
            body=(ref("Write"), dict(expected_revision=0, document=docs[1])),
            errors=[400, 409, 413, 415, 422],
        ),
        "delete": dict(
            op(
                "deleteDocument",
                "Delete at the exact positive decimal revision. No body.",
                204,
                errors=[400, 404, 409, 422],
            ),
            parameters=[query],
        ),
    },
    "/v1/backup": {
        "get": op(
            "exportBackup",
            "Keep envelope intact. Example uses synthetic key bytes 0 through 31.",
            result=(ref("Backup"), backup),
            errors=[404],
        ),
        "post": op(
            "importBackup",
            "Same owner and recovery key, fresh destination only. 524288 bytes. No success body.",
            201,
            body=(ref("Backup"), backup),
            errors=[400, 409, 413, 415, 422],
        ),
    },
    "/v1/catalog": {
        "get": op(
            "listCatalog",
            "Approved metadata only. No installation authority.",
            result=({"type": "array", "items": ref("Listing")}, []),
            errors=[503],
        )
    },
}
spec = dict(
    openapi="3.1.0",
    info=dict(
        title="Remake minimal local API",
        version="1.0.0",
        description="Experimental. Use the loopback origin printed by serve. Bearer is 64 lowercase hex characters. Treat errors as status only. No secrets in documents. Text excludes NUL. Notes and task titles require non-whitespace. Versions use SemVer. Integers must use integer JSON syntax. IDs must be unique per owner.",
    ),
    security=[{"bearer": []}],
    paths=paths,
    components=dict(
        securitySchemes={"bearer": {"type": "http", "scheme": "bearer"}}, schemas=defs
    ),
)
files = {
    "schemas.json": raw,
    "openapi.json": (json.dumps(spec, indent=2) + "\n").encode(),
}
for name, data in files.items():
    if sys.argv[1:] == ["--write"]:
        (root / name).write_bytes(data)
    if (root / name).read_bytes() != data:
        raise SystemExit("regenerate " + name)
    print(name, hashlib.sha256(data).hexdigest())
