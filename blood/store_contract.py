"""Exercise the real native file-backed CLI in independent processes."""
import fcntl, json, subprocess, sys, threading, socket
from concurrent.futures import ThreadPoolExecutor
from tempfile import TemporaryDirectory
from pathlib import Path

exe = Path(sys.argv[1]).resolve()
def invoke(root, cmd, data=None, code=0):
    proc = subprocess.run([exe,*cmd.split()],input=json.dumps(data),capture_output=True,text=True,cwd=root,timeout=10)
    assert proc.returncode==code,(cmd,proc.returncode,proc.stderr)
    return json.loads(proc.stdout)

def run(root, op='load', **data):
    return invoke(root,'replica '+op,data)
def save(root,state,expected=0):
    return run(root,'save',state=state,expected=expected)
def lab(root):
    return root/'remake-replica-lab'
def path(root):
    return lab(root)/'workspace-state.json'
key=dict(collection='plugin-selections',key='test.plugin')
def put(enabled):
    return dict(**key,op='stage',value=dict(schemaVersion=1,pluginId=key['key'],version='1.0.0',enabled=enabled))
def page(rev,enabled):
    return dict(op='page',cursor=rev,rows=[dict(**key,revision=rev,deleted=False,value=put(enabled)['value'])])
def edit(root,state,*steps):
    result=run(root,'edit',state=state,steps=steps)
    assert result['outcomes']==['']*len(steps),result
    return result['state']
prepare=dict(**key,op='prepare')

def durable_unknown_and_frozen_base_survive_restart_and_v1_file_is_untouched(root):
    initial=run(root)['state']
    legacy=lab(root)/'sync-state.json'
    legacy.write_bytes(b'existing-v1-state-must-stay')
    source=edit(root,initial,page(1,False),put(True),prepare,page(2,True))
    assert save(root,source)['generation']==1
    state=run(root)['state']
    assert state==source
    pending=state['entries'][0]['pending']
    assert pending['status']=='unconfirmed' and pending['base']==1
    assert pending['baseRecord']==page(1,False)['rows'][0]
    assert run(root,'edit',state=state,steps=[prepare])['outcomes']==['conflict']
    assert legacy.read_bytes()==b'existing-v1-state-must-stay'

def concurrent_generation_cas_has_one_winner_and_retains_the_other_staged_copy(root):
    save(root,run(root)['state'])
    barrier=threading.Barrier(2,timeout=10)
    def writer(enabled):
        snapshot=run(root)
        state=edit(root,snapshot['state'],put(enabled))
        barrier.wait()
        return save(root,state,snapshot['generation']),state
    with ThreadPoolExecutor(2) as pool:
        results=list(pool.map(writer,[False,True]))
    assert sum(out.get('generation')==2 for out,_ in results)==1
    assert sum(out==dict(error='stale') for out,_ in results)==1
    assert all(len(s['entries'])==1 and s['entries'][0]['pending'] for _,s in results)
    assert run(root)['generation']==2

def product_workspace_upgrade_preserves_pending_and_rejects_downgrade(root):
    source=edit(root,run(root)['state'],put(True),prepare,put(False))
    save(root,source)
    assert json.loads(path(root).read_text())['formatVersion']==2
    guarded=edit(root,run(root)['state'],dict(op='guard'))
    assert save(root,guarded,1)['generation']==2
    assert json.loads(path(root).read_text())['formatVersion']==3
    assert run(root)['state']==guarded and guarded['entries']==source['entries']
    assert save(root,source,2)==dict(error='invalidState')
    assert run(root)['state']==guarded

def workspace_locks_contend_across_processes(root):
    save(root,run(root)['state'])
    assert run(root,'operation')=={'locked':True}
    with (lab(root)/'operation.lock').open() as a,(lab(root)/'state.lock').open() as b:
        for file in (a,b):fcntl.flock(file,fcntl.LOCK_EX)
        assert run(root,'operation')==dict(error='busy')
        assert run(root,'snapshot')==dict(error='busy')
    assert run(root,'operation')=={'locked':True}
    assert run(root,'snapshot')['generation']==1

def invalid_unknown_format_deep_or_oversized_files_fail_without_replacement(root):
    state=run(root)['state']
    file=path(root)
    for raw in ('{broken',json.dumps(dict(formatVersion=3,generation=1,state=state)),'['*65+'0'+']'*65):
        file.write_text(raw)
        file.chmod(0o600)
        assert run(root)==dict(error='invalidState')
        assert save(root,state).get('error') and file.read_text()==raw
    with file.open('wb') as f:f.truncate(48*1024**2+1)
    assert run(root)==dict(error='invalidState')

def state_namespace_and_files_refuse_nonprivate_paths_and_symlinks(root):
    lab(root).mkdir()
    lab(root).chmod(0o755)
    assert run(root)==dict(error='unsafeDirectory')
    lab(root).chmod(0o700)
    state=run(root)['state']
    external=root/'external'
    external.write_bytes(b'unrelated')
    path(root).symlink_to(external)
    assert run(root)==dict(error='unsafeDirectory')
    path(root).unlink()
    save(root,state)
    assert path(root).stat().st_mode & 0o777 == 0o600
    path(root).chmod(0o644)
    assert run(root)==dict(error='unsafeDirectory') and external.read_bytes()==b'unrelated'

def status_of_an_uninstalled_database_is_a_clean_report_not_an_error(root):
    (root/'Cargo.toml').touch()
    assert invoke(root,'dev db status')==dict(installed=False,running=False,healthy=None)

def only_a_listening_port_is_reported_busy(root):
    (root/'Cargo.toml').touch()
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        (root/'devtools.toml').write_text('[database]\nport='+str(sock.getsockname()[1]))
        assert not invoke(root,'dev db probe',code=1)['port_open']
        sock.listen(1)
        assert invoke(root,'dev db probe',code=1)['port_open']

def stage(name,key,value):
    return dict(op='stage',collection=name,key=key,value=value)

def template():
    return dict(templateVersion=1,id='gift-rule',title='Gift rule',actions=[dict(name='Notify',typeId='core.notify',config={})],event=dict(name='Gift',trigger='tiktok.gift'))

def desktop_event_filters_survive_portable_validation(root):
    doc=template()
    f=dict(path='event.user.nickname',operator='not-starts-with',value='bot',quantifier='all',**{'as':'viewer_name'})
    doc['event'].update(matchMode='or',filters=[f],anyOf=[[f]])
    edits=[stage('rule-templates',doc['id'],doc)]
    for bad in (dict(matchMode='xor'),dict(anyOf=[[]]),dict(anyOf=[['not-a-filter']]),dict(anyOf=[[f]]*5),dict(filters=[f]*13),
                *(dict(anyOf=[[f|{k:v}]]) for k,v in (('as','event'),('as','1viewer'),('quantifier','none')))):
        edits.append(stage('rule-templates',doc['id'],doc|dict(event=doc['event']|bad)))
    result=invoke(root,'reconcile',edits)
    assert result['outcomes']==['']+['invalid']*8
    assert result['state']['entries'][0]['pending']['value']==doc

def desktop_v1_interchange_fixture_is_accepted(root):
    fixture=Path(__file__).resolve().parent.parent/'tests/fixtures/templates/minecraft-gift-command.tiktemplate.json'
    doc=json.loads(fixture.read_text())
    result=invoke(root,'reconcile',[stage('rule-templates',doc['id'],doc)])
    assert result['outcomes']==[''] and result['state']['entries'][0]['pending']['value']==doc

def documents_and_portable_collections_validate(root):
    doc=template()
    profile=dict(profileVersion=1,id='gift-pack',name='Gift pack',templates=[dict(template=doc)])
    result=invoke(root,'reconcile',[stage('rule-templates','gift-rule',doc),stage('rule-templates','another-rule',doc),
                stage('profiles','gift-pack',profile),stage('plugin-settings','acme.plugin',dict(schemaVersion=1,pluginId='acme.plugin',settings=dict(volume=50))),
                stage('preferences','desktop',dict(schemaVersion=1,locale='es-PE',theme='dark'))])
    assert result['outcomes']==['','invalid','','','']

for test in [desktop_event_filters_survive_portable_validation, desktop_v1_interchange_fixture_is_accepted,
             documents_and_portable_collections_validate, durable_unknown_and_frozen_base_survive_restart_and_v1_file_is_untouched,
             concurrent_generation_cas_has_one_winner_and_retains_the_other_staged_copy,
             product_workspace_upgrade_preserves_pending_and_rejects_downgrade,
             workspace_locks_contend_across_processes, invalid_unknown_format_deep_or_oversized_files_fail_without_replacement,
             state_namespace_and_files_refuse_nonprivate_paths_and_symlinks,
             status_of_an_uninstalled_database_is_a_clean_report_not_an_error, only_a_listening_port_is_reported_busy]:
    with TemporaryDirectory() as cwd:
        test(Path(cwd))
        print("PASS",test.__name__)
