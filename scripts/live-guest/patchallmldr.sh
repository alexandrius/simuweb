#!/bin/sh
pids=$(ps -eo pid,comm | awk '$2=="mldr" {print $1}' | tr '\n' ' ')
sudo -n perl /work/patchudot.pl $pids > /work/patchudot.out 2>&1
sudo -n perl /work/patchtbi.pl $pids > /work/patchtbi.out 2>&1
echo "PATCH_PIDS=$pids UDOT_OK=$(grep -cE 'match=1|already' /work/patchudot.out) UDOT_TOTAL=$(grep -c 'udot pid=' /work/patchudot.out) TBI_OK=$(grep -c 'wrote=1704/4' /work/patchtbi.out)"
