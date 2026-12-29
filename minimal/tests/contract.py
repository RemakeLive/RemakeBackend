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
            "Issue a read-only OBS browser source token. Send {} to use the first scene or name an existing scene.",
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
            "Replace the overlay token atomically. A failed insertion keeps the original link active. On success, existing streams using the old token close on their next poll.",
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
            "Publish a test or alert with optional text and signal. Omitted text displays Test for a test and an empty string for an alert. Servers sharing the database retain the latest 128 events per owner and overlay, or 512 for hosted Pro.",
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
# The Rust DTOs accept {} for issuance and a kind-only event for publication.
token_request = defs["OverlayTokenRequest"]
event_request = defs["OverlayEvent"]
assert not token_request.get("required")
assert token_request["properties"]["scene"]["default"] == ""
assert event_request["required"] == ["kind"]
assert event_request["properties"]["text"]["default"] == ""
assert event_request["properties"]["text"]["maxLength"] == 512
assert set(event_request["properties"]["kind"]["enum"]) == {"test", "alert"}
assert "pattern" in event_request["properties"]["signal"]
assert not token_request["additionalProperties"] and not event_request["additionalProperties"]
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
defs["AuthProviders"] = obj(google=dict(type="boolean"), password_reset=dict(type="boolean"))
nonce = dict(type="string", pattern="^[a-f0-9]{64}$")
defs["GoogleChallenge"] = obj(client_id=string, nonce=nonce)
google_proof = dict(credential=dict(type="string", writeOnly=True), nonce=nonce)
defs["GoogleCredential"] = obj(**google_proof)
defs["GoogleCredential"]["properties"]["desktop_challenge"] = dict(
    nonce, description="Optional SHA-256 hex digest of the desktop verifier text. Omit for web sessions."
)
desktop_code = dict(type="string", pattern="^[a-f0-9]{32}$")
defs["GoogleDesktopGrant"] = obj(code=desktop_code, email=string)
defs["GoogleDesktopProof"] = obj(code=dict(desktop_code, writeOnly=True), verifier=dict(nonce, writeOnly=True))
defs["GoogleLinkRequired"] = obj(link_token=nonce, email=string)
defs["GoogleLink"] = obj(link_token=dict(nonce, writeOnly=True), password=dict(type="string", writeOnly=True))
defs["GoogleSignedIn"] = obj(**defs["SignedIn"]["properties"], email=string)
defs["EmailCode"] = obj(code=dict(type="string", pattern="^[0-9]{8}$", writeOnly=True))
defs["EmailCodeSent"] = obj(expires_in=dict(type="integer", const=600), retry_after=dict(type="integer", const=60))
defs["EmailVerified"] = obj(email=string, verified=dict(type="boolean", const=True), enabled=dict(type="boolean", const=True))
delete_confirmation = dict(type="string", const="DELETE")
defs["DeleteAccount"] = dict(oneOf=[
    obj(confirm=delete_confirmation, password=dict(type="string", writeOnly=True)),
    obj(confirm=delete_confirmation, **google_proof),
])
defs["HostedPlan"] = obj(
    has_password=dict(type="boolean"),
    google_linked=dict(type="boolean"),
    owner=string,
    email=string,
    email_verified=dict(type="boolean"),
    email_verification_enabled=dict(type="boolean"),
    beta_available=dict(type="boolean"),
    plan=dict(type="string", enum=["free", "pro"]),
    source=dict(type="string", enum=["free", "beta", "supporter"]),
    expires_at=dict(type=["integer", "null"]),
    overlay_history_limits=obj(free=dict(type="integer", const=128), pro=dict(type="integer", const=512)),
)
paths["/v1/auth/providers"] = {"get": op(
    "authProviders",
    "Hosted only. Discover enabled sign-in and recovery methods without credentials.",
    result=(ref("AuthProviders"), dict(google=False, password_reset=False)),
)}
paths["/v1/auth/providers"]["get"]["security"] = []
del paths["/v1/auth/providers"]["get"]["responses"]["401"]
paths["/v1/google/challenge"] = {"post": op(
    "googleChallenge",
    "Hosted only. Request a single-use challenge for Google Identity Services. "
    "Send the returned nonce to Google and complete the exchange within five minutes on the same origin.",
    body=(obj(), {}),
    result=(ref("GoogleChallenge"), dict(client_id="123-demo.apps.googleusercontent.com", nonce="0" * 64)),
    errors=[400, 404, 413, 415, 422, 429, 503],
)}
google_result = dict(oneOf=[ref("GoogleSignedIn"), ref("GoogleDesktopGrant")])
paths["/v1/google/session"] = {"post": op(
    "googleSession",
    "Hosted only. Exchange the Google ID credential and challenge nonce for a revocable bearer. "
    "The Google subject identifies the account. An existing email never authorizes a link. "
    "With desktop_challenge, return a single-use desktop grant instead of a session.",
    body=(ref("GoogleCredential"), dict(credential="example-only", nonce="0" * 64)),
    result=(google_result, dict(session, token="example-only", email="demo@example.invalid")),
    errors=[400, 404, 409, 413, 415, 422, 429, 503],
)}
paths["/v1/google/link"] = {"post": op(
    "googleLink",
    "Hosted only. Prove the existing account password after a GoogleLinkRequired response. "
    "Use the same origin and a fresh link token within two minutes. "
    "This returns a desktop grant if the original request included a desktop challenge. "
    "On failure restart Google sign-in. Never persist the token.",
    body=(ref("GoogleLink"), dict(link_token="0" * 64, password="example-only")),
    result=(google_result, dict(session, token="example-only", email="demo@example.invalid")),
    errors=[400, 404, 409, 413, 415, 422, 429, 503],
)}
paths["/v1/google/desktop/exchange"] = {"post": op(
    "googleDesktopExchange",
    "Hosted only. Redeem a single-use browser grant within five minutes from the native client. "
    "Send the original 32 random bytes encoded as 64 lowercase hexadecimal characters. "
    "Omit Origin and Authorization. On failure restart Google sign-in.",
    body=(ref("GoogleDesktopProof"), dict(code="0" * 32, verifier="0" * 64)),
    result=(ref("GoogleSignedIn"), dict(session, token="example-only", email="demo@example.invalid")),
    errors=[400, 404, 413, 415, 422, 429, 503],
)}
for kind in ("challenge", "session", "link", "desktop/exchange"):
    endpoint = paths["/v1/google/" + kind]["post"]
    endpoint["security"] = []
    endpoint["responses"]["401"]["description"] = "Unexpected authorization header or invalid Google credential or challenge"
    endpoint["responses"]["404"]["description"] = "Google sign-in disabled"
paths["/v1/google/desktop/exchange"]["post"]["responses"]["401"]["description"] = (
    "Unexpected authorization header, invalid or expired grant, wrong verifier or changed account"
)
paths["/v1/google/session"]["post"]["responses"]["409"] = {
    "description": "A matching password account requires proof. Offer linking only if the response "
                   "includes a link_token. A conflict without that token cannot be linked.",
    "content": content(ref("GoogleLinkRequired"), dict(link_token="0" * 64, email="demo@example.invalid")),
}
paths["/v1/google/link"]["post"]["responses"]["401"]["description"] = (
    "Unexpected authorization header, invalid or expired token, origin mismatch or incorrect password"
)
paths["/v1/google/link"]["post"]["responses"]["409"]["description"] = (
    "Account already linked or changed during verification"
)
paths["/v1/plan"] = {"get": op(
    "hostedPlan",
    "Hosted only. Read the current plan and overlay history limits for the authenticated owner. "
    "Expiry is a Unix timestamp in seconds for a Pro grant and null for Free.",
    result=(ref("HostedPlan"), dict(
        has_password=True, google_linked=False,
        owner=session["owner"], email="demo@example.invalid", email_verified=True,
        email_verification_enabled=True, beta_available=False,
        plan="pro", source="beta", expires_at=2000000000,
        overlay_history_limits=dict(free=128, pro=512),
    )),
)}
paths["/v1/plan"]["get"]["security"] = [{"bearer": []}]
verification_errors = [400, 404, 409, 413, 415, 422, 429, 503]
paths["/v1/email/verification/request"] = {"post": op(
    "requestEmailVerification",
    "Hosted only. Send one code to the authenticated user's current email. "
    "Wait at least retry_after seconds before requesting a replacement.",
    body=(obj(), {}),
    result=(ref("EmailCodeSent"), dict(expires_in=600, retry_after=60)),
    errors=verification_errors,
)}
paths["/v1/email/verification/confirm"] = {"post": op(
    "confirmEmailVerification",
    "Hosted only. Verify the address using the same session and origin. "
    "Submit the eight digits as a string within ten minutes. Refresh the plan after success.",
    body=(ref("EmailCode"), dict(code="01234567")),
    result=(ref("EmailVerified"), dict(email="demo@example.invalid", verified=True, enabled=True)),
    errors=verification_errors,
)}
for kind in ("request", "confirm"):
    endpoint = paths["/v1/email/verification/" + kind]["post"]
    endpoint["security"] = [{"bearer": []}]
    endpoint["responses"]["400"]["description"] = "Invalid address, malformed request or invalid or expired code"
    endpoint["responses"]["404"]["description"] = "Email verification disabled"
    endpoint["responses"]["409"]["description"] = "Address changed or already verified"
    endpoint["responses"]["422"]["description"] = "Unexpected or missing fields"
    endpoint["responses"]["429"]["description"] = "Delivery or code attempt limit reached"
new_password = defs["RegistrationCredentials"]["properties"]["password"]
defs["PasswordResetRequest"] = obj(email=string)
defs["PasswordResetConfirm"] = obj(
    email=string, code=dict(type="string", pattern="^[a-f0-9]{32}$", writeOnly=True),
    new_password=new_password,
)
defs["PasswordChange"] = obj(current_password=dict(type="string", writeOnly=True), new_password=new_password)
reset = "/v1/password/reset/"
paths[reset + "request"] = {"post": op(
    "requestPasswordReset",
    "Hosted only, without a bearer. Queues a request. Only verified password accounts "
    "can receive a reset code. Wait at least 60 seconds before requesting another.",
    status=202,
    body=(ref("PasswordResetRequest"), dict(email="demo@example.invalid")),
    errors=[400, 404, 413, 415, 422, 429, 503],
)}
paths[reset + "confirm"] = {"post": op(
    "confirmPasswordReset",
    "Hosted only, without a bearer. Submit the latest single-use reset code within ten minutes "
    "and a different password. Success revokes all sessions and requires sign-in.",
    status=204,
    body=(ref("PasswordResetConfirm"), dict(email="demo@example.invalid", code="a"*32, new_password="example-only")),
    errors=verification_errors,
)}
paths["/v1/account/password"] = {"post": op(
    "changePassword",
    "Hosted only. Supply the current password and a different password. "
    "Success revokes all sessions and requires sign-in.",
    status=204,
    body=(ref("PasswordChange"), dict(current_password="old-example", new_password="new-example")),
    errors=[400, 409, 413, 415, 422, 429, 503],
)}
for path in (reset + "request", reset + "confirm", "/v1/account/password"):
    endpoint = paths[path]["post"]
    endpoint["security"] = [{"bearer": []}] if path == "/v1/account/password" else []
    errors = endpoint["responses"]
    if path.startswith(reset):
        errors["404"]["description"] = "Password reset disabled"
        errors["401"]["description"] = "Authorization header not allowed"
    if "409" in errors:
        errors["409"]["description"] = "Account, credential or session changed"
    errors["400"]["description"] = "Malformed request or invalid or expired reset code"
    errors["422"]["description"] = "Invalid fields or password policy violation"
    errors["429"]["description"] = "Password attempt limit reached"
paths["/v1/account/delete/challenge"] = {"post": op(
    "deleteAccountChallenge",
    "Hosted only. Request a single-use Google challenge for account deletion. "
    "Use the returned nonce within two minutes in the same session and origin.",
    body=(obj(), {}),
    result=(ref("GoogleChallenge"), dict(client_id="123-demo.apps.googleusercontent.com", nonce="0"*64)),
    errors=verification_errors,
)}
paths["/v1/account/delete"] = {"post": op(
    "deleteAccount",
    "Hosted only. Permanently erase the signed-in account and its workspace. "
    "Confirm with DELETE and supply either the current password or a fresh Google credential "
    "for the linked identity using a deletion challenge.",
    status=204,
    body=(ref("DeleteAccount"), dict(confirm="DELETE", password="example-only")),
    errors=verification_errors,
)}
for path in ("/v1/account/delete", "/v1/account/delete/challenge"):
    endpoint = paths[path]["post"]
    endpoint["security"] = [{"bearer": []}]
    endpoint["responses"]["400"]["description"] = "Invalid confirmation or malformed request"
    endpoint["responses"]["404"]["description"] = "Google sign-in disabled"
    endpoint["responses"]["409"]["description"] = "Account, credential or session changed"
    endpoint["responses"]["422"]["description"] = "Unexpected or missing fields or mixed proofs"
    endpoint["responses"]["429"]["description"] = "Challenge or verification attempt limit reached"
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

paths["/v1/google/session"]["post"]["responses"]["403"]["description"] = (
    "Registration disabled for new identities, additional verification required or origin rejected"
)

for path in ("/v1/account/password", "/v1/account/delete", "/v1/account/delete/challenge"):
    paths[path]["post"]["responses"]["403"]["description"] = (
        "Origin, host or proxy rejected, proof failed or requested sign-in method unavailable"
    )

# Kick discovery, operator-approved public rooms and private broadcaster consent.
kick = "/v1/live/kick"
kick_slug = dict(type="string", pattern="^[a-z0-9_-]{1,25}$")
kick_channel = obj(uniqueId=kick_slug, nickname=string, viewerCount=dict(type="integer",minimum=0))
paths[kick + "/feed"] = {"get": op(
    "kickFeed", "Public directory. Discovery alone never grants access to alerts.",
    result=(obj(channels=dict(type="array", items=kick_channel, maxItems=25)),dict(channels=[])),
    errors=[429,502,503]
) | {"security": []}}
paths[kick] = {"post": op(
    "kickLive", "NDJSON chat, follows and KICK gifts. Only approved guest rooms admit anonymous readers.",
    body=(obj(uniqueId=kick_slug),dict(uniqueId="creator")), errors=[400,408,409,413,415,422,429,503]
) | {"security": [{},{"bearer":[]}]}}
paths[kick]["post"]["responses"]["200"]["content"] = {
    "application/x-ndjson": {"schema": string, "example": '{"type":"connected","roomId":"kick:123"}\n'}
}
paths[kick]["post"]["responses"]["403"] = {"description":"No grant for this channel"}
paths[kick + "/authorize"] = {
    "get":op("kickGrant","Current ephemeral Kick authorization.",
             result=(obj(uniqueId=dict(type=["string","null"])),dict(uniqueId=None)),errors=[503]),
    "post":op("kickAuthorize","Start a one-time OAuth PKCE challenge for this bearer session.",
              body=(obj(),{}), result=(obj(url=string),dict(url="https://id.kick.com/oauth/authorize")),
              errors=[400,409,429,503]),
    "delete":op("kickDisconnect","Stop private deliveries and remove the authorization.",204,errors=[503]),
}
paths[kick + "/finish"] = {"post":op(
    "kickFinish","Complete the authorization with the same Studio session.",
    body=(obj(code=string,state=string),dict(code="example",state="example")),
    result=(obj(uniqueId=kick_slug),dict(uniqueId="creator")),errors=[400,409,429,502,503]
)}
for endpoint in [*paths[kick + "/authorize"].values(),paths[kick + "/finish"]["post"]]:
    endpoint["security"] = [{"bearer":[]}]
paths[kick + "/finish"]["post"]["responses"]["403"] = {"description":"Kick consent expired or invalid"}
paths[kick + "/callback"] = {"get":op(
    "kickCallback","Browser return to the Studio opener. No credentials exchanged.",errors=[503]
) | {"security":[]}}
paths[kick + "/callback"]["get"]["responses"]["200"]["content"] = {"text/html":{"schema":string}}
paths[kick + "/webhook"] = {"post":op(
    "kickWebhook","Signed Kick delivery. The signature covers message ID, timestamp and original bytes.",204,
    body=({"type":"object"},{}),errors=[400,413,429,502,503]
) | {"security":[], "parameters":[dict(name="Kick-Event-"+key, **{"in":"header"}, required=True,schema=string)
    for key in ("Message-Id","Message-Timestamp","Subscription-Id","Type","Version","Signature")]}}
paths[kick + "/webhook"]["post"]["responses"]["403"] = {"description":"Unsupported or stale event"}

spec = dict(
    openapi="3.1.0",
    info=dict(
        title="Remake minimal local API",
        version="1.9.0",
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
