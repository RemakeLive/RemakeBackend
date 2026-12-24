"""Generate source-linked test verdicts for the pinned reference tree.

Ranges identify the complete executable fixture and expectations. The mapping
unit is a test block, since a loop or a single JSON equality covers many checks.
"""
from pathlib import Path
from collections import Counter
import csv, re, json

base = Path(__file__).resolve().parent
root = base.parent
out = base / 'results'
def read(file):
    with (out/file).open() as f:
        return list(csv.DictReader(f))

def sites(path, first, name):
    lines = (root/path).read_text().splitlines()
    i = int(first)-1
    indent = len(lines[i])-len(lines[i].lstrip())
    end = i
    if path.endswith('.py'):
        while end+1 < len(lines) and (not lines[end+1].strip() or len(lines[end+1])-len(lines[end+1].lstrip()) > indent):
            end += 1
    elif path.endswith('.cjs'):
        end = len(lines)-1
    elif not lines[i].rstrip().endswith('}'):
        end = next((j for j in range(i+1,len(lines)) if lines[j].startswith(' '*indent+'}')),len(lines)-1)
    def at(pattern):
        return [n+1 for n in range(i,end+1) if re.search(pattern,lines[n])]
    body='\n'.join(lines[i:end+1])
    helpers={}
    for match in re.finditer(r'^\s*(?:async )?(?:fn|def) (\w+)\(', '\n'.join(lines), re.M):
        h=match[1]
        if h!=name and re.search(r'\b'+h+r'\(',body):
            helpers[h]='\n'.join(lines).count('\n',0,match.start(1))+1
    delegated={}
    for h,n in helpers.items():
        if h=='check_mutation':
            delegated[h]=sites(path,n,h)['assertions']
    return dict(delegated_assertions=delegated,path=path,first=i+1,last=end+1,
        assertions=at(r'\b(?:assert\w*|debug_assert\w*|expect|panic|ensure|bail)\b|\.assert[A-Z]'),
        fixture_sites=at(r'\b(?:let|const|provide|fixture|repo|setup|pool|seed|insert|create|json!|protocol|exchange|run|invoke|edit|save|guarded|page|put|stage|dict|beforeEach)\b|INSERT INTO'),
        local_helpers=helpers)

# Explicitly reviewed groups. Automatic suffix matches outside this list never pass.
reviewed = {
 'install':'Disposable script release tree, version check, atomic install, system file and tree digest assertions',
 'configuration':'Bind and storage selection from synthetic configuration or real file-backed SQLite open',
 'developer':'Local process, config, discovery, build-environment and file lifecycle assertions',
 'replica':'Workspace selection and settings events, frozen generation, atomic comparison, review and cursor checks',

 'storage_lock':'Shared locks and an exclusive backup over one private directory',
 'heartbeat':'Local link count and SQLite wall-clock heartbeat only',
 'metadata':'Typed advisory, audit projection, format or configuration check',
 'discovery':'Offline discovery input and display rules',
 'backups':'SQLite restore, export and metadata fixtures',
 'selection':'LegacyState mutation and conflict resolution or snapshot validation with original selection values',
 'wire':'Header arrays, limits, query grammar, names and decoded objects',
 'business':'Pin validation, generated IDs, JSON DTOs, error fields and revision arithmetic',
 'catalog':'Page defaults and bounds, kinds and localization',
 'http':'Cursor payloads, metadata paths including 503 errors, duplicates and query decoding',
 'media':'Header bytes, parsed dimensions, type and rejection class',
 'portable':'Display sanitization, labels, widget field failures, variable and decimal fixtures',
 'client':'Plan limits, consumer deserialization, page shape and token limits',
 'database':'SQLite memory commit and unique error, active generation and file pointer',
 'documents':'SQLite published revision, owner filter and identity assertions',
 'drafts':'SQLite document lookups, version history, export, pin checks, BLOB storage and deletion',
 'mirror':'Registry schema, generation, target, ID, version and release metadata',
 'journal':'Versioned SQLite mutations, readbacks, revisions, feed, retention and contract validity',
 'validation':'Versioned library and selection fixtures, record validity, size and key grammar',
}
# Per-contract missing prerequisites in the SQLite repository layer. Some are
# implementation gaps rather than limitations of sql.sqlite or Blood.
repository_gaps = {
 'sqlite_account_exports_blockers_and_deletes_sync_atomically':'Owner account blocker evaluation and atomic account deletion are unavailable. Local restore does not implement account export.',
 'sqlite_account_refuses_to_remove_last_admin':'Requires the account-removal guard and an authoritative administrator set.',
 'sqlite_auth_user_projection_round_trips_better_auth_shape':'Better Auth user schema projection and its identity adapter are missing.',
 'connect_options_redact_remote_auth_tokens_in_debug_output':'No remote libSQL connection-options type. There is no token-handling API to exercise.',
 'sqlite_integrations_deduplicate_redact_and_retain_events':'Missing integration event storage, approved redaction and retention pipeline.',
 'sqlite_library_publication_requires_independent_reviewer_and_hides_provenance':'Independent reviewer authorization and private provenance filtering have no trusted implementation.',
 'remote_sqld_runs_migrations_transactions_and_constraint_classification':'Requires a disposable sqld and remote client. Blood sql.sqlite embeds bsqlite. No compatible remote driver was verified.',
 'sqlite_publication_pipeline_repositories_enforce_the_release_state_machine':'Release review, upload capability, signer and worker state transitions are not implemented by generation metadata.',
 'create_list_read_and_reviewer_fanout':'Reviewer eligibility and recipient-scoped notification delivery are missing.',
 'overlay_review_flow_submit_queue_decide_publish_withdraw':'Review queue, reviewer identity, publish and withdraw transitions are missing.',
 'sqlite_package_plugin_evaluation_uses_active_generation_and_trust_state':'Requires trusted release state including publisher approval, key status and yanks.',
 'sqlite_packages_create_read_evaluate_and_delete':'Requires owner-only package CRUD, visibility checks on pinned overlays and private versus public revision evaluation. Ordinary package persistence remains unimplemented.',
 'sqlite_plans_usage_and_admin_assignment':'Missing administrator-controlled plan assignment and complete usage accounting.',
 'sqlite_publisher_keys_require_valid_proof_and_single_use_grant':'Key proof verification and single-use authorization grants are unsupported.',
 'sqlite_publisher_transfer_is_atomic_and_audited':'No authorized publisher ownership transfer with audit and membership updates.',
 'sqlite_publishers_create_list_members_and_guard_owner':'Membership query alone cannot exercise publisher creation, role mutation or final owner protection.',
 'sqlite_remote_access_invitation_request_grant_lifecycle':'No scoped invitation, grant and revocation lifecycle.',
 'sqlite_remote_hosts_devices_and_revision_lifecycle':'Requires owner-scoped device registration and remote revision fencing.',
 'sqlite_relay_ticket_authentication_and_command_receipts':'Authenticated relay ticket and command receipt lifecycle absent.',
 'create_list_find_and_revoke_roundtrip':'Missing signer key issuance and revocation boundary.',
 'sqlite_oauth_state_is_single_use_and_session_bound':'Requires OAuth state bound to an authenticated session and atomic consumption.',
 'sqlite_step_up_grant_validates_and_consumes_once':'Session-bound privilege elevation and grant consumption unavailable.',
 'sqlite_temporary_publisher_approval_is_single_use_and_audited':'Missing scoped temporary approval consumption and audit.',
}
case_mapping = {
    'db_up_never_invokes_cargo':'Same no-install and non-SQL pgrust script scenarios as the Rust test. Missing-install message, initdb PG_VERSION, two-second timeout, reaped child, managed PID absent, PID file removed and zero calls to Cargo. startup_contract.py also traps Cargo for the entire native test process.',
    'origin_account_partitions_preserve_all_pending_and_reject_foreign_state':'Three independently hashed workspace-v2 directories. Save pending PUT and delete, reload both, check empty third, reject foreign save and copied envelope and retain generation one.',
    'operation_lock_serializes_network_work_but_not_state_staging_and_is_identity_scoped':'Hold an operation lock in a process while checking same-account contention and independent other lock. Stage, save and reload a delete, release the first lock and reacquire while the other remains held.',
    'concurrent_different_uploads_cannot_replace_each_other':'Two independent native processes submit first and other to one quarantine UUID pair. Require one winner, exact digest and verified download.',
    'immutable_content_is_bounded_verified_and_never_overwritten':'Reference bytes and hashes, invalid size and digest, identical retry, differing write refused, download and capture, corruption and invalid key refusal. The path rejection uses an inert local name.',
    'accepts_a_widget_backup': 'Gift-combo document through the pinned widget compiler. Both sets are empty and the kind is gift.',
    'accepts_a_scripted_backup_and_labels_it': 'Original Vue ref and TypeScript handler compiled privately. Script flag true and false on original unscripted document. No evaluation.',
    'refuses_bad_behaviors_and_script_templates': 'All three behavior errors and three template rejections. Pinned compiler diagnostics for plain script and unsupported import.',
    'stun_configuration_is_explicit_bounded_and_has_no_credentials': 'Original absent, deduplicated IPv4-name and IPv6 list, seven invalid inputs and nine-server overflow. Parsing only.',
    'relay_configuration_only_accepts_bounded_operator_https_origins': 'Original default, duplicate origin, scheme, credentials, path and query cases. Parsing only.',
    'audit_event_projection_contains_no_secret_bearing_keys': 'Serialize nil ID and nullable fields. Compare the complete nine-key set. No access to logs.',
    'canonical_json_sorts_keys_recursively': 'Recursively ordered_json on the original two nested objects, exact text including null and array order. No cryptographic use.',
    'advisory_records_map_to_registry_advisories': 'Four severity mappings with message and URL plus unknown severity rejection.',
    'advisory_validation_mirrors_registry_writer_rules': 'Four normalized values and all eleven invalid severity, message and URL cases. None maps to bad input.',
    'remote_libsql_is_rejected_instead_of_being_treated_as_postgres': 'Backup command guard rejects libsql with the expected diagnostic and allows the other two schemes past this check only.',
    'jwks_policy_maps_env_values': 'Parse original three named settings as strings and compare all three intervals and difference from default. No refresh performed.',
    'jwks_policy_default_skips_startup_reload': 'Compare empty config intervals against the pinned Better Auth defaults of 3600, 86400 and 60 seconds. The Rust assertion checks equality only.',
    'libsql_urls_select_sqlite_backend_and_require_a_token': 'Synthetic values only. Missing and supplied token, SQLite backend, empty path, userinfo and query. No driver or secret lookup.',
    'renewal_without_local_links_writes_no_node_heartbeat': 'Real SQLite node count after the no-links branch. Positive control for a local host. No relay or lease operations.',
    'sqlite_node_heartbeat_is_coalesced_until_the_next_interval': 'SQLite heartbeat, delete, immediate retry and simulated stale timestamp. Check counts 1, 0, 1.',
    'backup_lock_excludes_open_stores_and_other_backups': 'Real shared locks on the same inode, cloned by reacquiring before release. Exclusive backup excludes stores and backups until close. No object I/O.',
    'serves_ui_without_capturing_unknown_api_routes': 'Temp index and assets/app.js, four GETs through http.call and PreviewApp. Same four status codes plus body assertions. No production UI mount.',
    'sqlite_local_runner_is_idempotent_and_exposes_repositories': 'Fresh memory migration and rerun. Both missing legacy and workspace heads equal zero. Both persist a write through a further rerun.',
    'railway_configuration_is_rejected_before_connecting': 'Actual no-argument process with empty inherited environment, synthetic database URL and auth secret, Railway name, PORT and BIND_ADDR. Nonzero exit, diagnostic and no secret in either stream. Repeated in migrate and serve modes.',
    'legacy_unconfirmed_cannot_acquire_an_epoch_retroactively': 'Serialize a staged unconfirmed decision. productGuarded and writeEpoch absent. Decode, guard, reject the later epoch, compare full state and confirm absent epoch. Other lab fields have separate schema.',
    'sqlite_backup_restores_and_exports_atomically': 'Restore workspace and legacy records, two automation versions, one overlay and png bytes. Verify three export counts, draft conversion, cursor 7 and rollback on cross-owner collision.',
    'sqlite_stored_backup_metadata_round_trips': 'Insert owner backup, schemaVersion 1, 20 bytes and counts 1/2/3/4. Compare ID, manifest, usage and list. Owner delete and NotFound on reread.',
    'sqlite_registry_generation_lifecycle_is_unique_and_listed': 'Candidate, staged row, root file and manifest in a write transaction. Verify generation 1, candidate and digest. Unique violation on second activation and rollback.',
    'publisher_list_query_preserves_membership_join_and_order': 'Build sql.Query with user-1 for Postgres, check quoted join, filter and order. Also execute against SQLite with another user and reversed insertion order.',
    'unique_ids_are_normalized_like_the_worker': 'Exact six worker ID inputs including optional @, whitespace, empty and length 25.',
    'discovery_cursors_roundtrip_and_reject_junk': 'Round trip offset 20 and abc-XYZ_1, reject all three malformed cases plus bounds.',
    'readiness_reason_truncation_preserves_utf8': 'Clip a two-byte character straddling byte 1024 after 1023 x bytes and preserve a short accented character.',
}
partial = {
 'variables_refuse_secrets_wrong_types_bad_names_and_oversize_values':'No trusted credential scanning for arbitrary portable documents',
}
related = {
 'catalog_lists_published_documents_with_cursors_bound_to_their_query':('documents.json','Owner-only authenticated final assertion absent'),
 'migrate_mode_applies_schema_and_exits_without_listening':('lifecycle.log','Fresh SQLite DDL only. Requires PostgreSQL upgrade and ledger'),
 'server_mode_listens_and_reports_ready_after_migrations':('lifecycle.log','Startup works but readiness remains 503'),
}
profiles={}
for profile in ['dev','release']:
    info=json.loads((out/(profile+'.json')).read_text())
    assert info['release']==(profile=='release') and info['ok'] and info['cached']==0
    assert info['executed']==info['passed']==len(info['choices'])
    profiles[profile]={x['name']:n for n,x in enumerate(info['choices']) if x['observation']['engine']==('native' if profile=='dev' else 'release') and x['observation']['stop']=='Complete'}
reference=(out/'reference.log').read_text().splitlines()
env={m[1]:m[2] for line in reference if (m:=re.match(r'test (.*?) \.\.\. ignored, (.*)',line))}
process_partial = {
 'v2_response_limit_checks_declared_and_streamed_bytes':'Both declared and chunked length checks over anonymous loopback. No authenticated snapshot request.',
 'held_real_absence_response_cannot_clear_a_newer_durable_delete_after_reload':'Real durable stale-delete check, no authenticated in-flight request or issued absence proof',
 'workspace_write_acknowledgement_accepts_jsonb_decimal_normalization_without_rounding':'Local acknowledgment checks. No authenticated PUT or captured request body',
 'library_body_digest_links_private_public_and_exported_source':'Public body and changed digest checks only. No private read/export, number token spellings remain encoder dependent',
 'library_documents_accept_fork_provenance_only_on_private_metadata':'Public provenance rejection only. No authenticated fork metadata',
 'native_and_anonymous_v2_requests_refuse_redirects_and_surface_server_outcomes':'Anonymous 307 and no second connection only. No authenticated outcomes',
 'variables_are_discovered_as_an_optional_collection_and_staged_through_the_normal_path':'Discovery and staging. Missing authenticated writes and reads',
}
protected = {
 'pull_count_includes_final_and_empty_pages_and_preserves_legacy_api':'Uses Session::connect and authenticated legacy feed. No native bearer session.',
 'push_conflict_that_the_feed_resolves_identically_succeeds_automatically':'Uses authenticated legacy push, HTTP conflict and feed refresh. Isolated local transitions do not cover this contract.',
 'refuses_redirects_before_forwarding_bearer':'Original bearer-bearing session path unavailable. Only anonymous redirect checks ran.',
 'added_methods_fail_closed_before_dispatch_and_require_real_no_content_success':'Requires authenticated library delete, submit and withdraw transport and real 204 semantics.',
 'private_document_filters_versions_and_conditional_delete_follow_actual_routes':'Private library routes need authenticated owner-scoped document reads and writes.',
 'workspace_conditional_crud_keeps_v2_cursors_and_wire_preconditions':'Requires authenticated CRUD on the original session. Local SQLite operations alone cannot cover the wire checks.',
 'epoch_responses_reject_malformed_or_ambiguous_wire_values':'Requires native_session and write barrier requests including status mapping.',
}
process={}
for stem in ('reader','store','local'):
    file='blood/'+stem+'_contract.py'
    logs=[stem+'-'+profile+'.log' for profile in profiles]
    dev_log,release_log=[(out/log).read_text() for log in logs]
    assert dev_log==release_log, 'Wait for both process profiles to finish'
    assert len(dev_log.splitlines())=={'reader':15,'store':27,'local':4}[stem]
    for lineno,line in enumerate((root/file).read_text().splitlines(),1):
        m=re.match(r'def (\w+)\(',line)
        if m and all(re.search(r'^PASS '+m[1]+r'(?: \d+ requests)?$',(out/log).read_text(),re.M) for log in logs):
            process[m[1]]=(sites(file,lineno,m[1]),logs)
assert len(process)==46
records=[]
for t in read('tests.csv'):
    c,case=t['crate'],t['test']
    name=case.split('::')[-1]
    path,first=t['rust_source'].rsplit(':',1)
    origin=sites(path,first,name)
    environment=env.get(case,'Cargo default offline suite')
    if c=='cloud-client' and 'TcpListener' in '\n'.join((root/path).read_text().splitlines()[origin['first']-1:origin['last']]):
        environment='SDK tests with local TCP fixture'
    if c in ['devtools','devtools-core']: environment='Rust developer tooling and disposable process or filesystem fixtures'
    if 'sqlite_' in case: environment=env.get(case,'disposable SQLite')
    if 'overlays::' in case and name.startswith(('accepts','refuses_bad')): environment+=' with pinned tiktools-toolchain'
    rid=' / '.join([c,t['target'],case])
    r=dict(id=rid,crate=c,original=origin,environment=environment,reference=t['rust'],prior_run=t['additional_rust'],
           reference_log='reference.log',native=None,evidence=[],reason=t['scope'],result='unported')
    if c=='devtools' and t['target']=='tests/cli.rs':
        logs=['dev-cli.log','release-cli.log']
        assert t['rust']=='ok' and all('test '+name+' ... ok' in (out/log).read_text() for log in logs)
        r.update(native=origin,result='equivalent-pass',reason='',evidence=logs,
            mapping='dev_contract.py compiles these exact Rust assertions with CARGO_BIN_EXE_remake-dev invoking the native Blood dev subcommand')
    elif name in process:
        source,logs=process[name]
        assert t['rust']=='ok'
        r.update(native=source,evidence=logs,result='equivalent-pass',reason='',
            mapping='Independent native CLI processes on temporary files or ephemeral loopback fixtures. Compare source blocks and calls.')
        if c=='cloud-contracts' or name=='all_five_collections_use_composite_keys_and_refuse_invalid_portable_data_atomically':
            r.update(result='partial',reason='Structural, size and ID assertions only. No safe-tree screening or import approval.')
        if name in process_partial:
            r.update(result='partial',reason=process_partial[name])
    elif name in protected:
        r.update(result='blocked',reason=protected[name])
    elif t['blood_case']:
        group=t['blood_case'].split('_tests')[0]
        r['native']=sites('blood/'+t['blood_case'],t['blood_line'],name)
        r['evidence']=[k+'.json#/choices/'+str(v['remake.'+name]) for k,v in profiles.items()]
        assert t['rust']=='ok'
        if name in partial:
            r.update(result='partial',reason=partial[name])
        else:
            assert group in reviewed
            r.update(result='equivalent-pass',reason='',mapping=reviewed[group])
    elif name in related:
        log,reason=related[name]
        r.update(result='partial',reason=reason,evidence=[log])
    elif c in ('devtools','devtools-core'):
        r['reason']='Missing managed database lifecycle including child initialization and SQL readiness. No production database start or reset.'
    elif c=='cloud-storage':
        r.update(result='blocked',reason='Storage capability binding, integrity and cross-process locking unavailable')
    elif c=='cloud-persistence' and name in repository_gaps:
        r.update(result='blocked',reason=repository_gaps[name])
    elif c=='cloud-persistence' and re.search('account|approval|backup|publisher|notification|remote|review|publication|integrations|admin|snapshot|package|signer|auth_|step_up',case):
        r.update(result='blocked',reason='Requires protected repository lifecycle, trusted identity, storage or publication. See '+path)
    elif case in env or re.search(r'^(?:auth_tests|security_headers|scanner|snapshot_worker|snapshot_export|step_up_tests|login_code|remote|desktop|moderation|local_backup|sqlite_mode_tests)::|auth|signature|signer|credential|token|step_up|keychain|oauth|relay|secret|permission|trust|revocation|verification|signed|peer|session|access_control',case) or c in ['cloud-verifier','cloud-snapshot','cloud-peer-relay'] or name in ['accepts_a_widget_backup','accepts_a_scripted_backup_and_labels_it']:
        r['result']='blocked'
        if case.startswith(('remote::','desktop::','login_code::','sqlite_mode_tests::')): r['reason']='Authenticated transport, peer or desktop handoff lifecycle unavailable'
        if case.startswith(('scanner::','snapshot_worker::','snapshot_export::','local_backup::','moderation::')): r['reason']='No verified storage, scanner, publication or recovery workflow'
        if case.startswith('security_headers::'): r['reason']='Original security middleware, HTTPS origin and TLS boundary unavailable'
        if case in env: r['reason']=env[case]+'. '+r['reason']
        if 'overlays::' in case: r['reason']='Pinned widget compiler protocol, subprocess deadlines and diagnostics absent'
        if 'auth_tests::' in case and 'Blocked. Requires verified' not in r['reason']: r['reason']='No Better Auth or authenticated application harness. '+r['reason']
    if r['result']=='unported' and r['reason'].startswith('Blocked.'):
        r['result']='blocked'
    if r['result']=='blocked' and r['reason'].startswith('Unported'):
        r['reason']='Protected identity, service lifecycle or access control missing in '+path
    if name in case_mapping:
        assert r['result']=='equivalent-pass', name
        r['mapping']=case_mapping[name]
        if name=='db_up_never_invokes_cargo':
            for mode in profiles:
                report=json.loads((out/f'startup-{mode}.json').read_text())
                assert report['cargo_invocations']==0 and report['native']['ok']
                assert report['native']['choices'][0]['name']=='remake.'+name
                assert report['native']['release']==(mode=='release')
            r['supplementary_evidence']=['startup-dev.json','startup-release.json']
    records.append(r)
assert len(records)==470
assert {r['id'].split('::')[-1] for r in records if r['crate']=='cloud-persistence' and r['result']=='blocked'} == set(repository_gaps)
for t in read('other-tests.csv'):
    path=t['path']
    records.append(dict(id=path+' / '+t['case'],crate='outside default',original=sites(path,t['line'],t['case']),
        environment=t['outside_default_cargo_suite'],reference=t['reference'],reference_log='other-suites.log',native=None,evidence=[],
        result='blocked' if t['outside_default_cargo_suite'] in ['native-peer-acceptance','os-keychain'] or 'playwright' in path else 'unported',reason=t['blood']))
    if t['outside_default_cargo_suite']=='Node':
        logs=['admin-dev.log','admin-release.log']
        for log in ['admin-reference.log',*logs]:
            data=(out/log).read_text()
            assert re.search(r'^ok [0-9]+ - '+re.escape(t['case'])+r'$',data,re.M) and '# fail 0' in data
        file='blood/configuration.blood'
        line=next(i for i,x in enumerate((root/file).read_text().splitlines(),1) if x.startswith('fn admin_fixture_error('))
        records[-1].update(reference_log='admin-reference.log',native=sites(file,line,'admin_fixture_error'),
            result='equivalent-pass',evidence=logs,reason='',mapping='admin_contract.py substitutes only the process and argument in the Node harness. Same environment and assertions. No service launch.')
assert len(records)==556
assert len({r['id'] for r in records})==len(records)
(out/'equivalence.jsonl').write_text(''.join(json.dumps(r,ensure_ascii=False)+'\n' for r in records))
with (out/'coverage.csv').open('w') as f:
    w=csv.writer(f,lineterminator='\n')
    keys=['equivalent-pass','partial','blocked','unported']
    w.writerow(['crate','cases',*keys])
    for group in sorted(set(r['crate'] for r in records))+['default total']:
        counts=Counter(r['result'] for r in records if r['crate']==group or (group=='default total' and r['crate']!='outside default'))
        w.writerow([group,sum(counts.values()),*[counts[k] for k in keys]])
