#!/bin/sh
last=""
while true; do
  lines=$(ps -eo pid,args)
  prefs=$(printf '%s\n' "$lines" | awk '/\/Applications\/Preferences\.app\/Preferences/ && !/awk/ {print $1}' | tr '\n' ' ')
  prox=$(printf '%s\n' "$lines" | awk '/xpcproxy_sim UIKitApplication:com\.apple\.Preferences/ && !/awk/ {print $1}' | tr '\n' ' ')
  all="$prefs $prox"
  if [ -n "${all# }" ] && [ "$all" != "$last" ]; then
    renice -n -20 -p $all >/dev/null 2>&1
    for p in $all; do [ -e /proc/$p/oom_score_adj ] && echo -1000 > /proc/$p/oom_score_adj 2>/dev/null; done
    echo "$(date -u +%H:%M:%S) nice $all" >> /work/nicepref.log
    last="$all"
  fi
  sleep 1
done
