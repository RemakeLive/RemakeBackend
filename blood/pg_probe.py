"""Isolated Blood pg package check. No credentials, TLS implementation or DB in the lab binary."""
import json
from pathlib import Path
import subprocess
import tempfile

manifest = '''Package {
    name: "probe"
    entry: "probe.main"
    caps: [.Clock,.Fs,.Net,.Random,.Stdio]
    deps: [
        Dep { name: "sql", source: .Blood, caps: [.Clock] }
        Dep { name: "sql.pg", source: .Blood, caps: [.Clock,.Fs,.Net,.Random] }
        Dep { name: "pg", source: .Blood, caps: [.Clock,.Fs,.Net,.Random] }]
    grants: [
        Grant { via: ["pg","tls"], caps: [.Fs] }
        Grant { via: ["pg","tls.io"], caps: [.Fs,.Net] }
    ]
}
'''
source = '''namespace probe
pub fn main() fails { pg.Error, std.sys.IoError } {
    provide { std.sys.Host } {
        let json = pg.Jsonb.parse(r#"{"rows":[1,2]}"#)?
        let data = json.to_binary()
        assert pg.Jsonb.from_binary(data.view_of())?.to_text() == json.to_text()
        let id = "12345678-1234-4321-a321-0123456789ab"
        assert pg.Uuid.parse(id)?.to_text() == id
        std.sys.Stdio.write_out("jsonb binary and uuid text round trips passed\\n")?
        let config = pg.Config.from_url("postgresql://fixture@127.0.0.1:1/disposable_test?sslmode=verify-full")?
        let refused = try {
            provide { sql.pg.Open(sql.pg.PoolConfig.from_pg(config)) } {
                let _ = sql"SELECT 1".scalar<i64>()?
                false
            }
        } catch { sql.Error.Connection => true, _ => false }
        assert refused
        std.sys.Stdio.write_out("sql.pg.Open SELECT 1 refused with sql.Error.Connection\\n")?
        try {
            let connection = pg.connect(config)?
            connection.close()
            assert false
        } catch {
            pg.Error.Tls(message) => std.sys.Stdio.write_out(message)?,
            other => fail other,
        }
    }
}
'''

results = {'version': subprocess.check_output(['blood','--version'],text=True).strip()}
with tempfile.TemporaryDirectory() as d:
    Path(d,'package.blood').write_text(manifest)
    Path(d,'main.blood').write_text(source)
    subprocess.run(['blood','pkg','lock','--offline'],cwd=d,check=True)
    subprocess.run(['blood','pkg','fetch'],cwd=d,check=True)
    for profile in ('dev','release'):
        subprocess.run(['blood','build','probe.main','--'+profile,'-o','probe'],cwd=d,check=True)
        lines = subprocess.check_output(['./probe'],cwd=d,text=True,timeout=5).splitlines()
        assert lines[-1]=='sslmode=verify-full requires a DNS hostname, not an IP literal', lines
        results[profile]=lines
Path('results/pg-probe.json').write_text(json.dumps(results,indent=2)+'\n')
