"""Synthetic process contracts for the isolated workspace and object CLIs."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from uuid import uuid4

exe = Path(sys.argv[1]).resolve()
def digest(data):
    return sha256(data).hexdigest()

def object_call(root, op, key, size, version=None, payload=b''):
    args=[exe,'object',op,key,str(size)]
    if version is not None:
        args.append(version)
    p=subprocess.run(args,cwd=root,input=payload,capture_output=True,timeout=15)
    if p.returncode == 2:
        assert not p.stdout
        return None
    assert p.returncode == 0, p.stderr
    return p.stdout if op=='download' else json.loads(p.stdout)

def immutable_content_is_bounded_verified_and_never_overwritten(root):
    key=f'quarantine/{uuid4()}/{uuid4()}'
    data=b'test artifact'
    h=digest(data)
    assert object_call(root,'put',key,3,h,data) is None
    assert object_call(root,'put',key,len(data),'0'*64,data) is None
    version=object_call(root,'put',key,len(data),h,data)
    assert version == dict(versionId=h,size=len(data))
    assert object_call(root,'put',key,len(data),h,data)==version
    other=b'other content'
    assert object_call(root,'put',key,len(other),digest(other),other) is None
    assert object_call(root,'download',key,len(data),h)==data
    assert object_call(root,'capture',key,len(data))==version
    assert object_call(root,'capture',key,1) is None
    path=root/'remake-object-lab'/('object-'+digest(key.encode()))
    path.write_bytes(b'bad artifact!')
    assert object_call(root,'download',key,len(data),h) is None
    # Invalid paths are rejected before any file operation.
    assert object_call(root,'capture','quarantine/../../invalid-fixture',1) is None

def concurrent_different_uploads_cannot_replace_each_other(root):
    key=f'quarantine/{uuid4()}/{uuid4()}'
    values=(b'first',b'other')
    with ThreadPoolExecutor(max_workers=2) as pool:
        a,b=pool.map(lambda data:object_call(root,'put',key,5,digest(data),data),values)
    assert (a is None)!=(b is None), (a,b)
    winner=values[0 if a else 1]
    assert (a or b)['versionId']==digest(winner)
    assert object_call(root,'download',key,5,(a or b)['versionId'])==winner

cloud='https://cloud.example'
def partition(root,who):
    raw=json.dumps(['workspace-v2',*who],separators=(',',':')).encode()
    return root/'remake-replica-lab'/'workspace-v2'/digest(raw)

def workspace(root,who,op='load',**args):
    return json.loads(subprocess.check_output([exe,'workspace',op,*who],input=json.dumps(args),
                                              cwd=root,text=True,timeout=5))

def stage(root,who,enabled):
    state=workspace(root,who)['state']
    step=dict(op='stage',collection='plugin-selections',key='test.plugin')
    if enabled:
        step['value']=dict(schemaVersion=1,pluginId='test.plugin',version='1.0.0',enabled=True)
    edit=workspace(root,who,'edit',state=state,steps=[step])
    assert edit['outcomes']==[''] and edit['state']['entries'][0]['pending']
    return edit['state']

def origin_account_partitions_preserve_all_pending_and_reject_foreign_state(root):
    a,b,other=(cloud,'account-a'),(cloud,'account-b'),('https://other.example','account-a')
    sa=stage(root,a,True)
    assert workspace(root,a,'save',expected=0,state=sa)['generation']==1
    sb=stage(root,b,False)
    assert workspace(root,b,'save',expected=0,state=sb)['generation']==1
    assert workspace(root,other)['generation']==0
    dirs={partition(root,w) for w in [a,b,other]}
    assert len(dirs)==3 and all(p.is_dir() for p in dirs)
    assert workspace(root,a)['state']==sa and workspace(root,b)['state']==sb
    assert workspace(root,a,'save',expected=1,state=sb)==dict(error='wrongIdentity')
    assert workspace(root,a)['generation']==1
    file='workspace-state.json'
    shutil.copy(partition(root,a)/file,partition(root,other)/file)
    assert workspace(root,other)==dict(error='wrongIdentity')

def operation_lock_serializes_network_work_but_not_state_staging_and_is_identity_scoped(root):
    a,b=(cloud,'account'),(cloud,'other')
    def acquire(identity):
        child=subprocess.Popen([exe,'workspace','hold',*identity],cwd=root,stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE,text=True)
        assert child.stdout.readline()=='locked\n'
        return child
    with acquire(a) as first:
        assert workspace(root,a,'operation')==dict(error='busy')
        with acquire(b) as independent:
            state=stage(root,a,False)
            assert workspace(root,a,'save',expected=0,state=state)['generation']==1
            assert workspace(root,a)['state']==state
            assert json.loads(first.communicate('x',timeout=5)[0])==dict(released=True)
            assert workspace(root,a,'operation')==dict(locked=True)
            assert workspace(root,b,'operation')==dict(error='busy')
            assert json.loads(independent.communicate('x',timeout=5)[0])==dict(released=True)

for test in [immutable_content_is_bounded_verified_and_never_overwritten,
             concurrent_different_uploads_cannot_replace_each_other,
             origin_account_partitions_preserve_all_pending_and_reject_foreign_state,
             operation_lock_serializes_network_work_but_not_state_staging_and_is_identity_scoped]:
    with TemporaryDirectory() as d:
        test(Path(d))
        print("PASS",test.__name__)
