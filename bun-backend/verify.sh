#!/bin/bash
set -eu
clever --version
for name in rules control; do
 clever check "$name.clvr"
 status=0
 clever prove "$name.clvr" -o "evidence/$name.json" || status=$?
 echo "exit $status"
 if [ "$name" = control ]; then test "$status" = 4; else test "$status" = 0; fi
done
clever js rules.clvr -o rules.mjs
