"""Exercise each absent route with inert requests against the lab only."""
from contract import running, seed, HTTPConnection
from pathlib import Path
from collections import Counter
import tempfile, csv, sys, re

binary=Path(sys.argv[1]).resolve()
with tempfile.TemporaryDirectory() as tmp:
    root=Path(tmp)
    seed(binary,root)
    with running(binary,root) as (port,*_):
        results=[]
        with open('results/routes.csv') as routes:
            for row in csv.DictReader(routes):
                if row['blood']!='absent':
                    continue
                method=row['method'] if row['method'] not in ('SERVICE','ANY') else 'GET'
                path=re.sub(r'\{[^}]*\}','sample',row['route'])
                conn=HTTPConnection('127.0.0.1', port, timeout=3)
                try:
                    conn.request(method,path,body=None if method=='GET' else b'{}')
                    response=conn.getresponse()
                    response.read()
                    results.append((method,path,response.status))
                    assert response.status in (404,405), results[-1]
                finally:
                    conn.close()
        print(Counter(s for _,_,s in results))
        with open('results/absent.csv','w') as out:
            writer=csv.writer(out,lineterminator='\n')
            writer.writerow(['method','example_path','status'])
            writer.writerows(results)
