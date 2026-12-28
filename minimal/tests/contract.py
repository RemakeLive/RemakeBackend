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
    408: "Request body timed out",
    409: "Revision, kind or destination conflict",
    413: "Request body or resulting signed checkpoint too large",
    415: "Expected JSON",
    422: "Invalid document, ID or backup",
    424: "TikTok requires a session or interactive verification",
    500: "Storage or integrity error",
    502: "Provider could not start a stream",
    504: "Provider startup timed out",
    503: "Catalog or identity store unavailable",
    429: "Sign-in or relay throttled",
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
            "Zero creates. Otherwise match the current revision and retain kind. Use automation/v2 for profile-aware workspaces. Only profile-free automation/v1 writes remain supported. An ordinary write cannot downgrade a profiled document. Body limit 8192 bytes. The owner's resulting signed checkpoint must fit in 262144 bytes. Use the returned revision.",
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
            "Approved metadata only. No installation authority. Each listing includes deterministic targets and web. Optional target=web|desktop filters the list. Browser sessions never receive native artifact URLs for desktop-only plugins.",
            result=({"type": "array", "items": ref("Listing")}, []),
            errors=[400, 503],
        )
    },
    "/v1/capabilities": {
        "get": op(
            "listCapabilities",
            "Reports that plugin-selection is portable intent only. The backend never executes or distributes plugin binaries.",
            result=(
                ref("Capabilities"),
                dict(
                    client="native",
                    plugin_execution=False,
                    plugin_distribution=False,
                    plugin_selection="intent",
                    targets=["web", "desktop"],
                ),
            ),
        )
    },
    "/v1/live": {
        "get": op(
            "liveRelay",
            "Authenticated orchestration metadata for the external LIVE relay and the overlay SSE contract.",
            result=(
                ref("LiveRelay"),
                dict(
                    origin="https://live.remakelive.stream",
                    health="https://live.remakelive.stream/healthz",
                    transport="external",
                    overlay_relay=dict(
                        transport="sse",
                        player="/overlay/{token}",
                        document="/v1/overlay-access/{token}",
                        events="/v1/overlay-access/{token}/events",
                    ),
                ),
            ),
        )
    },
    "/v1/live/tiktok": {
        "post": op(
            "connectGuestTikTok",
            "Hosted only. Use a session bearer and a TikTok handle. No cookies or query parameters. "
            "The first NDJSON line identifies the room. Public events, pings and an optional close reason follow. "
            "Abort the request to disconnect. Never retry an interrupted stream automatically.",
            body=(dict(type="object", additionalProperties=False, required=["uniqueId"],
                       properties={"uniqueId": dict(type="string", maxLength=25)}), dict(uniqueId="creator")),
            errors=[400, 404, 408, 409, 413, 415, 422, 424, 429, 502, 503, 504],
        )
    },
    "/v1/overlays/{id}/tokens": {
        "parameters": [
            {
                "name": "id",
                "in": "path",
                "required": True,
                "example": "reveal",
                "schema": defs["Record"]["properties"]["id"],
            }
        ],
        "get": op(
            "listOverlayTokens",
            "List overlay token metadata. Secrets are never returned after issuance.",
            result=({"type": "array", "items": ref("OverlayTokenInfo")}, []),
            errors=[404, 422],
        ),
        "post": op(
            "issueOverlayToken",
            "Issue a read-only overlay token for OBS Browser Source URLs. An optional scene must exist in the overlay.",
            result=(
                ref("IssuedOverlayToken"),
                dict(
                    id="a" * 64,
                    token="b" * 64,
                    overlay_id="reveal",
                    scene="live",
                    player_path="/overlay/" + "b" * 64,
                    document_path="/v1/overlay-access/" + "b" * 64,
                    events_path="/v1/overlay-access/" + "b" * 64 + "/events",
                ),
            ),
            body=(ref("OverlayTokenRequest"), dict(scene="live")),
            errors=[400, 404, 413, 415, 422],
        ),
    },
    "/v1/overlays/{id}/tokens/{token_id}/rotate": {
        "parameters": [
            {
                "name": "id",
                "in": "path",
                "required": True,
                "schema": defs["Record"]["properties"]["id"],
            },
            {
                "name": "token_id",
                "in": "path",
                "required": True,
                "schema": {"type": "string"},
            },
        ],
        "post": op(
            "rotateOverlayToken",
            "Revoke the current overlay token and issue a replacement. Existing streams using the old token close on their next poll.",
            result=(
                ref("IssuedOverlayToken"),
                dict(
                    id="c" * 64,
                    token="d" * 64,
                    overlay_id="reveal",
                    scene="live",
                    player_path="/overlay/" + "d" * 64,
                    document_path="/v1/overlay-access/" + "d" * 64,
                    events_path="/v1/overlay-access/" + "d" * 64 + "/events",
                ),
            ),
            errors=[404, 422],
        ),
    },
    "/v1/overlays/{id}/tokens/{token_id}": {
        "parameters": [
            {
                "name": "id",
                "in": "path",
                "required": True,
                "schema": defs["Record"]["properties"]["id"],
            },
            {
                "name": "token_id",
                "in": "path",
                "required": True,
                "schema": {"type": "string"},
            },
        ],
        "delete": op(
            "revokeOverlayToken",
            "Revoke a read-only overlay token, including its open event streams on their next poll.",
            204,
            errors=[404, 422],
        ),
    },
    "/v1/overlays/{id}/events": {
        "parameters": [
            {
                "name": "id",
                "in": "path",
                "required": True,
                "schema": defs["Record"]["properties"]["id"],
            }
        ],
        "post": op(
            "publishOverlayEvent",
            "Publish a test or alert with an optional signal name for that overlay. Servers sharing the database retain the latest 32 events per owner and overlay.",
            204,
            body=(ref("OverlayEvent"), dict(kind="test", text="Test")),
            errors=[400, 404, 413, 415, 422, 429],
        ),
    },
    "/v1/overlay-access/{token}": {
        "parameters": [
            {
                "name": "token",
                "in": "path",
                "required": True,
                "schema": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
            }
        ],
        "get": op(
            "overlayDocument",
            "Read the overlay/v1 record using only a read-only overlay token.",
            result=(ref("Record"), overlay),
            errors=[401, 404, 429],
        ),
    },
    "/v1/overlay-access/{token}/events": {
        "parameters": [
            {
                "name": "token",
                "in": "path",
                "required": True,
                "schema": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
            }
        ],
        "get": op(
            "overlayEvents",
            "SSE stream of overlay alerts. Set live=1 to skip retained history on initial connection. Last-Event-ID resumes after the last received ID within retained history, including across servers sharing the database.",
            errors=[401, 429],
        ) | {"parameters": [{"name": "live", "in": "query", "schema": {"type": "string", "enum": ["1"]}}]},
    },
    "/overlay/{token}": {
        "parameters": [
            {
                "name": "token",
                "in": "path",
                "required": True,
                "schema": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
            }
        ],
        "get": op(
            "overlayPlayer",
            "Public HTML player for OBS Browser Source. Renders the token's selected scene or defaults to the first scene when no selection was supplied.",
            errors=[401, 429],
        ),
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
defs["RegistrationCredentials"] = obj(
    email=string, password=dict(type="string", writeOnly=True, minLength=8, maxLength=128)
)
defs["Capabilities"] = obj(
    client=string,
    plugin_execution={"type": "boolean"},
    plugin_distribution={"type": "boolean"},
    plugin_selection=string,
    targets={"type": "array", "items": string},
)
defs["LiveRelay"] = obj(
    origin=string,
    health=string,
    transport=string,
    overlay_relay=obj(
        transport=string, player=string, document=string, events=string
    ),
)
defs["OverlayTokenRequest"] = obj(scene=string)
defs["IssuedOverlayToken"] = obj(
    id=string,
    token=string,
    overlay_id=string,
    scene=string,
    player_path=string,
    document_path=string,
    events_path=string,
)
defs["OverlayTokenInfo"] = obj(
    id=string, overlay_id=string, scene=string, revoked={"type": "boolean"}
)
defs["OverlayEvent"] = obj(kind=string, text=string)
defs["OverlayEvent"]["properties"]["signal"] = {"type": "string", "pattern": "^[a-z][a-z0-9-]{0,63}$"}
defs["Session"] = obj(
    owner=defs["Snapshot"]["properties"]["owner"], expires_at={"type": "integer"}
)
defs["SignedIn"] = obj(**defs["Session"]["properties"], token=string)
session = dict(owner="u-00000000-0000-4000-8000-000000000001", expires_at=2000000000)
defs["PublicLiveRoom"] = obj(
    uniqueId=string, roomId=string, nickname=string, title=string,
    viewers=dict(type="integer", minimum=0),
)
search = op(
    "searchGuestTikTok",
    "Hosted only. Search public LIVE rooms with a session bearer, no cookies or query parameters. "
    "Use an empty keyword to browse or @handle for a direct public room check. "
    "Direct matches have no title, nickname or viewer count metadata.",
    body=(
        dict(type="object", additionalProperties=False, required=["keyword"], properties={
            "keyword": dict(type="string", maxLength=64),
            "offset": dict(type="integer", minimum=0, maximum=60, default=0),
        }),
        dict(keyword="@creator"),
    ),
    result=(
        obj(rooms=dict(type="array", maxItems=20, items=ref("PublicLiveRoom")),
            nextOffset=dict(type=["integer", "null"], minimum=1, maximum=60)),
        dict(rooms=[dict(uniqueId="creator", roomId="123", nickname="", title="", viewers=0)],
             nextOffset=None),
    ),
    errors=[400, 408, 413, 415, 422, 429, 502, 503, 504],
)
search["security"] = [{"bearer": []}]
search["responses"]["502"]["description"] = "Provider could not search LIVE rooms"
search["responses"]["503"]["description"] = "Provider disabled or unavailable"
paths["/v1/live/tiktok/search"] = {"post": search}
stream = paths["/v1/live/tiktok"]["post"]
stream["security"] = [{"bearer": []}]
stream["responses"]["200"]["content"] = {
    "application/x-ndjson": {"schema": {"type": "string"},
                            "example": '{"type":"connected","roomId":"123"}\n{"type":"ping"}\n'}
}
for status, description in {
    "404": "Creator offline or unknown", "409": "An active stream already belongs to the account",
    "429": "Connection limit reached", "503": "Provider disabled or unavailable"
}.items():
    stream["responses"][status]["description"] = description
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
paths["/v1/register"] = {"post": op(
    "register",
    "Hosted only with allow_registration enabled. Create an account and sign in. Use 8 to 128 Unicode scalar values for the password.",
    result=(ref("SignedIn"), dict(session, token="example-only")),
    body=(ref("RegistrationCredentials"), dict(email="demo@example.invalid", password="example-only")),
    errors=[400, 404, 413, 415, 422, 429, 503],
)}
paths["/v1/register"]["post"]["security"] = []
paths["/v1/register"]["post"]["responses"]["429"]["description"] = "Registration throttled"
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
            if path.startswith("/v1/overlay-access/") or path.startswith("/overlay/"):
                operation["security"] = []
            operation["responses"].setdefault(
                "503", {"description": "Service unavailable"}
            )

spec = dict(
    openapi="3.1.0",
    info=dict(
        title="Remake minimal local API",
        version="1.4.0",
        description="Native clients omit browser headers. Allowlisted web origins may send Origin, Referer, cookies and Fetch metadata. Private local mode requires no credentials and rejects Authorization. Automation requires a 64-hex bearer. Hosted requires the opaque session bearer. /v1/session exists only in hosted mode. Overlay player and read-only overlay tokens are documented separately. Treat errors as status only. No secrets in documents. Text excludes NUL. Notes and task titles require non-whitespace. Versions use SemVer. Integers must use integer JSON syntax. IDs must be unique per owner.",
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
