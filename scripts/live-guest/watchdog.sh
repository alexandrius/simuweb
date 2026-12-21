#!/bin/sh
# Repeatedly stop (never kill) crash-looping nonessential daemons. Killing them
# makes launchd respawn them immediately, which creates a permanent exec/RPC
# storm across all vCPUs; SIGSTOP keeps them alive-but-parked so launchd leaves
# them alone. MTLCompilerService is intentionally not touched (Metal needs it).
while true; do
  sh /work/quiesce.sh
  sleep 1
done
