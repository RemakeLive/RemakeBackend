"""Identical in-memory DDL, data, SQL and params for SQLite and native Blood."""
import json, sqlite3, subprocess, tempfile, shutil
from pathlib import Path
schema="""CREATE TABLE sample(id INTEGER PRIMARY KEY, tags TEXT NOT NULL);
INSERT INTO sample VALUES(1,'["chat"]'),(2,'["other"]');"""
queries={
    'scalar':'SELECT count(*) FROM sample WHERE instr(tags,?)>0',
    'literal_each':"""SELECT count(*) FROM json_each('["chat"]') WHERE value='chat'""",
    'bound_each':"""SELECT count(*) FROM json_each('["chat"]') WHERE value=?""",
    'correlated_scalar':"SELECT count(*) FROM sample s WHERE EXISTS (SELECT 1 FROM sample x WHERE x.id=s.id AND instr(x.tags,?)>0)",
    'constant_subquery':"""SELECT count(*) FROM sample s WHERE EXISTS (SELECT 1 FROM json_each('["chat"]') c WHERE c.value=?)""",
    'correlated_literal':"SELECT count(*) FROM sample s WHERE EXISTS (SELECT 1 FROM json_each(s.tags) c WHERE c.value='chat')",
    'correlated_param':"SELECT count(*) FROM sample s WHERE EXISTS (SELECT 1 FROM json_each(s.tags) c WHERE instr(c.value,lower(?))>0)",
    'join_each':"SELECT count(*) FROM sample s JOIN json_each(s.tags) c WHERE c.value=?",
    'extract':"SELECT count(*) FROM sample WHERE json_extract(tags,'$[0]')=?",
}
db=sqlite3.connect(':memory:')
db.executescript(schema)
source='''namespace remake
pub fn main() fails { sql.Error, std.sys.IoError } {
    provide { std.sys.Host, sql.sqlite.Memory } {
        sql.exec_script(r#"'''+schema+'''"#)?
'''
rows=[]
for k,q in queries.items():
    value=db.execute(q,['chat'] if '?' in q else []).fetchone()[0]
    rows.append(dict(case=k,sql=q,sqlite=value))
    args='[sql.text("chat")]' if '?' in q else '[]'
    source+='''        try {
            let n = sql.scalar<i64>(r#"'''+q+'''"#, '''+args+''')?
            std.sys.Stdio.write_out("$n\\n")?
        } catch {
            sql.Error.Syntax { at } => std.sys.Stdio.write_out("Syntax $at\\n")?,
            sql.Error.Connection => std.sys.Stdio.write_out("Connection\\n")?,
            sql.Error.Busy => std.sys.Stdio.write_out("Busy\\n")?,
            sql.Error.Timeout => std.sys.Stdio.write_out("Timeout\\n")?,
            sql.Error.Usage => std.sys.Stdio.write_out("Usage\\n")?,
            sql.Error.Internal => std.sys.Stdio.write_out("Internal\\n")?,
            sql.Error.NotFound => std.sys.Stdio.write_out("NotFound\\n")?,
            sql.Error.Decode => std.sys.Stdio.write_out("Decode\\n")?,
            sql.Error.Transaction => std.sys.Stdio.write_out("Transaction\\n")?,
            e => fail e,
        }
'''
source+='    }\n}\n'
with tempfile.TemporaryDirectory() as d:
    for file in ['package.blood','package.lock']: shutil.copy(file,d)
    Path(d,'main.blood').write_text(source)
    subprocess.run(['blood','build','remake.main','--dev','-o','probe'],cwd=d,check=True)
    output=subprocess.check_output(['./probe'],cwd=d,text=True).splitlines()
    for row,result in zip(rows,output,strict=True):row['blood']=result
    Path('results/sql-probe.json').write_text(json.dumps(dict(schema=schema,sqlite=sqlite3.sqlite_version,blood=subprocess.check_output(['blood','--version'],text=True).strip(),parameter='chat',rows=rows),indent=2)+'\n')
    print([(r['case'],r['sqlite'],r['blood']) for r in rows])
