#!/bin/sh
i=0
while [ $i -lt 300 ]; do
  pid=$(ps -eo pid,comm,args | awk '$2=="mldr" && /Preferences\.app\/Preferences/ {print $1; exit}')
  if [ -n "$pid" ]; then
    if /work/fixudot_once "$pid" >>/work/fixudotd.log 2>&1; then exit 0; fi
  fi
  sleep 0.25
  i=$((i+1))
done
