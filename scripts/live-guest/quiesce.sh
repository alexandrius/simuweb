#!/bin/sh
# Free the vCPUs: noisy nonessential services on this restored stack crash and
# respawn in a loop (iconservicesagent, Spotlight, loadspringboard,
# WidgetRenderer, profiled/managedconfiguration...). SIGSTOP them instead of
# kill/respawn churn; launchd sees them alive so it stops respawning.
# Only match real Darwin service processes (mldr / xpcproxy_sim) so shell
# command lines that happen to mention these names are never stopped.
for p in $(ps -eo pid,comm,args | awk '
  ($2 == "mldr" || $2 == "xpcproxy_sim") &&
  /iconservicesagent|Spotlight\.app\/Spotlight|loadspringboard|WidgetRenderer_Default\.app\/WidgetRenderer_Default|\/profiled|managedconfiguration\.profiled|\/tccd|ManagedSettingsAgent|systemstatusd|ActionPrediction|\/memberd / { print $1 }
'); do
  kill -STOP $p 2>/dev/null
done
