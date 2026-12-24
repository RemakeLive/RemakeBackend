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
with (results/'tests.csv').open('w') as f:
    w = csv.writer(f, lineterminator='\n')
    w.writerow(['crate','target','test','rust','blood_case','scope'])
    for (crate,target,name),status in sorted(rust.items()):
        case = cases.get(name.split('::')[-1], '')
        w.writerow([crate,target,name,status,case,
                    'Behavior adapted to offline fixtures' if case else 'Rust only'])

# File-level map for the entire pinned source tree, including inline modules.
import subprocess
paths = subprocess.check_output(
    ['git','ls-tree','-r','--name-only','cfa05cee6e5b82bd93f90935e144b9b9f36123bb'],
    cwd=root, text=True).splitlines()
ports = {
    'cloud-api/src/assets': 'portable.asset_label only. No media, ownership, storage or HTTP.',
    'cloud-api/src/overlays': 'presentation.overlay_kind and portable.overlay_title. No scripts, validation of templates or writes.',
    'cloud-api/src/cloud_v2': 'releases.versions and stable. No authenticated or HTTP operations.',
    'cloud-api/src/catalog_pages': 'queries.summaries and releases ASCII order. No wire cursors, signed paths or advisory byte accounting.',
    'cloud-api/src/catalog_v3': 'catalog and queries. Synthetic projection, list, get and resolve only.',
    'cloud-persistence/src/catalog': 'catalog.Plugin and Release model subset. No repository or transaction.',
    'cloud-persistence/src/catalog_pages': 'queries.Summary and ReleaseList subset. No SQL pages.',
    'cloud-persistence/src/catalog_v3': 'catalog.Document and Plugin model subset. No repository.',
    'cloud-persistence/src/sqlite_catalog': 'releases target filtering and ordering over fixtures. No SQLite adapter.',
    'cloud-persistence/src/sqlite_catalog_pages': 'queries summary filtering over fixtures. No SQLite adapter.',
    'cloud-persistence/src/sqlite_catalog_v3': 'catalog.matches and ranked filtering over fixtures. No SQL joins.',
    'cloud-verifier/src/presentation': 'presentation.sanitize display metadata only. No package verification.',
    'cloud-contracts/src/portable': 'portable.variable and decimal equivalence only. No general document validation or sync.',
    'cloud-client/src/lib': 'selections value, record, entry and pending models only. No session or transport.',
    'cloud-client/src/selection_state': 'selections.apply_change, record validation and offline transitions. No live state.',
    'cloud-client/src/exports': 'selections.valid_snapshot only. No account export.',
}

def classification(path):
    if not path.endswith('.rs'):
        group = path.split('/')[0]
        return 'unchanged', {
            'migrations':'SQL schema and migration history require the original transactional backend.',
            'web':'Web UI, tooling and tests require the original API.',
            'deploy':'Deployment, supervision and related tests are outside the offline binary.',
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
