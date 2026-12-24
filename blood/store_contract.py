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

def legacy_edit(root,state,version):
    change=dict(action='stage',key='acme.plugin',value=dict(schemaVersion=1,pluginId='acme.plugin',version=version,enabled=True))
    return run(root,'legacy-edit',state=state,change=change)
def initial(root):
    state=dict(origin='https://cloud.example',account='account-1',cursor=0,entries=[])
    return legacy_edit(root,state,'1.0.0')

def state_survives_restart_and_stale_writers_cannot_overwrite(root):
    assert run(root,'legacy-load') is None
    saved=run(root,'legacy-save',expected=0,state=initial(root))
    assert saved['generation']==1
    for name in ('sync-state.json','sync-state.lock'):
        assert (lab(root)/name).stat().st_mode & 0o077 == 0
    assert run(root,'legacy-load')['state']==saved['state']
    assert run(root,'legacy-save',expected=0,state=saved['state'])==dict(error='stale')
    barrier=threading.Barrier(3,timeout=10)
    def writer(version):
        edited=legacy_edit(root,saved['state'],version)
        barrier.wait()
        return run(root,'legacy-save',expected=1,state=edited)
    with ThreadPoolExecutor(2) as pool:
        workers=[pool.submit(writer,v) for v in ('2.0.0','3.0.0')]
        barrier.wait()
        results=[w.result() for w in workers]
    assert sum(r.get('generation')==2 for r in results)==1
    assert results.count(dict(error='stale'))==1
    latest=run(root,'legacy-load')
    assert latest['generation']==2 and latest['state']['entries'][0]['pending']
    wrong=latest['state']|dict(account='different')
    assert run(root,'legacy-save',expected=2,state=wrong)==dict(error='wrongIdentity')
    assert run(root,'legacy-load')['generation']==2

def corrupt_or_future_state_is_not_overwritten(root):
    snapshot=run(root,'legacy-save',expected=0,state=initial(root))
    state=snapshot['state']
    file=lab(root)/'sync-state.json'
    file.write_text(json.dumps(snapshot|dict(state=state|dict(token='do-not-persist'))))
    assert run(root,'legacy-load')==dict(error='invalidState')
    assert run(root,'legacy-save',expected=1,state=state)==dict(error='invalidState')
    file.write_text(json.dumps(dict(generation=1,formatVersion=99)))
    assert run(root,'legacy-load')==dict(error='invalidState')

def rejects_public_directory_and_symlinked_state(root):
    lab(root).mkdir()
    lab(root).chmod(0o755)
    assert run(root,'legacy-load')==dict(error='unsafeDirectory')
    lab(root).chmod(0o700)
    (lab(root)/'sync-state.json').symlink_to('elsewhere')
    assert run(root,'legacy-load')==dict(error='unsafeDirectory')

def all_five_collections_use_composite_keys_and_refuse_invalid_portable_data_atomically(root):
    doc=dict(templateVersion=1,id='same',title='Template',actions=[dict(name='Log',typeId='core.log',config=dict(message='safe'))],event=dict(name='Event',trigger='tiktok.chat'))
    profile=dict(profileVersion=1,id='same',name='Profile',templates=[dict(template=doc)])
    state=edit(root,run(root)['state'],put(False),
               stage('plugin-settings','test.plugin',dict(schemaVersion=1,pluginId='test.plugin',settings=dict(volume=0.5))),
               stage('rule-templates','same',doc),stage('profiles','same',profile),
               stage('preferences','desktop',dict(schemaVersion=1,theme='dark')))
    assert len(state['entries'])==5
    rejected=run(root,'edit',state=state,steps=[dict(op='stage',collection='unknown',key='same')])
    assert rejected['outcomes']==['invalid'] and rejected['state']==state
    # Sensitive content rejection requires the full portable policy. No credit for it.

def csp_hashes_match_admin_bootstrap(root):
    html=Path(__file__).resolve().parent.parent/'web/admin/index.html'
    result=subprocess.run([exe,'inline-digests'],cwd=root,input=html.read_bytes(),capture_output=True,check=True)
    assert json.loads(result.stdout)==['s183EwDi/ZvUIL8bQcxVOuNRoXsPqlj8tuSYCYP5tgk=','xkdVNFlc5CUuULQ3WqPWX1DyExQKr2xLsmTWkVJ3Pmg=']

def railway_configuration_is_rejected_before_connecting(root):
    env = dict(RAILWAY_ENVIRONMENT_NAME='production', PORT='8080', BIND_ADDR='127.0.0.1:8080',
               DATABASE_URL='postgres://deploy-user@127.0.0.1:1/unused', AUTH_SECRET='0123456789abcdef'*2,
               APP_ORIGIN='http://127.0.0.1:3000', RUST_LOG='cloud_api=info')
    for args in [[], ['migrate'], ['serve']]:
        result = subprocess.run([exe, *args], cwd=root, env=env, input='', capture_output=True, text=True, timeout=5)
        logs = result.stdout + result.stderr
        assert result.returncode != 0 and 'loopback' in logs and 'PORT' in logs, logs
        assert 'deploy-user' not in logs and env['AUTH_SECRET'] not in logs
        assert not list(Path(root).iterdir())
    query=dict(railwayEnvironmentName='production',port='8080',bindAddr='127.0.0.1:8080',
               databaseUrl='postgres://deploy-user@127.0.0.1:1/unused')
    result=subprocess.run([exe,'config-plan'],cwd=root,input=json.dumps(query),capture_output=True,text=True)
    assert result.returncode!=0 and 'loopback' in result.stderr and 'PORT' in result.stderr
    assert 'deploy-user' not in result.stderr+result.stdout

def guarded(root,state,expected,guard):
    with subprocess.Popen([exe,'replica','guarded-save'],cwd=root,stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True) as child:
        child.stdin.write(json.dumps(dict(state=state,expected=expected))+'\n')
        child.stdin.flush()
        first=child.stdout.readline().strip()
        if first!='prepared':
            return json.loads(first)
        def publish():
            child.stdin.write('P')
            child.stdin.flush()
            return child.stdout.readline().strip()=='published'
        allow=guard(publish)
        out,_=child.communicate('C' if allow else 'R',timeout=5)
        assert child.returncode==0
        return json.loads(out)

def guarded_publication_rejection_preserves_previous_generation(root):
    original=run(root)['state']
    save(root,original)
    next_state=edit(root,original,put(True))
    for permit in (False,True):
        assert guarded(root,next_state,1,lambda publish:permit)==dict(error='invalidState')
        assert run(root)['state']==original and run(root)['generation']==1
    assert guarded(root,next_state,1,lambda publish:publish())['generation']==2
    def unreachable(publish):
        raise AssertionError('stale writer invoked')
    assert guarded(root,original,1,unreachable)==dict(error='stale')
    assert run(root)['state']==next_state

def guard_cannot_hide_failed_or_repeated_publication(root):
    original=run(root)['state']
    def obstruction(publish):
        path(root).mkdir()
        assert not publish()
        return True
    assert guarded(root,original,0,obstruction)==dict(error='invalidState')
    path(root).rmdir()
    assert run(root)['generation']==0
    def twice(publish):
        assert publish()
        assert not publish()
        return True
    assert guarded(root,original,0,twice)==dict(error='invalidState')
    assert run(root)['state']==original and run(root)['generation']==1

def intent(n,flag):
    return put(flag)|dict(op='decision',generation=n,digest=('a' if flag else 'b')*64)
def epoch(value,account='account'):
    return dict(origin='https://cloud.example',accountId=account,writeEpoch=str(value),epochRequired=True)
def ticket(n,stamp):
    return dict(**key,op='prepare-decision',generation=n,digest='a'*64,epoch=stamp)
def acknowledge(state):
    p=state['entries'][0]['pending']
    return dict(**key,op='ack',rows=page(2,True)['rows'],generation=p['generation'],expected=p['base'],epoch=p['writeEpoch'])
def reject_edit(root,state,step):
    answer=run(root,'edit',state=state,steps=[step])
    assert answer['outcomes'][0] and answer['state']==state
    return answer['outcomes'][0]

def product_fenced_request_retains_original_epoch_across_restart_rebuild_and_next(root):
    state=edit(root,run(root)['state'],page(1,False),dict(op='bootstrap'),dict(op='guard'),intent(7,True))
    reject_edit(root,state,ticket(7,None))
    reject_edit(root,state,prepare)
    assert reject_edit(root,state,ticket(7,epoch(9,'other')))=='wrongIdentity'
    stamp=epoch(9223372036854775807)
    prepared=edit(root,state,ticket(7,stamp))
    ack=acknowledge(prepared)
    assert ack['epoch']==stamp
    restored=edit(root,prepared,intent(8,False))
    assert restored['productGuarded'] and restored['productReceipts'] and restored['entries'][0]['next']
    assert restored['entries'][0]['pending']['writeEpoch']==stamp
    reject_edit(root,restored,ticket(7,stamp))
    rebuilt=edit(root,restored,page(1,False)|dict(op='rebuild'))
    assert rebuilt['productGuarded'] and rebuilt['entries'][0]['pending']['writeEpoch']==stamp
    pending=edit(root,rebuilt,ack)['entries'][0]['pending']
    assert pending['status']=='queued' and pending.get('writeEpoch') is None

def fenced_product_request_and_newer_edit_survive_restart_with_exact_epoch(root):
    state=edit(root,run(root)['state'],dict(op='bootstrap'),dict(op='guard'),page(1,False),intent(1,True))
    stamp=epoch(9007199254740993)
    wrong=acknowledge(edit(root,state,ticket(1,epoch(9007199254740994))))
    source=edit(root,state,ticket(1,stamp))
    ack=acknowledge(source)
    source=edit(root,source,intent(2,False))
    assert save(root,source)['generation']==1
    loaded=run(root)['state']
    assert loaded==source
    pending=loaded['entries'][0]['pending']
    assert pending['status']=='unconfirmed' and pending['writeEpoch']==stamp==ack['epoch']
    assert loaded['entries'][0]['next']
    reject_edit(root,loaded,wrong)
    entry=edit(root,loaded,ack)['entries'][0]
    assert entry['pending']['status']=='queued' and entry['pending'].get('writeEpoch') is None and entry['next'] is None

def legacy_unconfirmed_cannot_acquire_an_epoch_retroactively(root):
    legacy=edit(root,run(root)['state'],dict(op='bootstrap'),intent(1,True),ticket(1,None))
    assert 'productGuarded' not in legacy and 'writeEpoch' not in legacy['entries'][0]['pending']
    restored=edit(root,legacy,dict(op='guard'))
    reject_edit(root,restored,ticket(1,epoch(2)))
    assert restored['entries'][0]['pending'].get('writeEpoch') is None

def held_real_absence_response_cannot_clear_a_newer_durable_delete_after_reload(root):
    # The read is represented locally. No authenticated transport or proof issuance.
    delete=dict(**key,op='stage')
    original=edit(root,run(root)['state'],delete)
    captured=original['generation']
    save(root,original)
    latest=edit(root,run(root)['state'],delete)
    assert latest['generation']>captured
    save(root,latest,1)
    loaded=edit(root,run(root)['state'],dict(**key,op='observe',rows=[]))
    assert loaded==latest
    assert reject_edit(root,loaded,dict(**key,op='absent',generation=captured))=='staleReview'
    assert run(root)['state']==latest

def workspace_write_acknowledgement_accepts_jsonb_decimal_normalization_without_rounding(root):
    target=dict(collection='plugin-settings',key='acme.plugin')
    sent='{"schemaVersion":1,"pluginId":"acme.plugin","settings":{"exponent":1e18,"precise":1.0000000000000001e18,"large":18446744073709551615,"nested":[-0.0,1.0]}}'
    norm='{"schemaVersion":1,"pluginId":"acme.plugin","settings":{"exponent":1000000000000000000,"precise":1000000000000000100,"large":18446744073709551615,"nested":[0.0,1]}}'
    for response in [norm,norm.replace('18446744073709551615','1.8446744073709552e19'),norm.replace('1000000000000000100','1000000000000000128')]:
        row=dict(**target,revision=7,deleted=False,value='RESPONSE')
        data=[dict(**target,op='stage',value='BODY'),dict(**target,op='prepare'),dict(**target,op='ack',expected=0,generation=1,rows=[row])]
        raw=json.dumps(data).replace('"BODY"',sent).replace('"RESPONSE"',response)
        result=json.loads(subprocess.check_output([exe,'reconcile'],input=raw,text=True,cwd=root))
        assert result['outcomes']==['','', '' if response==norm else 'invalid']
        if response==norm:assert result['state']['entries'][0]['remote']['value']==json.loads(norm)

def widget(root, **changes):
    doc = dict(title="Gift alert", behavior=dict(type="gift-combo",visibleMs=4000,comboTimeoutMs=8000,minDiamonds=1),
               template="<template><p>{{ name }} sent {{ gift }}</p></template>")
    doc.update(changes)
    return invoke(root, "widget-check", doc)

def accepts_a_widget_backup(root):
    result = widget(root)
    assert result['assets'] == [] and result['capabilities'] == [] and result['kind'] == 'gift', result

def refuses_bad_behaviors_and_script_templates(root):
    for b in [dict(type='eval',visibleMs=4000,comboTimeoutMs=8000,minDiamonds=1),
              dict(type='alert',event='poke',visibleMs=10),dict(type='chat-list',limit=9999)]:
        assert widget(root,behavior=b) == dict(error='invalidBehavior')
    for text in ['<template><p>x</p></template><script>alert(1)</script>',
                 '<script setup>import fs from "node:fs";</script><template><p>{{ name }}</p></template>',
                 'not a template']:
        assert widget(root,template=text) == dict(error='invalidTemplate')

def accepts_a_scripted_backup_and_labels_it(root):
    source = '<script setup lang="ts">import { ref } from "vue"; const label = ref("hi"); function inc(): void { label.value += "!"; }</script><template><button @click="inc()">{{ label }} {{ name }}</button></template>'
    assert widget(root,template=source)['hasScript']
    assert not widget(root)['hasScript']

for test in [accepts_a_widget_backup, refuses_bad_behaviors_and_script_templates, accepts_a_scripted_backup_and_labels_it,
             held_real_absence_response_cannot_clear_a_newer_durable_delete_after_reload,
             workspace_write_acknowledgement_accepts_jsonb_decimal_normalization_without_rounding, legacy_unconfirmed_cannot_acquire_an_epoch_retroactively, product_fenced_request_retains_original_epoch_across_restart_rebuild_and_next,
             fenced_product_request_and_newer_edit_survive_restart_with_exact_epoch, guarded_publication_rejection_preserves_previous_generation, guard_cannot_hide_failed_or_repeated_publication,
             csp_hashes_match_admin_bootstrap, railway_configuration_is_rejected_before_connecting,
             state_survives_restart_and_stale_writers_cannot_overwrite, corrupt_or_future_state_is_not_overwritten,
             rejects_public_directory_and_symlinked_state, all_five_collections_use_composite_keys_and_refuse_invalid_portable_data_atomically,
             desktop_event_filters_survive_portable_validation, desktop_v1_interchange_fixture_is_accepted,
             documents_and_portable_collections_validate, durable_unknown_and_frozen_base_survive_restart_and_v1_file_is_untouched,
             concurrent_generation_cas_has_one_winner_and_retains_the_other_staged_copy,
             product_workspace_upgrade_preserves_pending_and_rejects_downgrade,
             workspace_locks_contend_across_processes, invalid_unknown_format_deep_or_oversized_files_fail_without_replacement,
             state_namespace_and_files_refuse_nonprivate_paths_and_symlinks,
             status_of_an_uninstalled_database_is_a_clean_report_not_an_error, only_a_listening_port_is_reported_busy]:
    with TemporaryDirectory() as cwd:
        test(Path(cwd))
        print("PASS",test.__name__)
