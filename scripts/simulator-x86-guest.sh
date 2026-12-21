#!/usr/bin/env bash
# Run inside the x86 Linux guest after installing x86Sim and the app.
set -euo pipefail

case "${1:-}" in
  display|user-session|viewer) source /etc/simuweb-x86.conf ;;
esac

case "${1:-}" in
  install)
    if [[ "$#" != 4 || "$EUID" == 0 || ! -x "$2" ]]; then
      printf 'Usage: %s install /path/to/AppRun device app-bundle-id (as the simulator user)\n' "$0" >&2
      exit 2
    fi
    sudo install -d /usr/local/lib/simuweb
    sudo install -m 755 "$0" /usr/local/lib/simuweb/simulator-x86-guest
    {
      printf 'GUEST_USER=%q\n' "$(id -un)"
      printf 'X86SIM_LAUNCHER=%q\n' "$(realpath "$2")"
      printf 'SIMULATOR_DEVICE=%q\n' "$3"
      printf 'SIMULATOR_APP=%q\n' "$4"
    } | sudo install -m 644 /dev/stdin /etc/simuweb-x86.conf
    sudo install -m 644 /dev/stdin /etc/systemd/system/simuweb-simulator.service <<'UNIT'
[Unit]
Description=SimuWeb iOS Simulator display
After=systemd-user-sessions.service

[Service]
ExecStart=/usr/local/lib/simuweb/simulator-x86-guest display
StandardInput=tty
TTYPath=/dev/tty7
TTYReset=yes
StandardOutput=journal+console
StandardError=journal+console

[Install]
WantedBy=multi-user.target
UNIT
    sudo loginctl enable-linger "$(id -un)"
    sudo systemctl enable simuweb-simulator.service
    ;;
  display)
    uid="$(id -u "$GUEST_USER")"
    export XAUTHORITY="/run/user/$uid/simuweb.xauth"
    for ((attempt = 0; attempt < 90; attempt++)); do
      [[ -S "/run/user/$uid/bus" ]] && break
      sleep 1
    done
    [[ -S "/run/user/$uid/bus" ]] || { printf 'Timed out waiting for the simulator user session.\n' >&2; exit 1; }
    runuser -u "$GUEST_USER" -- xauth -f "$XAUTHORITY" add :0 . "$(mcookie)"
    exec xinit /usr/local/lib/simuweb/simulator-x86-guest user-session -- \
      /usr/lib/xorg/Xorg :0 vt7 -keeptty -nolisten tcp -auth "$XAUTHORITY"
    ;;
  user-session)
    uid="$(id -u "$GUEST_USER")"
    exec runuser -u "$GUEST_USER" -- env XDG_RUNTIME_DIR="/run/user/$uid" \
      DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" \
      /usr/local/lib/simuweb/simulator-x86-guest viewer
    ;;
  viewer)
    export GSK_RENDERER=cairo X86SIM_IO_MAX=0
    xrandr -s 1280x800 || true
    xsetroot -solid '#233450'
    openbox &
    "$X86SIM_LAUNCHER" aot --device "$SIMULATOR_DEVICE" sim start
    device_state="${XDG_DATA_HOME:-$HOME/.local/share}/x86sim/var/device-a64-$SIMULATOR_DEVICE"
    if [[ -r "$device_state/sim.env" ]]; then
      ring=$(sed -n '/^SIMFB_RING=/{s/^SIMFB_RING=//;p;q;}' "$device_state/sim.env")
      ring=${ring#/Volumes/SystemRoot}
      if [[ "$ring" == /* ]]; then
        export SIMFB_RING_LINUX="$ring" SIMVIEW_FOLLOW=0
      fi
    fi
    "$X86SIM_LAUNCHER" x86sim --phone "$SIMULATOR_DEVICE" view &
    viewer=$!
    # x86Sim's app-frame check only accepts mostly white screens.
    if "$X86SIM_LAUNCHER" x86sim --phone "$SIMULATOR_DEVICE" wait home 1800 &&
       "$X86SIM_LAUNCHER" x86sim --phone "$SIMULATOR_DEVICE" launch "$SIMULATOR_APP"; then
      printf 'SIMUWEB_IOS_APP_LAUNCHED %s\n' "$SIMULATOR_APP"
    fi
    wait "$viewer"
    ;;
  *)
    printf 'Run this script with install inside the Linux guest.\n' >&2
    exit 2
    ;;
esac
