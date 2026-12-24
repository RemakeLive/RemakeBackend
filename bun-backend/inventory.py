from pathlib import Path
import json, re, tomllib

root = Path("../crates")


def save(name, rows):
    Path("evidence/" + name + ".json").write_text(json.dumps(rows, indent=2) + "\n")


sources = {p: p.read_text() for p in root.rglob("*.rs")}
cases = []
for line in Path("evidence/cases.tsv").read_text().splitlines():
    target, name = line.split("\t")
    needle = "fn " + name.split("::")[-1] + "("
    matches = [
        f"{p}:{s.count(chr(10), 0, s.index(needle)) + 1}"
        for p, s in sources.items()
        if p.parts[2] == target.split("/")[0] and needle in s
    ]
    if len(matches) != 1:
        print(name, matches)
    cases.append(
        dict(
            target=target,
            name=name,
            reference=matches,
            status="unported",
            fixture=None,
            assertions=None,
            evidence=None,
        )
    )
assert len(cases) == 470
save(
    "features",
    {
        p.parent.name: dict(
            features=tomllib.loads(p.read_text()).get("features", {}),
            modules=sorted(
                str(f.relative_to(p.parent)) for f in p.parent.rglob("*.rs")
            ),
        )
        for p in root.glob("*/Cargo.toml")
    },
)
routes = []
for p, s in sorted(sources.items()):
    if (
        p.parts[2] != "cloud-api"
        or "tests" in p.name
        or p.name == "security_headers.rs"
    ):
        continue
    s = s.split("#[cfg(test)]\nmod tests")[0]
    for m in re.finditer(
        r'\.(route|route_service|nest_service)\(\s*"([^"]+)",(.*?)(?=\n\s*\.(?:route|nest|merge|with_state|layer|route_layer)|;|\n\})',
        s,
        re.S,
    ):
        kind, path, body = m.groups()
        if kind == "nest_service":
            path += "/{*path}"
        methods = (
            re.findall(r"\b(get|put|patch|delete|post|head|options|any)\(", body)
            if kind == "route"
            else ["get"]
        )
        if not methods:
            print(path, body[:80])
        for method in methods:
            routes.append(
                dict(
                    method=method.upper(),
                    path=path,
                    source=f"{p}:{s.count(chr(10), 0, m.start()) + 1}",
                    status="unported",
                )
            )
    print(
        p, len(re.findall(r"\.route\(", s)), len(re.findall(r'\.route\(\s*"', s))
    ) if ".route(" in s else None
routes.append(
    dict(
        method="ANY",
        path="/api/auth/{*path}",
        source="better-auth-rs a2bfb5d axum_integration::auth_routes",
        status="unported",
    )
)
print(len(routes))

# Keep baseline pass evidence separate from the mapped Bun assertions.
from collections import Counter

e = Path("evidence")
listed = re.findall(r"^(.+): test$", (e / "rust-list.txt").read_text(), re.M)
assert sorted(listed) == sorted(c["name"] for c in cases)
baseline = {}
for i, line in enumerate((e / "rust.txt").read_text().splitlines(), 1):
    m = re.fullmatch(r"test ([\w:]+) \.\.\. ok", line)
    if m:
        baseline[m[1]] = f"evidence/rust.txt:{i}"
baseline["real_backend_epoch_contract"] = (
    "child via "
    + baseline["cloud_v2_tests::actual_app_sdk_epoch_contract_against_postgres"]
)
assert len(baseline) == 467
log = (e / "bun.txt").read_text()
assert " 0 fail" in log
passed = {
    s.split("(pass) ")[1].split(" [")[0]: f"evidence/bun.txt:{i}"
    for i, s in enumerate(log.splitlines(), 1)
    if s.startswith("(pass) ")
}
tests = {}
for file in Path(".").glob("*.test.ts"):
    lines = file.read_text().splitlines()
    for i, line in enumerate(lines):
        m = re.match(r'^test\("([^"]+)"', line)
        if not m:
            continue
        name = m[1]
        assert name in passed and name not in tests, name
        end = next(
            (
                j
                for j in range(i + 1, len(lines))
                if lines[j].startswith("})") or lines[j].startswith("}, ")
            ),
            len(lines) - 1,
        )
        tests[name] = dict(
            fixture=f"{file}:{i + 1}-{end + 1}",
            assertions=[j + 1 for j in range(i, end + 1) if "expect(" in lines[j]],
            evidence=passed[name],
        )
assert len(tests) == len(passed)
flow = next(k for k in tests if k.startswith("migrate,"))
partial = {
    "migrate_mode_applies_schema_and_exits_without_listening": "SQLite one-shot exit only, no PostgreSQL schema or log checks",
    "server_mode_listens_and_reports_ready_after_migrations": "SQLite loopback process, different config and readiness ledger",
    "readiness_refuses_missing_or_incompatible_schema": "Missing table makes live readiness fail, no PostgreSQL checksums",
    "sqlite_mode_serves_local_sync_and_remote_authentication_boundary": "Local authenticated sync only, no remote control",
    "workspace_barrier_fences_a_delayed_http_write_and_is_account_scoped": "Two users and stale epoch, no suspended request body",
    "workspace_required_epoch_blocks_delayed_legacy_and_is_irreversible": "Missing epoch refusal after transition, no delayed stream",
    "library_independent_publication_immutable_versions_withdrawal_and_cleanup": "Two users, approval and withdrawal, incomplete cleanup assertions",
    "asset_labels_listing_rename_and_guarded_delete": "HTTP label and owner-bound pages, overlay reference tested separately at repository level",
    "me_backup_and_restore_dry_run_report_a_versioned_summary": "Backup download only, no dry run or restore",
    "username_set_sign_in_and_availability": "Set, normalize, uniqueness, availability and valid login only",
}
blocked = {
    "google_jwks_live_refresh_smoke": "External live service excluded",
    "real_clamav_scans_staging_packages": "Needs daemon and nine staging packages",
    "staging_official_packages_install_with_pinned_client": "Needs independent staging pin and registry",
}
mapped = set()
for case in cases:
    name = case["name"]
    key = name.split("::")[-1]
    case["rustEvidence"] = baseline.get(name)
    if key in blocked:
        case.update(status="blocked", gap=blocked[key])
    elif key in partial:
        case.update(tests.get(key, tests[flow]), status="partial", gap=partial[key])
        if key not in tests:
            # The process fixture is shared. Only the assertions below are relevant.
            lo, hi = {
                "migrate_mode": (60, 60),
                "server_mode": (55, 60),
                "readiness": (246, 246),
                "sqlite_mode": (69, 91),
                "workspace_barrier": (70, 91),
                "workspace_required": (70, 79),
                "library_independent": (125, 178),
                "asset_labels": (188, 209),
                "me_backup": (212, 212),
            }[
                next(
                    prefix
                    for prefix in [
                        "migrate_mode",
                        "server_mode",
                        "readiness",
                        "sqlite_mode",
                        "workspace_barrier",
                        "workspace_required",
                        "library_independent",
                        "asset_labels",
                        "me_backup",
                    ]
                    if key.startswith(prefix)
                )
            ]
            case["assertions"] = [n for n in case["assertions"] if lo <= n <= hi]
            if key.startswith("server_mode"):
                case["assertions"] = [62, 232]
            assert case["assertions"]
    elif key in tests:
        assert key not in mapped and tests[key]["assertions"]
        case.update(tests[key], status="passed")
        mapped.add(key)
    else:
        case.update(gap="No equivalent Bun fixture and assertions")
assert set(tests) - mapped == {
    flow,
    "username_set_sign_in_and_availability",
    "local public surface and disabled integrations",
    "Clever generated API over reference bounds",
    "Clever capacity rule against exact arithmetic and JS admission guard",
}
save("parity", cases)
registrations = json.loads((e / "hono.json").read_text())


def normalize(s):
    return re.sub(r"\{\*path\}", "*", re.sub(r"\{\w+\}|:\w+", ":param", s))


matched = set()
for r in routes:
    key = r["method"] + " " + r["path"]
    bun = [
        s
        for s in registrations
        if normalize(s) == normalize(key)
        or (r["method"] == "ANY" and " /api/auth/" in s)
    ]
    matched.update(bun)
    r.update(bun=bun)
    if bun:
        r.update(status="registered", evidence="evidence/hono.json")
        if r["path"].startswith(
            (
                "/api/v2/",
                "/api/v3/",
                "/api/auth/",
                "/api/v1/me/notifications",
                "/desktop/",
                "/health/ready",
            )
        ):
            r["status"] = "partial"
        if "operations/" in key:
            r["status"] = "unsupported"
assert matched == set(registrations), set(registrations) - matched
assert len(routes) == len({(r["method"], r["path"]) for r in routes}) == 215
save("routes", routes)
print(Counter(c["status"] for c in cases), Counter(r["status"] for r in routes))
