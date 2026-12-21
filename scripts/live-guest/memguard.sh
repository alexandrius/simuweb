#!/bin/sh
# Keep the guest supplied with free pages without stalling the vCPUs: drop
# clean page cache occasionally when MemFree is low. Do not call
# compact_memory here; repeated compaction under SMP deadlocked the guest.
last=0
while true; do
  free=0
  while read -r k v rest; do
    case "$k" in MemFree:) free=$v ;; esac
  done < /proc/meminfo
  read -r up rest < /proc/uptime
  up=${up%.*}
  if [ "$free" -gt 0 ] && [ "$free" -lt 200000 ]; then
    if [ $((up - last)) -ge 5 ]; then
      last=$up
      echo 3 > /proc/sys/vm/drop_caches 2>/dev/null
      echo "$up free=${free} dropped" >> /work/memguard.log
    fi
  fi
  sleep 2
done
