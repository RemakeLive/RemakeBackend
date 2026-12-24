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
    (
        print(p, len(re.findall(r"\.route\(", s)), len(re.findall(r'\.route\(\s*"', s)))
        if ".route(" in s
        else None
    )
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
        m = re.match(r'^\s*test\("([^"]+)"', line)
        if not m:
            continue
        name = m[1]
        assert name in passed and name not in tests, name
        end = next(
            (
                j
                for j in range(i + 1, len(lines))
                if re.match(
                    r"^" + (" " * (len(line) - len(line.lstrip()))) + r"\}(\)|, )",
                    lines[j],
                )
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
queue = json.loads(Path("queue.json").read_text())
assert len(queue) == 104
queued_partial = {
    name.split("::")[-1]: d["gap"] for name, d in queue.items() if d.get("partial")
}
partial = {
    **queued_partial,
    "admin_read_apis_authorize_paginate_and_redact": "SQL-seeded queue and role grants. Missing publisher creation and approval lifecycle.",
    "forking_a_public_document_copies_it_privately_with_metadata_provenance": "Private copies and review exercised. Missing account export.",
    "populated_pre_v2_upgrade_and_real_archive_restore_preserve_all_domains": "Staged migrations and real archive with synthetic auth and object data. Missing complete Rust identity, review, trust history and lock assertions.",
    "workspace_head_and_key_pages_are_strict_and_keep_collection_identity": "Cookie transport. Missing explicit native session header assertions.",
    "workspace_conditional_crud_keeps_v2_cursors_and_wire_preconditions": "Cookie transport. Missing explicit native session header assertions.",
    "sync_conflicts_tombstones_and_user_isolation": "Both drivers exercise cookie sync, tombstones and conflicts in legacy-flow.ts. Missing account export and native assertions.",
    "sqlite_mode_serves_local_sync_and_remote_authentication_boundary": "Local authenticated sync only, no remote control",
    "library_independent_publication_immutable_versions_withdrawal_and_cleanup": "Two users, approval and withdrawal, incomplete cleanup assertions",
    "asset_labels_listing_rename_and_guarded_delete": "HTTP label and owner-bound pages, overlay reference tested separately at repository level",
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
                "sqlite_mode": (69, 91),
                "library_independent": (125, 178),
                "asset_labels": (188, 209),
            }[
                next(
                    prefix
                    for prefix in [
                        "sqlite_mode",
                        "library_independent",
                        "asset_labels",
                    ]
                    if key.startswith(prefix)
                )
            ]
            case["assertions"] = [n for n in case["assertions"] if lo <= n <= hi]
            assert case["assertions"]
    elif key in tests:
        assert key not in mapped and (
            tests[key]["assertions"] or key.startswith("webhook_integration_")
        ), key
        case.update(tests[key], status="passed")
        mapped.add(key)
    else:
        area = Path(case["reference"][0].split(":")[0]).stem
        case.update(gap=f"{area} lacks a verified Bun equivalent for {key}", area=area)
    if key in tests and key.startswith(
        ("admin_read_", "forking_a_", "fork_respects_library_")
    ):
        file, lo, hi = (
            ("admin-read.test.ts", 74, 178)
            if key.startswith("admin")
            else ("pg-app.test.ts", 340, 351)
        )
        case.update(
            sharedFixture=f"{file}:{lo}-{hi}",
            sharedAssertions=[
                i
                for i, l in enumerate(Path(file).read_text().splitlines(), 1)
                if lo <= i <= hi and "expect(" in l
            ],
        )
    if key.startswith("webhook_integration_"):
        lines = Path("integrations.test.ts").read_text().splitlines()
        start = next(
            i
            for i, l in enumerate(lines)
            if l.startswith("async function exerciseWebhook")
        )
        stop = next(i for i, l in enumerate(lines[start:], start) if l == "}")
        case.update(
            driver="PostgreSQL 17.12",
            sharedFixture=f"integrations.test.ts:{start+1}-{stop+1}",
            sharedAssertions=[
                i + 1 for i in range(start, stop) if "expect(" in lines[i]
            ],
        )
    if key == "remote_sqld_runs_migrations_transactions_and_constraint_classification":
        case["driver"] = "sqld 0.24.32"
    if key == "sync_conflicts_tombstones_and_user_isolation":
        case.update(
            sharedFixture="legacy-flow.ts",
            sharedAssertions=[
                i
                for i, l in enumerate(
                    Path("legacy-flow.ts").read_text().splitlines(), 1
                )
                if "expect(" in l
            ],
        )
    if (
        key in tests
        and tests[key]["fixture"].startswith(
            ("postgres.test", "epochs.test", "pg-app.test", "ordinary.test")
        )
        and not key.startswith(("railway", "advisory_validation"))
        or key.startswith(("admin_read_apis_", "populated_pre_v2_"))
    ):
        case["driver"] = "PostgreSQL 17.12"
assert set(tests) - mapped == {
    flow,
    *queued_partial,
    "CLI preserves fixture failures and skipped JUnit identities",
    "SQLite webhook reception and revocation survive application reload",
    "admin_read_apis_authorize_paginate_and_redact",
    "forking_a_public_document_copies_it_privately_with_metadata_provenance",
    "populated_pre_v2_upgrade_and_real_archive_restore_preserve_all_domains",
    "workspace_head_and_key_pages_are_strict_and_keep_collection_identity",
    "workspace_conditional_crud_keeps_v2_cursors_and_wire_preconditions",
    "SQLite reference history converges across restarts with missing role, release identity and RTC timestamp",
    "SQLite migration refuses data loss, ledger gaps and incomplete service readiness",
    "SQLite admin read access follows current roles and returns only redacted fields",
    "PostgreSQL draft history restores by id and rolls back preview and foreign collisions",
    "PostgreSQL owner notifications and plan",
    "PostgreSQL snapshot restores workspace, legacy records and immutable asset ids",
    "bounded HTTP catalog follows live status, ASCII order, target and response budget",
    "SQLite restore rolls back previews, corrupt assets and foreign collisions",
    "loopback client persists, pushes, reads anonymous catalog and pulls a deletion",
    "sync_conflicts_tombstones_and_user_isolation",
    "username_set_sign_in_and_availability",
    "local public surface and disabled integrations",
    "Clever generated API over reference bounds",
    "Clever capacity rule against exact arithmetic and JS admission guard",
}
# Original Rust fixtures remain the authority for future ports.
for case in cases:
    path, line = case["reference"][0].rsplit(":", 1)
    first = int(line)
    source = sources[Path(path)].splitlines()
    end = next(
        (
            n
            for n in range(first, len(source))
            if re.match(
                r"^"
                + re.escape(
                    source[first - 1][
                        : len(source[first - 1]) - len(source[first - 1].lstrip())
                    ]
                )
                + r"\}\s*$",
                source[n],
            )
        ),
        len(source) - 1,
    )
    case["referenceAssertions"] = [
        i + 1
        for i in range(first - 1, end + 1)
        if re.search(r"\bassert(?:_eq|_ne|_matches)?!", source[i])
    ]
    key = case["name"].split("::")[-1]
    if not case["referenceAssertions"]:
        helper = {
            "cloud_v2_tests.rs": "workspace_fence_waits_for_earlier_write",
            "schema_v2_recovery_tests.rs": "run_drill",
            "native_relay_tests.rs": "run",
            "rtc_signaling_tests.rs": "run",
        }[Path(path).name]
        start = next(
            i for i, l in enumerate(source) if l.startswith("async fn " + helper + "(")
        )
        stop = next(i for i, l in enumerate(source[start:], start) if l == "}")
        case.update(
            referenceHelper=f"{path}:{start+1}-{stop+1}",
            referenceAssertions=[
                i + 1
                for i in range(start, stop)
                if re.search(r"\bassert(?:_eq|_ne|_matches)?!", source[i])
            ],
        )
    if key in (
        "migrate_mode_applies_schema_and_exits_without_listening",
        "server_mode_listens_and_reports_ready_after_migrations",
    ):
        case.update(sharedFixture="postgres.test.ts:57-64", sharedAssertions=[59])
    if key.startswith(("workspace_barrier_waits", "workspace_required_epoch_waits")):
        lines = Path("epochs.test.ts").read_text().splitlines()
        start = next(i for i, l in enumerate(lines) if "async function fence(" in l)
        stop = next(
            i for i, l in enumerate(lines[start:], start) if l.startswith("  test(")
        )
        case.update(
            sharedFixture=f"epochs.test.ts:{start+1}-{stop}",
            sharedAssertions=[
                i + 1 for i in range(start, stop) if "expect(" in lines[i]
            ],
        )
    if key in {
        "state_survives_restart_and_stale_writers_cannot_overwrite",
        "concurrent_generation_cas_has_one_winner_and_retains_the_other_staged_copy",
    }:
        lines = Path("client.test.ts").read_text().splitlines()
        start = next(i for i, l in enumerate(lines) if "async function contend(" in l)
        stop = next(
            i for i, l in enumerate(lines[start:], start) if l.startswith("test(")
        )
        case.update(
            sharedFixture=f"client.test.ts:{start+1}-{stop}, store-worker.ts",
            sharedAssertions=[
                i + 1 for i in range(start, stop) if "expect(" in lines[i]
            ],
        )
    if key.startswith("push_conflict_"):
        lines = Path("selections.test.ts").read_text().splitlines()
        start = next(i for i, l in enumerate(lines) if "async function compete(" in l)
        stop = next(
            i for i, l in enumerate(lines[start:], start) if l.startswith("test(")
        )
        case.update(
            sharedFixture=f"selections.test.ts:{start+1}-{stop}",
            sharedAssertions=[
                i + 1 for i in range(start, stop) if "expect(" in lines[i]
            ],
        )
    if key.startswith(
        (
            "push_conflict_",
            "pull_count_",
            "held_real_absence",
            "ascii_punctuation_",
            "workspace_responses_",
            "variables_are_discovered_",
            "workspace_head_and_key_",
            "workspace_conditional_crud_",
        )
    ):
        case["transport"] = (
            "Cookie loopback counterpart. Native bearer transport excluded."
        )
    if case["status"] == "unported":
        family = case["name"].split("::")[0]
        case["area"] = case["target"].split("/")[0] + "/" + family
    if case["status"] != "passed":
        area = case["target"].split("/")[0] + "/" + case["name"].split("::")[0]
        stream = next(
            (
                label
                for regex, label in [
                    ("devtools", "developer tools and process management"),
                    ("remote|relay|rtc", "remote transport and session lifecycle"),
                    (
                        "auth|login|step_up|sync_credentials|desktop|account|temporary_log",
                        "identity, scoped authorization and account lifecycle",
                    ),
                    (
                        "publisher|package|registry|signer|snapshot|verifier|moderation|scanner|release|overlay",
                        "publication, trust and moderation",
                    ),
                    ("cloud-client", "client and durable synchronization"),
                    (
                        "storage|backup|recovery|driver|sqlite_local",
                        "storage and recovery",
                    ),
                    ("v3|library|assets", "catalog, library and media"),
                    ("config", "configuration and service lifecycle"),
                ]
                if re.search(regex, area)
            ),
            "application API and persistence",
        )
        case.update(
            workstream=stream,
            constraint=(
                "excluded fixture"
                if case["status"] == "blocked"
                else "implementation gap"
            ),
        )
    if case["name"] in queue:
        plan = queue[case["name"]]
        assert plan["target"] == case["target"]
        case["queueAt"] = "2f2cce5"
        if "scope" in plan:
            case["scope"] = plan["scope"]
        if case["status"] != "passed":
            assert case["workstream"] == plan["workstream"]
            case.update(gap=plan["gap"], constraint=plan["constraint"])
        else:
            assert "gap" not in plan
runs = json.loads((e / "cli.json").read_text())["runs"]
junit = {}
for run in runs:
    assert run["status"] == "passed" and sorted(run["expected"]) == sorted(
        c["id"] for c in run["cases"]
    )
    for c in run["cases"]:
        assert c["status"] == "passed" and c["id"] not in junit
        junit[c["id"]] = run["kind"]
for name, test in tests.items():
    jid = test["fixture"].split(":")[0] + "::" + name
    assert jid in junit, jid
    for c in cases:
        if c.get("fixture") == test["fixture"]:
            c.update(junitId=jid, lane=junit[jid])
assert len(junit) == len(tests)
save(
    "queue-status",
    {
        w: dict(
            Counter(
                c["status"]
                for c in cases
                if c["name"] in queue and queue[c["name"]]["workstream"] == w
            )
        )
        for w in sorted({d["workstream"] for d in queue.values()})
    },
)
save(
    "outstanding",
    {
        w: dict(Counter(c["status"] for c in cases if c.get("workstream") == w))
        for w in sorted({c["workstream"] for c in cases if "workstream" in c})
    },
)
assert len(cases) == 470
log = (e / "bun.txt").read_text().splitlines()
for case in cases:
    assert case["referenceAssertions"], case["name"]
    if case["status"] in ("passed", "partial"):
        assert case["assertions"] or case.get("sharedAssertions"), case["name"]
        file, line = case["evidence"].rsplit(":", 1)
        assert Path(file) == e / "bun.txt" and "(pass)" in log[int(line) - 1]
    if case["status"] != "passed":
        assert case["gap"] and case["workstream"]
save("parity", cases)
save(
    "remaining",
    dict(
        sorted(Counter(c["area"] for c in cases if c["status"] == "unported").items())
    ),
)
registrations = json.loads((e / "hono.json").read_text())


def normalize(s):
    return re.sub(r"\{\*path\}", "*", re.sub(r"\{\w+\}|:\w+", ":param", s))


pg = json.loads((e / "hono-pg.json").read_text())
assert set(pg) <= set(registrations)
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
    r.update(bun=bun, postgres=[s for s in bun if s in pg])
    if bun:
        r.update(status="registered", evidence="evidence/hono.json")
        if r["path"].startswith(
            (
                "/api/v1/admin/overview",
                "/api/v1/admin/publishers",
                "/api/v1/admin/audit",
                "/api/v1/sync/",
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
