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
overlay = dict(
    id="reveal-live",
    revision=1,
    document=dict(
        schema="overlay/v1",
        local_id="reveal-live",
        stage=dict(
            version=1,
            width=1280,
            height=720,
            scenes=[
                dict(id="live", layers=[dict(id="title", component="label", text="Winner")])
            ],
        ),
    ),
)
records = [
    dict(id=id_, revision=1, document=doc)
    for id_, doc in zip(["desktop", "clock", "counter", "ideas", "check"], docs)
]


def sign_example(records):
    snapshot = dict(owner="alice", records=records)
    data = (
        b"minimal-cloud/backup/v2\0"
        + json.dumps(snapshot, separators=(",", ":")).encode()
    )
    return dict(
        schema="backup/v2",
        snapshot=snapshot,
        mac=hmac.digest(bytes(range(32)), data, "sha256").hex(),
    )


backup = sign_example(records)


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
    413: "Request body or resulting signed checkpoint too large",
    415: "Expected JSON",
    422: "Invalid document, ID or backup",
    500: "Storage or integrity error",
    503: "Catalog or identity store unavailable",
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
            "Zero creates. Otherwise match the current revision and retain kind. Body limit 8192 bytes. The owner's resulting signed checkpoint must fit in 262144 bytes. Use the returned revision.",
            result=(ref("Record"), records[1]),
            body=(ref("Write"), dict(expected_revision=0, document=docs[1])),
            errors=[400, 409, 413, 415, 422],
        ),
        "post": op(
            "restoreDocument",
            "After owner confirmation, restore the matching record and source revision from an intact owned backup. Compare the live revision and write its successor at the same ID. Body limit 1048576 bytes. The owner's resulting signed checkpoint must fit in 262144 bytes.",
            result=(ref("Record"), dict(overlay, revision=3)),
            body=(
                ref("Restore"),
                dict(source_revision=1, expected_revision=2, backup=sign_example([overlay])),
            ),
            errors=[400, 404, 409, 413, 415, 422],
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
            "Same owner and recovery key, fresh destination only. Body limit 1048576 bytes. The compact signed checkpoint must fit in 262144 bytes. No success body.",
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


def obj(**properties):
    return dict(
        type="object",
        additionalProperties=False,
        required=list(properties),
        properties=properties,
    )


string = {"type": "string"}
defs["Credentials"] = obj(email=string, password=dict(type="string", writeOnly=True))
defs["Session"] = obj(
    owner=defs["Snapshot"]["properties"]["owner"], expires_at={"type": "integer"}
)
defs["SignedIn"] = obj(**defs["Session"]["properties"], token=string)
session = dict(owner="u-00000000-0000-4000-8000-000000000001", expires_at=2000000000)
reasons[429] = "Sign-in throttled"
login = op(
    "signIn",
    "Hosted only. Unix seconds. Keep the opaque token private.",
    result=(ref("SignedIn"), dict(session, token="example-only")),
    body=(
        ref("Credentials"),
        dict(email="demo@example.invalid", password="example-only"),
    ),
    errors=[400, 413, 415, 422, 429, 503],
)
login["security"] = []
paths["/v1/session"] = {
    "post": login,
    "get": op(
        "session",
        "Hosted only. Active bearer session.",
        result=(ref("Session"), session),
        errors=[503],
    ),
    "delete": op(
        "signOut", "Hosted only. Revoke current bearer.", status=204, errors=[503]
    ),
}
for method in ("get", "delete"):
    paths["/v1/session"][method]["security"] = [{"bearer": []}]
for path, operations in paths.items():
    for method, operation in operations.items():
        if method != "parameters":
            operation["responses"]["403"] = {
                "description": "Origin, host or proxy rejected"
            }
            operation["responses"].setdefault(
                "503", {"description": "Service unavailable"}
            )

spec = dict(
    openapi="3.1.0",
    info=dict(
        title="Remake minimal local API",
        version="1.2.0",
        description="Native clients only. Private local mode requires no credentials and rejects Authorization. Automation requires a 64-hex bearer. Hosted requires the opaque session bearer. /v1/session exists only in hosted mode. Treat errors as status only. No secrets in documents. Text excludes NUL. Notes and task titles require non-whitespace. Versions use SemVer. Integers must use integer JSON syntax. IDs must be unique per owner.",
    ),
    security=[{"bearer": []}, {}],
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
