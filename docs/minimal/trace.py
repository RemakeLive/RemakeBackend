"""Test-only instrumentation, run from a clean baseline with warmed workspace.
Uses the disposable loopback DB fixture from docs/LOCAL-TESTING.md.
Only registered route templates, methods and response status codes are written.
"""
import json
import os
import pathlib
import subprocess
import tempfile
import urllib.parse
from collections import Counter

db = urllib.parse.urlsplit(os.environ["CLOUD_TEST_DATABASE_URL"])
if db.hostname != "127.0.0.1" or not db.path.startswith("/cloud_test") or db.query or db.fragment:
    raise SystemExit("requires disposable loopback fixture")
path = pathlib.Path("crates/cloud-api/src/security_headers.rs")
original = path.read_text()
if original.encode() != subprocess.check_output(["git", "show", "cfa05ce:" + str(path)]):
    raise SystemExit("unexpected source revision")
needle = "    let mut response = next.run(request).await;"
instrumented = original.replace(needle, r'''
    #[cfg(test)]
    let matched = request.extensions().get::<axum::extract::MatchedPath>()
        .map(|p| (request.method().clone(),p.as_str().to_owned()));
    let mut response = next.run(request).await;
    #[cfg(test)]
    if let (Some((method,path)),Ok(file)) = (matched,std::env::var("TEST_ROUTE_LOG")) {
        use std::io::Write;
        let data=format!("{method}\t{path}\t{}\n",response.status().as_u16());
        std::fs::OpenOptions::new().append(true).open(file).unwrap().write_all(data.as_bytes()).unwrap();
    }
''')
out = pathlib.Path("docs/minimal/evidence")
routes = [s.split("\t")[:2] for s in (out/"routes.tsv").read_text().splitlines()]
with tempfile.NamedTemporaryFile(dir=".") as file:
    os.environ["TEST_ROUTE_LOG"] = file.name
    try:
        path.write_text(instrumented)
        build = subprocess.check_output(["cargo","test","--workspace","--locked","--offline",
                                          "--no-run","--message-format=json"])
        binary, = [a["executable"] for a in map(json.loads,build.splitlines())
                   if a.get("executable") and a["target"]["name"]=="cloud-api" and a["profile"]["test"]]
    finally:
        if path.read_text() == instrumented:
            path.write_text(original)
    assert "CLOUD_V2_APP_SDK_TEST_BIN" in os.environ
    tests = [s.split("\t") for s in (out/"original.tsv").read_text().splitlines()]
    for lane in ("default","postgres","recovery","sdk"):
        names = [n for t,n,l,f in tests if l==lane and t=="cloud-api/unittests src/main.rs"]
        subprocess.run([str(pathlib.Path(binary).resolve()),"--exact","--test-threads=3",
                        *([] if lane=="default" else ["--ignored"]),*names],
                       cwd="crates/cloud-api",check=True)
    counts = Counter(tuple(s.split("\t")) for s in pathlib.Path(file.name).read_text().splitlines())
    with (out/"observed.tsv").open("w") as log:
        for (method,route,status),number in sorted(counts.items()):
            print(method,route,status,number,sep="\t",file=log)
    for success in (False,True):
        hits = {(m,p) for m,p in routes for a,b,status in counts
                if m in (a,"ANY") and p==b and (not success or status.startswith("2"))}
        print("2xx only" if success else "any status",len(hits),"/",len(routes))
