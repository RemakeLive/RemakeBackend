"""Check each previously open test against the frozen source and record its first missing boundary."""
import csv, json, re, subprocess
from pathlib import Path
from collections import Counter

base = '6c8f72e8df114278140f40a5644732bcf18ae698'
old = list(map(json.loads, subprocess.check_output(['git','show',base+':blood/results/equivalence.jsonl']).splitlines()))
current = {r['id']:r for r in map(json.loads,Path('results/equivalence.jsonl').read_text().splitlines())}
assert len(old)==len(current)==556 and {r['id'] for r in old}==current.keys()
# Zero-based record numbers are meaningful only in the immutable base commit above.
# Resolve to full IDs before matching today's manifest. No crate/name heuristics.
review = {}
def mark(indices, reason, category='missing verified integration'):
    for word in indices.split():
        first,last = int(word.split('-')[0]),int(word.split('-')[-1])
        for i in range(first,last+1):
            assert i not in review, i
            review[i]=(category,reason)

mark('4 86-88 104 113-116 153-155 159 184 250 406','', 'verified')
mark('0 2 27 43 53 172','PostgreSQL migration history, upgrade fixture and readiness. The literal-IP verify-full probe fails before dialing. Other configurations and migration semantics remain unverified.')
mark('14-22 25 29-33 46 48-49 55-56','Better Auth application context, trusted identity, provider or proxy middleware and isolated account state.')
mark('23','Requires the live JWKS endpoint. No external provider requests in this experiment.')
mark('24 26 28 34-41 44-45 47 52 54 130-133','Publisher and upload state, owner or operator enforcement, review and verification inside the original database transaction.')
mark('50-51 64-85 128-129 228-232 234 236 240-241 258','Authenticated API and disposable PostgreSQL transaction fixture. Pure body, SQLite or anonymous response assertions cannot cover the session and owner-scoped effects.')
mark('95','Combined secret, proxy trust, scanner, storage and application origin configuration. Policy interval parsing alone is insufficient.')
mark('96-99 106-108 227','Requires session, login challenge or sealed provider state with the original protected key lifecycle.')
mark('101-103 105','Requires reviewed repair, trusted backup contents, restored database or credential-safe database tool execution.')
mark('136-148 150','Requires the signed registry, real publication pipeline and trusted root or revocation state.')
mark('149','Staging installation requires an independently provisioned root and remote package service.')
mark('151-152 156-158 161-164 233 235 237-239 242-249 251-255','Protected policy, device/peer identity, ordered socket delivery, signed requests or relay lease fencing must be preserved.')
mark('165-169','Needs the real scanner integration, reply handling and deadlines. No scanner verdicts are synthesized.')
mark('173-175','Requires the original HTTP security boundary, origin policy or API key processing.')
mark('178-183 185','Trusted input tree, signer files and deployment fingerprint policy are outside the private fixture validator.')
mark('186-191','SQLite service harness with Better Auth, protected repository adapters, authenticated HTTP, sockets or publication workers.')
mark('192-207 219-226','Original authenticated OAuth, token verification, elevation or revocation flow including persistent identity and audit state.')
mark('269 312 343-345 347 349','Full portable data and sensitive-content policy with account or collection isolation. Positive shape checks do not implement the refusal policy.')
mark('275-277 279 285 291 294-302 304-309 311 336','Original client session transport, authenticated fixture requests and network response or proof handling are unavailable.')
mark('338-339','Multi-origin and account partitioning and identity-specific operation locks. Current local store intentionally has one fixed partition.', 'missing implementation')
mark("352","Requires proxy opt-in and a complete certificate and private key configuration policy for the peer relay.")
mark('354-355 357 364 367 372-373 376-378 382-387 389-392 394-396','')  # individual boundaries in parity.repository_gaps
mark('400-405 417-420','Requires verified artifact provenance, signing and independent package or seed inspection.')
mark('407-412','Requires the original object integrity, quarantine and scoped storage capability layer. The directory lock alone is insufficient.')
mark('434','Missing real managed database and PID lifecycle and full PATH isolation. The foreground timeout trial covers a subset.', 'missing implementation')

expected = {i for i,r in enumerate(old[:470]) if r['result'] in {'partial','blocked'}}
assert set(review)==expected and len(review)==272, (expected-set(review),set(review)-expected)
# Identify ordinary missing code separately where no verified external integration
# is needed for the direct assertion. Do not claim that security checks can be skipped.
for i,reason in {
    157:'Missing bounded local stream queue, overflow closure and cleanup. Requires the correct ownership and fencing model before reuse.',
    158:'Missing replacement-host queue and generation handling. Requires the original isolation semantics.',
    364:'No remote libSQL connection-options object or redacted debug representation. URL parsing does not cover this.',
    367:'Missing local event persistence, deduplication, retention and redacted representation.',
    383:'Missing local package document CRUD and private versus published overlay revision visibility.',
    407:'Missing concurrent object writes and immutable commit with digest verification.',
    408:'Missing immutable object reader and bounded writer with independent byte verification.',
}.items():
    review[i]=('missing implementation',reason)

rows=[]
for i in sorted(review):
    previous=old[i]
    r=current[previous['id']]
    o=r['original']
    assert o==previous['original']
    src=Path('..',o['path']).read_text().splitlines()
    lines=src[o['first']-1:o['last']]
    name=r['id'].split(' / ')[-1].split('::')[-1]
    assert name in lines[0], (i,name,lines[0])
    assert all(o['first']<=n<=o['last'] for n in o['assertions']+o['fixture_sites'])
    category,detail=review[i]
    assert (category=='verified')==(r['result']=='equivalent-pass'), i
    reason = r.get('mapping','') if category=='verified' else (detail or r['reason'])
    calls=sorted(set(re.findall(r'\b([a-zA-Z_]\w*)\s*\(', '\n'.join(lines[1:]))))
    rows.append(dict(id=r['id'],before=previous['result'],after=r['result'],category=category,
        source=f"{o['path']}:{o['first']}-{o['last']}",assertions=' '.join(map(str,o['assertions'])),
        fixture_sites=' '.join(map(str,o['fixture_sites'])),calls=' '.join(calls),boundary_or_mapping=reason,
        evidence=' '.join(r['evidence']),reference=r['reference'],environment=r['environment']))
with open('results/review.csv','w') as f:
    writer=csv.DictWriter(f,fieldnames=rows[0].keys(),lineterminator='\n')
    writer.writeheader()
    writer.writerows(rows)
print(Counter(r['category'] for r in rows))
