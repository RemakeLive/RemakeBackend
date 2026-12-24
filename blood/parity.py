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

 'selection':'Export snapshot validation, duplicate and cursor errors, collection and unknown-field rejection',
 'wire':'Header arrays, limits, query grammar, names and decoded objects',
 'business':'Pin validation, generated IDs, JSON DTOs, error fields and revision arithmetic',
 'catalog':'Page defaults and bounds, kinds and localization',
 'http':'Cursor payloads, duplicates and query decoding',
 'media':'Header bytes, parsed dimensions, type and rejection class',
 'portable':'Display sanitization, labels, widget field failures, variable and decimal fixtures',
 'client':'Plan limits, consumer deserialization, page shape and token limits',
 'database':'SQLite memory commit and unique error, active generation and file pointer',
 'documents':'SQLite published revision, owner filter and identity assertions',
 'drafts':'SQLite version history, revisions, pin checks, BLOB storage and deletion',
 'mirror':'Registry schema, generation, target, ID, version and release metadata',
 'journal':'Versioned SQLite mutations, readbacks, revisions, feed, retention and contract validity',
 'validation':'Versioned library and selection fixtures, record validity, size and key grammar',
}
partial = {
 'serves_ui_without_capturing_unknown_api_routes':'Actual static file status dispatch in memory only. Admin origin middleware and server mount omitted.',
 'db_up_never_invokes_cargo':'Bounded initdb and postgres trial, process timeout and cleanup. PATH shim only in children. No full database manager or managed_pid API.',

 'debug_never_prints_the_password':'Explicit diagnostic formatting only. No Rust Debug trait counterpart',
 'install_verify_and_detect_tampering':'Detects changed executable, but typed absence lacks original error text',

 'variables_refuse_secrets_wrong_types_bad_names_and_oversize_values':'No trusted credential scanning for arbitrary portable documents',
 'metadata_paths_use_canonical_dot_shard_and_preserve_safe_paths':'Missing path is represented as None. Exact 503 mapping absent',
 'sqlite_catalog_pages_summaries_and_versions_are_generation_scoped':'Absent generation maps to None. Distinct typed NotFound error missing',
 'sqlite_library_create_update_versions_and_delete':'Offline export via history, caller digest, no canonical digest generation',
}
related = {
 'catalog_lists_published_documents_with_cursors_bound_to_their_query':('documents.json','Owner-only authenticated final assertion absent'),
 'migrate_mode_applies_schema_and_exits_without_listening':('lifecycle.log','Fresh SQLite DDL only. Requires PostgreSQL upgrade and ledger'),
 'server_mode_listens_and_reports_ready_after_migrations':('lifecycle.log','Startup works but readiness remains 503'),
 'sqlite_local_runner_is_idempotent_and_exposes_repositories':('lifecycle.log','Fresh DDL idempotence only. Missing full repository set'),
 'refuses_bad_behaviors_and_script_templates':('extended.log','Behavior shape subset only. Missing pinned widget process validation')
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
 'railway_configuration_is_rejected_before_connecting':'Diagnostic through config-plan, no production launch mode or secret environment lookup',
 'legacy_unconfirmed_cannot_acquire_an_epoch_retroactively':'Mutation refused but absence is represented as false or null instead of omitted fields in the file format',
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
for stem in ('reader','store'):
    file='blood/'+stem+'_contract.py'
    logs=[stem+'-'+profile+'.log' for profile in profiles]
    for lineno,line in enumerate((root/file).read_text().splitlines(),1):
        m=re.match(r'def (\w+)\(',line)
        if m and all(re.search(r'^PASS '+m[1]+r'(?: \d+ requests)?$',(out/log).read_text(),re.M) for log in logs):
            process[m[1]]=(sites(file,lineno,m[1]),logs)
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
        if (group=='selection' and not name.startswith('sync_export_')) or name in partial:
            r.update(result='partial',reason=partial.get(name,'Value-model replay only. No full SDK state or export round trip'))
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
    records.append(r)
assert len(records)==470
for t in read('other-tests.csv'):
    path=t['path']
    records.append(dict(id=path+' / '+t['case'],crate='outside default',original=sites(path,t['line'],t['case']),
        environment=t['outside_default_cargo_suite'],reference=t['reference'],reference_log='other-suites.log',native=None,evidence=[],
        result='blocked' if t['outside_default_cargo_suite'] in ['native-peer-acceptance','os-keychain'] or 'playwright' in path else 'unported',reason=t['blood']))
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
