from pathlib import Path
import json,re,tomllib
root=Path('../crates')
def save(name,rows):
 Path('evidence/'+name+'.json').write_text(json.dumps(rows,indent=2)+'\n')
sources={p:p.read_text() for p in root.rglob('*.rs')}
cases=[]
for line in Path('evidence/cases.tsv').read_text().splitlines():
 target,name=line.split('\t')
 needle='fn '+name.split('::')[-1]+'('
 matches=[f'{p}:{s.count(chr(10),0,s.index(needle))+1}' for p,s in sources.items() if p.parts[2]==target.split('/')[0] and needle in s]
 if len(matches)!=1:print(name,matches)
 cases.append(dict(target=target,name=name,reference=matches,status='unported',fixture=None,assertions=None,evidence=None))
assert len(cases)==470
save('parity',cases)
save('features',{p.parent.name:dict(features=tomllib.loads(p.read_text()).get('features',{}),modules=sorted(str(f.relative_to(p.parent)) for f in p.parent.rglob('*.rs'))) for p in root.glob('*/Cargo.toml')})
routes=[]
for p,s in sorted(sources.items()):
 if p.parts[2]!='cloud-api' or 'tests' in p.name or p.name=='security_headers.rs':continue
 s=s.split('#[cfg(test)]\nmod tests')[0]
 for m in re.finditer(r'\.(route|route_service|nest_service)\(\s*"([^"]+)",(.*?)(?=\n\s*\.(?:route|nest|merge|with_state|layer|route_layer)|;|\n\})',s,re.S):
  kind,path,body=m.groups()
  if kind=="nest_service":path+="/{*path}"
  methods=re.findall(r'\b(get|put|patch|delete|post|head|options|any)\(',body) if kind=='route' else ['get']
  if not methods: print(path,body[:80])
  for method in methods:
   routes.append(dict(method=method.upper(),path=path,source=f'{p}:{s.count(chr(10),0,m.start())+1}',status='unported'))
 print(p,len(re.findall(r'\.route\(',s)),len(re.findall(r'\.route\(\s*"',s))) if '.route(' in s else None
routes.append(dict(method='ANY',path='/api/auth/{*path}',source='better-auth-rs a2bfb5d axum_integration::auth_routes',status='unported'))
print(len(routes))
save('routes',routes)
