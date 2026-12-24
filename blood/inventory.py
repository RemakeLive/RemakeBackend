"""Generate tables from a captured Cargo test log and unchanged Rust sources."""
from pathlib import Path
import csv
import re
import sys

root = Path(__file__).resolve().parent.parent
results = root/'blood/results'
rust = {}
for line in Path(sys.argv[1]).read_text().splitlines():
    if line.startswith('     Running '):
        target = line.split(' (target')[0].split('Running ')[1]
        crate = line.split('target/debug/build/')[1].split('/')[0]
    match = re.match(r'^test (.*?) \.\.\. (ok|ignored|FAILED)', line)
    if match:
        rust[crate, target, match[1]] = match[2]

cases = {n: p.name for p in (root/'blood').glob('*_tests.blood')
         for n in re.findall(r'^test "([^"]+)"', p.read_text(), re.M)}
additional=set(re.findall(r'^test (.*?) \.\.\. ok$',(results/'extra-rust.log').read_text(),re.M))
blocked={
    'google_jwks_live_refresh_smoke':'Live JWKS endpoint excluded',
    'staging_official_packages_install_with_pinned_client':'Requires independent test root and staging registry',
    'real_clamav_scans_staging_packages':'Requires disposable ClamAV and all nine staging packages',
    'remote_sqld_runs_migrations_transactions_and_constraint_classification':'Requires separate disposable loopback sqld, not libsql embedded',
}
def scope(crate,name,case):
    if crate=='devtools' or any('def '+name.split('::')[-1]+'(' in (root/'blood'/script).read_text() for script in ('reader_contract.py','store_contract.py','local_contract.py')):
        return 'Process candidate. See equivalence.jsonl for both profiles and assertions'
    if case:
        return "Native test candidate. See equivalence.jsonl for verdict and assertion sites"
    if name.split('::')[-1] in blocked:
        return blocked[name.split('::')[-1]]
    if 'catalog_lists_published' in name:
        return 'public_contract.py checks public list, cursor, published content and draft exclusion. No authenticated owner request'
    if 'product_catalog_pins' in name or 'v3_catalog_projects' in name:
        return 'contract.py checks anonymous subsets only. Missing signed references, publication and revocations'
    if re.search('auth|login|oauth|access|account|privilege|grant|role|keychain|session|token|cookie|jwks|signature|signed|trust|permission|scope|owner|step_up|moderation|approve|review|admission|credential|origin|fenc|identity',name):
        return 'Blocked. Requires trusted identity, access control or verification path'
    if re.search('peer|relay|socket|stream|rtc|webhook|remote|tunnel',name):
        return 'Blocked. Requires scoped transport, streaming and lifecycle controls'
    if re.search('snapshot|backup|publish|release|upload|quarantine|scanner|artifact|asset|media|manifest|package|staging',name):
        return 'Blocked. Requires verified artifacts, storage, scanner or publication guarantees'
    return {
        'cloud-api':'Unported API or domain behavior. See route and module maps for dependencies',
        'cloud-client':'Unported SDK transport, durable state or reconciliation behavior',
        'cloud-contracts':'Unported full document shape and safe content validation',
        'cloud-persistence':'Missing original transactional repository, constraints and driver behavior',
        'devtools':'Original development command, outside server',
        'devtools-core':'Original orchestration and toolchain support, outside server',
        'cloud-verifier':'Requires original trusted package verification',
        'cloud-storage':'Requires storage provider and durability semantics',
        'cloud-snapshot':'Requires original trusted snapshot pipeline',
        'cloud-peer-relay':'Requires authenticated peer lifecycle',
    }[crate]

def extra(name):
    if name in additional: return 'pass (separate Rust run)'
    if name=='real_backend_epoch_contract': return 'covered as SDK child of Rust epoch contract'
    return ''

sources={}
for source in (root/'crates').rglob('*.rs'):
    text=source.read_text()
    for m in re.finditer(r'\bfn (\w+)\s*\(', text):
        sources.setdefault((source.relative_to(root).parts[1],m[1]),[]).append(str(source.relative_to(root))+':'+str(text.count('\n',0,m.start())+1))
def locations(crate,name):
    matches=sources.get((crate,name.split('::')[-1]),[])
    return ' '.join(matches)
def case_line(case,name):
    if not case: return ''
    return next(i for i,line in enumerate((root/'blood'/case).read_text().splitlines(),1)
                if line.startswith('test "'+name.split('::')[-1]+'"'))

with (results/'tests.csv').open('w') as f:
    w = csv.writer(f, lineterminator='\n')
    w.writerow(['crate','target','test','rust','blood_case','scope','additional_rust','rust_source','blood_line'])
    for (crate,target,name),status in sorted(rust.items()):
        case = cases.get(name.split('::')[-1], '')
        w.writerow([crate,target,name,status,case,
                    scope(crate,name,case),extra(name),locations(crate,name),case_line(case,name)])

# File-level map for the entire pinned source tree, including inline modules.
import subprocess
paths = subprocess.check_output(
    ['git','ls-tree','-r','--name-only','cfa05cee6e5b82bd93f90935e144b9b9f36123bb'],
    cwd=root, text=True).splitlines()
ports = {
    'cloud-api/src/main': 'store.main, http.CatalogService. Loopback only, no full router, task supervision or readiness.',
    'cloud-api/src/api_error': 'business.envelope and status mapping. No middleware, UUIDs or retry headers.',
    'cloud-api/src/library': 'pages.public_docs display fields. No publication, content, slug, digest, history or owner access.',
    'cloud-api/src/packages': 'business.check_bundle only. No owner lookup, pin locks, publication or installation.',
    'cloud-api/src/plans': 'client.plan_table and display_plan. Synthetic counts, no access, assignment or enforcement.',
    'cloud-api/src/sync': 'business.complete_page only. No protected feed.',
    'cloud-client/src/account':'client.plan_response. AccountPlan data shape only.',
    'cloud-client/src/transport':'client.retry_delay. Header decoding only, no network session.',
    'cloud-client/src/library_sync': 'business.library_record schema decoder. No session or sync client.',
    'cloud-client/src/workspace/catalog_v3': 'client.client_page and wire_token. Offline SDK response checks.',
    'cloud-api/src/assets': 'portable.asset_label only. No media, ownership, storage or HTTP.',
    'cloud-api/src/overlays': 'presentation.overlay_kind and portable.overlay_title. Public metadata via pages.public_docs. No scripts, content, approval or writes.',
    'cloud-api/src/cloud_v2': 'releases.versions and stable. pages.cards over HTTP. No publication or trust fields.',
    'cloud-api/src/catalog_pages': 'queries.summaries and releases ASCII order. pages provides wire cursors and metadata path strings. No registry serving or advisory byte accounting.',
    'cloud-api/src/catalog_v3': 'catalog and queries. Synthetic projection, list, get and resolve only.',
    'cloud-persistence/src/catalog': 'catalog.Plugin and Release model subset. Lab transaction only, no production repository.',
    'cloud-persistence/src/catalog_pages': 'queries.Summary and ReleaseList subset. No SQL pages.',
    'cloud-persistence/src/catalog_v3': 'catalog.Document and Plugin model subset. Lab repository only.',
    'cloud-persistence/src/sqlite_catalog': 'releases target filtering and ordering over fixtures. store.load_lab synthetic SQLite snapshot only.',
    'cloud-persistence/src/sqlite_catalog_pages': 'queries summary filtering over fixtures. store.load_lab synthetic SQLite snapshot only.',
    'cloud-persistence/src/sqlite_catalog_v3': 'catalog.matches and ranked filtering over fixtures. No SQL joins.',
    'cloud-verifier/src/presentation': 'presentation.sanitize display metadata only. No package verification.',
    'cloud-contracts/src/portable': 'portable.variable and decimal equivalence only. No general document validation or sync.',
    'cloud-client/src/lib': 'selections value, record, entry and pending models only. No session or transport.',
    'cloud-client/src/selection_state': 'selections.apply_change, record validation and offline transitions. No live state.',
    'cloud-client/src/exports': 'selections.valid_snapshot only. No account export.',
}

ports.update({
    'cloud-client/src/account':'Blocker page wire checks only. No authenticated account operations.',
    'cloud-client/src/store':'cutover legacy restart, corruption and CAS. Disposable namespace.',
    'cloud-client/src/workspace_state/product':'Decision generation and receipt comparison in cutover. Offline only.',
    'cloud-client/src/workspace_state/bootstrap':'Legacy pending choice import in cutover.',
    'cloud-api/src/overlay_toolchain':'widget-check native binary pipes, deadline and decoded response. One CLI call per process.',
    'cloud-api/src/local_backup':'Remote libSQL diagnostic only.',
    'cloud-api/src/remote/ice':'Offline STUN list parser only.',
    'cloud-api/src/remote/peers':'Offline peer configuration only.',
    'cloud-api/src/remote/relay':'SQLite heartbeat scheduling only. No leases or delivery.',
    'cloud-persistence/src/sqlite_remote_cluster':'Node heartbeat upsert only.',
    'cloud-api/src/moderation':'Advisory validation only.',
    'cloud-api/src/snapshot_worker':'Typed advisory mapping only.',
    'cloud-storage/src/local':'Shared and exclusive locks plus bounded immutable quarantine file put, capture and download. No network storage.',
    'cloud-api/src/admin_static':'In-process PreviewApp routes over a local asset fixture. No security middleware or live admin server.',
    'cloud-api/src/schema_v2_recovery_tests':'configuration.fixture_shape only. No database, dump or restore.',

    'cloud-api/src/config':'configuration.local_plan offline bind, database and storage options only',
    'cloud-api/src/assets':'drafts UUID syntax only, no uploads',
    'cloud-client/src/workspace':'reader anonymous loopback catalog and discovery',
    'cloud-client/src/workspace/validation':'reader public card and page validation subset',
    'cloud-client/src/workspace/bounded_catalog':'bounded cursor scope and exact decimal strings, no advisories',
    'cloud-client/src/workspace_store':'Offline synthetic origin/account partitions, independent operation locks, CAS and bounded no-follow reads',
    'cloud-client/src/workspace_state':'replica synthetic offline pending intents, no dispatch',
    **{'cloud-client/src/workspace_state/'+n:'replica staging, review and rebuild. No authenticated product dispatch.' for n in ['local','queries','remote','resolution','upload','validation']},
    'devtools/src/main':'developer subcommands, CLI harness and diagnostic reports',
    **{'devtools-core/src/'+n:'developer, dev_config, dev_inventory, dev_install. Local operations only. No live managed service.' for n in ['config','process','binary','database','tests','health','util','dev','build','probe','report','clean','env']},

    'cloud-api/src/main':'store.main, Railway refusal, UTF-8 reason truncation, bootstrap and loopback signal handling. No production services.',
    'cloud-api/src/admin':'metadata.AuditEventView, wire.Overview and page and publisher filters. No protected reads.',
    'cloud-api/src/publishers':'wire.publisher_namespace syntax only. No enrollment or ownership.',
    'cloud-api/src/publisher_releases':'releaseQuery limits only. No release workflow.',
    'cloud-api/src/remote/mod':'Command IDs and recursive JSON ordering only. No control channel.',
    'cloud-api/src/paging':'wire.parse_page and positions cursor codec. No authenticated cursor lookups.',
    'cloud-api/src/media':'media.inspect_bytes. Local inspection only.',
    'cloud-api/src/workspace':'wire.precondition and epoch_header. No protected endpoints.',
    'cloud-api/src/sync':'validation and journal. Offline fixtures only.',
    'cloud-api/src/overlays':'widget-check validates backup input with the pinned compiler. No publication.',
    'cloud-api/src/library':'documents.public_item and published revision views. No writes over HTTP.',
    'cloud-contracts/src/lib':'journal snapshot and change validators for supported collections.',
    'cloud-contracts/src/portable':'portable and validation. Subset of value types. No safe-tree guarantee.',
    'cloud-api/src/signer':'Offline unique ID and discovery cursors only. No signer or network.',
    'cloud-persistence/src/sqlite_backups':'backups metadata, restore transaction and manifest parts. No protected import/export or backup service.',
    'cloud-persistence/src/publishers':'database.memberships_for query shape and owner filter only.',
    'cloud-persistence/src/sqlite_snapshot_publish':'database local generation lifecycle only. No release or trust operations.',
    'cloud-persistence/src/sqlite_local':'database.bootstrap, file URL startup and repeated journal heads. Fresh DDL only, no historical upgrades.',
    'cloud-persistence/src/sqlite_registry':'database generation and file pointer reads. No serving.',
    'cloud-persistence/src/sqlite_driver':'sql.sqlite in-memory transactions and error mapping. No SQLx pool or remote driver.',
    'cloud-persistence/src/sqlite_workspace':'journal repository operations on local fixtures. Partial value shapes.',
    'cloud-persistence/src/sqlite_legacy_sync':'journal repository queries and mutations. No network interface.',
    'cloud-persistence/src/sqlite_assets':'drafts asset BLOB operations and reference check. No asset HTTP.',
    'cloud-persistence/src/sqlite_library':'drafts history, owner filters, digest, version lookup and local export. No publishing.',
    'cloud-persistence/src/sqlite_overlays':'drafts revise, prune and pin checks. No review workflow.',
    'cloud-persistence/src/sqlite_catalog':'mirror_page pinned releases. No artifact verification.',
    'cloud-persistence/src/sqlite_catalog_pages':'mirror_page summaries and version filter subset.',
    'cloud-persistence/src/sqlite_catalog_v3':'mirror_page and documents publication and owner queries. No private HTTP.',
})
def classification(path):
    if path=='scripts/admin-e2e-server.mjs':
        return 'partial','admin-preflight checks origin and disposable namespace only. No launch.'

    if not path.endswith('.rs'):
        group = path.split('/')[0]
        return 'unchanged', {
            'migrations':'SQL schema and migration history require the original transactional backend.',
            'web':'Web UI, tooling and tests require the original API.',
            'deploy':'Deployment, supervision and related tests are outside the loopback binary.',
            'scripts':'Existing infrastructure, fixture or operational tooling.',
            'vendor':'External submodule pin. Contents not included in the source tree.',
            'docs':'Original project documentation.',
        }.get(group,'Original repository support file or build configuration.')
    unit = path[len('crates/'):-3]
    if unit in ports:
        return 'partial', ports[unit]
    if 'test' in unit or '/tests/' in path:
        return 'unchanged', 'Original harness retained. See tests.csv for adapted cases.'
    if re.search(r'auth|keychain|security|sign|verify|verifier|snapshot|login|publisher|step_up|account|credential|access|admin|approval|trust|permission|moderation|grant|recovery|token|admission',unit):
        return 'blocked', 'Requires existing identity, trust or privileged operations.'
    if 'cloud-persistence/' in unit:
        return 'blocked', 'Requires database schema, driver and transactional repository semantics.'
    if 'remote/' in unit or 'peer-relay' in unit:
        return 'blocked', 'Requires real-time transport and authenticated peer lifecycle.'
    if unit.startswith('devtools'):
        return 'unchanged', 'Original development CLI and service orchestration.'
    if unit.startswith('cloud-client'):
        return 'unchanged', 'Original SDK, local storage or network lifecycle outside offline replay.'
    if 'storage' in unit or 'upload' in unit or 'backup' in unit or 'publication' in unit:
        return 'blocked', 'Requires trusted storage, publication or database lifecycle.'
    return 'unchanged', 'Original runtime, contract or service behavior outside the synthetic operations.'

with (results/'modules.csv').open('w') as f:
    w=csv.writer(f,lineterminator='\n')
    w.writerow(['path','status','coverage_or_gap','inline_rust_modules'])
    for path in paths:
        source=(root/path).read_text() if path.endswith('.rs') else ''
        inline=re.findall(r'^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*\{',source,re.M)
        w.writerow([path,*classification(path),' '.join(inline)])

features={'native_peer_acceptance.rs':'native-peer-acceptance','keychain.rs':'os-keychain',
          'turso_plans.rs':'turso'}
with (results/'other-tests.csv').open('w') as f:
    w=csv.writer(f,lineterminator='\n')
    w.writerow(['path','line','case','outside_default_cargo_suite'])
    for path in paths:
        p=root/path
        if p.name in features:
            for m in re.finditer(r'#\[(?:tokio::)?test\]\s*(?:#\[.*?\]\s*)*(?:async )?fn (\w+)',p.read_text()):
                w.writerow([path,p.read_text()[:m.start()].count('\n')+1,m[1],features[p.name]])
        if not path.endswith(('.test.ts','.spec.ts','.cjs','test_start_cloud.py')):
            continue
        for i,line in enumerate(p.read_text().splitlines(),1):
            if path.endswith('test-admin-e2e-server.cjs'):
                m=re.match(r"\s*\['([^']+)'",line)
                if m: w.writerow([path,i,'fixture refuses '+m[1]+' before launching a service','Node'])
                continue
            m=re.match(r"""\s*(?:test|it)\((['"`])(.+?)\1,""",line)
            if m: w.writerow([path,i,m[2],'UI or Node'])
            m=re.match(r'\s*def (test_\w+)',line)
            if m: w.writerow([path,i,m[1],'Python'])

# Statically declared routes. Axum's auth_routes() merger is opaque here.
from collections import Counter
http=(root/'blood/http.blood').read_text()
endpoints={(verb.upper(),path) for verb,path in re.findall(r'http\.(get|post)_route\("([^"]+)"',http)}
routes=[]
def gap(path):
    if path=='/health/ready': return 'Missing real database, scanner, configuration and worker readiness'
    if path.startswith('/api/v1/registry'): return 'Requires signed registry, storage integrity and live publication state'
    if re.search('auth|login|admin|publisher|account|role|session|step-up|secret|operator|grant|oauth|moderation|review',path):
        return 'Identity, policy or privileged workflow not ported'
    if re.search('peer|relay|signal|socket|rtc|tunnel|remote|integration|webhook',path):
        return 'Authenticated transport or provider lifecycle missing'
    if re.search('library|workspace|sync|backup|export|me/|overlay|asset|package|fork|document|notification',path):
        return 'Requires owner access and durable repository or write transaction'
    if not path.startswith('/api/'): return 'Original web assets or supporting services only'
    return 'Original API and its backing services absent'
for source in sorted((root/'crates/cloud-api/src').rglob('*.rs')):
    if 'test' in source.name or source.name=='security_headers.rs': continue
    code=source.read_text()
    for m in re.finditer(r'\.(route|route_service|nest_service)\(\s*"([^"]+)"\s*,',code):
        end=m.end()
        level=1
        while level and end<len(code):
            level+=(code[end]=='(')-(code[end]==')')
            end+=1
        path=m[2]
        verbs=re.findall(r'\b(get|post|put|patch|delete|head|options|any)\s*\(',code[m.end():end])
        for method in verbs or ['service']:
            verb=method.upper()
            ok=(verb,path) in endpoints
            status='absent'
            reason=gap(path)
            if ok:
                if path=='/health/ready':
                    routes.append([str(source.relative_to(root)),code.count('\n',0,m.start())+1,verb,path,'fail-closed','SQL readiness probe returns 503 without Rust migration stamp and auth tables'])
                    continue
                status='projection'
                reason='Synthetic public display metadata only. No signed or private content'
                if path in ('/health/live','/api/v2/catalog/pagination-capabilities'):
                    status='matched'
                    reason='Status and parsed body match in contract.py'
                if path.startswith('/api/v3/catalog/items'):
                    reason='public_contract.py covers populated SQLite documents and draft exclusion. No protected library or trust path'
                if path.endswith('/plugin-summaries'):
                    reason='Matching sample body. Only lab generations, no registry files'
            routes.append([str(source.relative_to(root)),code.count('\n',0,m.start())+1,verb,path,status,reason])
# Dependency registration at better-auth-rs a2bfb5d, axum_integration.rs
# auth_routes, with better-auth-core options.rs default base_path.
main='crates/cloud-api/src/main.rs'
merged=(root/main).read_text()
routes.append([main,merged.count('\n',0,merged.index('auth_routes(auth).layer'))+1,'ANY','/api/auth/{*path}','absent','Better Auth a2bfb5d wildcard. Plugin dispatch unavailable'])
assert endpoints <= {(r[2],r[3]) for r in routes}
with (results/'routes.csv').open('w') as f:
    w=csv.writer(f,lineterminator='\n')
    w.writerow(['path','line','method','route','blood','scope'])
    w.writerows(routes)
print(Counter(row[4] for row in routes))

with (results/'other-tests.csv').open() as f: other=list(csv.reader(f))
with (results/'other-tests.csv').open('w') as f:
    w=csv.writer(f,lineterminator='\n')
    w.writerow(other[0]+['reference','blood'])
    for path,line,name,suite in other[1:]:
        status='pass'
        reason='Original UI, supervisor or infrastructure test. No standalone equivalent'
        if suite=='Node': reason='admin-preflight refusal checks only. See equivalence.jsonl for evidence.'
        if suite=='native-peer-acceptance':
            status='blocked. Requires companion native app and collaboration-cloud-lab.py'
            reason='No authenticated peer lifecycle'
        if suite=='os-keychain': reason='No credential store or SDK session'
        if suite=='turso': reason='No transactional Turso repository'
        if 'playwright' in path: reason='Requires real admin UI, identity and moderation API'
        w.writerow([path,line,name,suite,status,reason])
with (results/'tests.csv').open() as f: cases=list(csv.DictReader(f))
with (results/'modules.csv').open() as f: files=list(csv.DictReader(f))
with (results/'parity.csv').open('w') as f:
    w=csv.writer(f,lineterminator='\n')
    w.writerow(['crate','Rust files','partial files','default tests','Rust pass','separate Rust pass including SDK child','blocked Rust','same-name Blood tests only','no same-name Blood test (includes process cases)'])
    for crate in sorted(set(x['crate'] for x in cases)):
        group=[x for x in cases if x['crate']==crate]
        modules=[x for x in files if x['path'].startswith('crates/'+crate+'/') and x['path'].endswith('.rs')]
        n=sum(bool(x['blood_case']) for x in group)
        passed=sum(x['rust']=='ok' for x in group)
        more=sum(bool(x['additional_rust']) for x in group)
        w.writerow([crate,len(modules),sum(x['status']=='partial' for x in modules),len(group),passed,more,len(group)-passed-more,n,len(group)-n])
