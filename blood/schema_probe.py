"""Compare empty schema DDL only. No SQL or data is accepted from HTTP or the operator."""
from pathlib import Path
import tempfile
import subprocess
import sqlite3
import os
import secrets
import shutil
import json

# Exact application-defined DDL emitted by cloud-api migrate. sqlite_sequence
# is maintained internally by SQLite for AUTOINCREMENT.
def schema(p):
    with sqlite3.connect(p) as con:
        return con.execute("""SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL
                            AND name NOT LIKE 'sqlite_%' ORDER BY rowid""").fetchall()


with tempfile.TemporaryDirectory() as d:
    root=Path(d)
    fresh=root/'fresh.db'
    fresh.touch()
    env=dict(PATH=os.environ['PATH'],DATABASE_URL='sqlite:'+str(fresh),
             APP_ORIGIN='http://localhost:3000',AUTH_SECRET=secrets.token_hex(32))
    subprocess.run([Path('../target/debug/cloud-api').resolve(),'migrate'],cwd=root,
                   env=env,stdout=subprocess.DEVNULL,check=True)
    rows=schema(fresh)
    assert rows and all(t in ('index','table') for t,n,q in rows)
    for p in ['package.blood','package.lock']:
        shutil.copy(p,root)
    assert all('"###' not in q for _,_,q in rows)
    statements=',\n'.join('r###"'+q+'"###' for t,n,q in rows)
    program='''namespace remake

pub fn main() -> u8 {
    provide { std.sys.Host } {
        let ddl: Vec<str> = [\n'''+statements+'''\n]
        try {
            provide { sql.sqlite.Open("probe.db", .{}) } {
                for i in 0..ddl.len() {
                    try {
                        sql.exec_script(ddl[i])?
                        std.sys.Stdio.eprintln("$i ok")
                    } catch {
                        e => std.sys.Stdio.eprintln("$i ${std.text.show(e)}")
                    }
                }
                0u8
            }
        } catch { _ => 1u8 }
    }
}
'''
    (root/'main.blood').write_text(program)
    subprocess.run(['blood','pkg','fetch'],cwd=root,check=True)
    subprocess.run(['blood','build','remake.main','--dev','-o','probe'],cwd=root,check=True)
    proc=subprocess.run(['./probe'],cwd=root,check=True,stderr=subprocess.PIPE,text=True)
    statuses=proc.stderr.splitlines()
    assert len(statuses)==len(rows),statuses[:4]
    report=[]
    for i,(t,n,q) in enumerate(rows):
        assert statuses[i].startswith(str(i)+' ')
        report.append(dict(type=t,name=n,blood=statuses[i].split(' ',1)[1]))
    with sqlite3.connect(root/'probe.db') as con:
        integrity=con.execute('pragma integrity_check').fetchall()
    names={(t,n) for t,n,q in schema(root/'probe.db')}
    output=dict(integrity=integrity,objects=report,missing=[n for t,n,q in rows if (t,n) not in names])
    Path('results/schema.json').write_text(json.dumps(output,indent=2)+'\n')
    print(len(rows), 'objects,',sum(x['blood']=='ok' for x in report),'executed,',len(names),'persisted', integrity[:3])
