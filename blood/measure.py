"""Paired prebuilt dev binaries. No compilation or DDL in the timed window."""
import csv
from pathlib import Path
import sys
from public_contract import run, BINARY

if __name__ == '__main__':
    writer=csv.writer(sys.stdout,lineterminator='\n')
    writer.writerow(['pair','engine','start_to_live_s','start_to_first_page_s','successful_requests','warm_s'])
    for i in range(5):
        rows=[]
        for engine,binary in [('rust',BINARY),('blood',Path(sys.argv[1]).resolve())][::1 if i%2==0 else -1]:
            sample=[i+1,engine]
            values=run(binary,engine=='rust',sample)
            if rows:
                assert values==prior
            prior=values
            rows.append(sample)
        writer.writerows(rows)
