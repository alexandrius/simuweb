#!/bin/sh
# protect control plane / critical core from OOM killer; let noisy respawns be killable
PROT="930 3886 1260 2014 2601 1018 2773 870 2017 89"
while true; do
  for d in /proc/[0-9]*; do
    [ -r "$d/comm" ] || continue
    read -r comm < "$d/comm" 2>/dev/null || continue
    pid=${d#/proc/}
    want=""
    case "$comm" in
      kwtty|darlingserver|perl|bash) want=-1000 ;;
      *)
        case " $PROT " in *" $pid "*) want=-1000 ;; esac
        ;;
    esac
    [ -n "$want" ] || continue
    read -r cur < "$d/oom_score_adj" 2>/dev/null
    if [ "$cur" != "$want" ]; then echo "$want" > "$d/oom_score_adj" 2>/dev/null; fi
  done
  sleep 2
done
