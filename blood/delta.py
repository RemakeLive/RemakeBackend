"""Review every original verdict transition against the starting experiment."""
import csv,json,subprocess
from collections import Counter
from pathlib import Path

def cases(lines):
    return {case['id']:case for case in map(json.loads,lines) if case['crate']!='outside default'}

before=cases(subprocess.check_output(['git','show','168d9066c5587225b3f88cc9fd72bce687c3efcc:blood/results/equivalence.jsonl']).splitlines())
after=cases(Path('results/equivalence.jsonl').read_text().splitlines())
assert before.keys()==after.keys() and len(after)==470
with open('results/transitions.csv','w') as f:
    writer=csv.writer(f,lineterminator='\n')
    writer.writerow(['id','before','after','reason_or_mapping'])
    for k,r in after.items():
        writer.writerow([k,before[k]['result'],r['result'],r['reason'] or r['mapping']])
print(Counter((before[k]['result'],v['result']) for k,v in after.items()))
