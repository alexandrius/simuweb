# Browser-native iOS Simulator lab

## x86Sim compatibility environment

In the prepared workspace, start the verified iOS Simulator checkpoint with
`npm run sim`. The command starts a local server, opens a Chromium app window,
and loads the disk and settings automatically. Close the window or press
**Ctrl+C** to stop. If Chromium is missing, run `npx playwright install chromium`
once.

The launcher prefers `ios-simulator-27.2-multicore.qcow2` in `.simuweb-x86`.
Its `simuweb-multicore` checkpoint runs four guest CPUs on separate
WebAssembly threads. The fallback is the paced `simuweb-launch` checkpoint in
`ios-simulator-27.2-slim.qcow2` or the original image. Use `du -h` on the
selected image to check its disk usage, which can be lower than its reported
file size.

Open **iOS path → Open web Simulator lab → Open x86 Linux host** to select a
standalone x86-64 Linux QCOW2 or raw disk. The page runs QEMU in a WebAssembly
worker and draws its virtual VGA output on the canvas. Pointer input goes to the
virtual USB tablet. The browser reads the selected disk on demand and keeps
writes in memory for the session.

Build the x86 runtime with the repository's existing Emscripten memory64
toolchain.

```sh
bash scripts/build-simulator-x86-wasm.sh
npm run dev -- --host 127.0.0.1 --port 5174
node test/simulator-x86.mjs /path/to/ubuntu-amd64.qcow2
```

To prepare a simulator guest, install x86Sim in Ubuntu 24.04 amd64, fetch an
Apple simulator runtime from inside the guest, and create an iPhone device.
The guest needs Xorg, a window manager, GTK 4 with Python bindings, and Mesa's
software Vulkan implementation. Keep the x86Sim data path and device name short
enough for the simulator's Unix-domain touch socket.

The viewer needs `SIMFB_RING_LINUX` pointing to the named device's live frame
ring. The guest setup reads the path from the device's `sim.env` and strips its
`/Volumes/SystemRoot` prefix before starting the Linux viewer.

After upgrading x86Sim in system mode, run the release's Setup to install the
matching Darling build. Build the shared translation image for the device
before booting it. The build summary reports the translated block count.

```sh
/path/to/AppRun aot --device device-name build
```

If x86Sim 0.7.2 reports `shared code cache full`, give the affected process
its own translation cache. Add these entries to the guest user's
`~/.cache/x86sim/a64-penv` to apply them on the next launch of each process.

```text
SpringBoard X86SIM_A64_AOT=0 X86SIM_A64_CODECACHE_MB=512
SimuWebTouch X86SIM_A64_AOT=0 X86SIM_A64_CODECACHE_MB=512
```

Use the x86Sim CLI to install an ARM64 iOS Simulator `.app` bundle.
`bash scripts/build-simulator-touch.sh` builds the repository's UIKit test
fixture with Xcode's iOS Simulator SDK.

Run the following inside the Linux guest as the simulator user after installing
the app. This enables a local Xorg session that opens the simulator and launches
the configured app on boot.

```sh
bash simulator-x86-guest.sh install /path/to/AppRun device-name app.bundle.id
```

After shutdown, flatten the guest disk to a standalone QCOW2 before choosing it
in the browser. A prepared disk stays local and is selected through the file
picker. The browser VM runs offline.

To save a running session, use the same QEMU version and machine settings as
the browser guest. In particular, use a `pc` machine with the `max` CPU, a
VirtIO block disk, standard VGA, `qemu-xhci` with a `usb-tablet`, and no network
adapter. Initial device setup and migration can take tens of minutes on an
emulated x86-64 host. Run `savevm simuweb-ready` in QEMU's monitor once the app
or its Home screen icon is visible.
In the browser, match the saved VM's RAM and CPU count and select **Resume
SimuWeb snapshot**. Enter the tag in **Snapshot name** if you saved a checkpoint
under a different name. Set `SIMUWEB_X86_SNAPSHOT` to pass that tag to the
browser regression.

Select **Pace guest clock** to advance virtual time according to executed guest
instructions and preserve the checkpoint's clock when resuming it. Pass
`--paced` to test that mode.

If the source VM has a VirtIO Ethernet device, detach its network backend in
QEMU's monitor before saving. Select **Disconnected Ethernet device** in the
browser to match the saved hardware. The virtual Ethernet card has no path to
the host network.

The touch regression expects an 8 GiB, four-vCPU image with the UIKit fixture.
The prepared `simuweb-launch` checkpoint opens with the fixture on screen and
uses the disconnected Ethernet device and paced guest clock settings.
The `simuweb-ready` checkpoint restores Home. In the current test image, use
`simuweb-launch` for the interactive demo because a cold launch from Home can
stall while UIKit waits for SpringBoard to provide its initialization context.

**Verified browser run (2026-12-07):**

```sh
SIMUWEB_X86_SNAPSHOT=simuweb-launch SIMUWEB_X86_PACED=1 \
  bash scripts/verify-x86-sim.sh .simuweb-x86/ios-simulator-27.2-slim.qcow2
```

`scripts/verify-x86-sim.sh` starts the static server, resumes the checkpoint
in headless Chromium, clicks the app canvas, and waits for the post-tap green
frame. Result:

```text
Chromium resumed the saved x86-64 Linux VM.
The UIKit app updated in 148.4 s after the browser click.
```

The screenshot is `artifacts/x86-sim-working.png` (952×597): the iOS device
shell with the green "touch received" app and the x86Sim window. The 148.4 s
is the **paced** guest clock plus x86 TCG on this Mac; the serial log records
`simview: 2 of 3 frames drawn in 55.7 s (peak 1 s: 1 fps)`. The multicore
checkpoint resumes faster, but the headless touch test crashed after the tap
(`page.waitForFunction: Target crashed`), so `simuweb-launch` is the verified
interactive target.


For `simuweb-multicore`, leave **Pace guest clock** off and omit `--paced` from
the touch regression. The test reports the time from the browser click to the
visible UIKit update.

Set `SIMUWEB_FRAME_PROBE=1` when building the UIKit fixture to add an animated
frame counter. Save a checkpoint while it is visible and run
`node test/simulator-frame-rate.mjs /path/to/probe.qcow2 snapshot-name` to count
visible frame changes over 30 seconds after a one-minute warm-up.

```sh
SIMUWEB_X86_SNAPSHOT=simuweb-launch \
  node test/simulator-x86.mjs /path/to/simulator.qcow2 --touch --snapshot --ethernet --paced
```

For a snapshot that starts at Home, set `SIMUWEB_X86_APP_ICON` to the app icon's
comma-separated canvas coordinates, each between `0` and `1`. The test clicks
the icon before checking the app's response to a tap.

Agent Sim provides a reference for installing and controlling x86Sim in Linux.
x86Sim supplies the ARM64 translator, Darwin services, and simulator display.
[Agent Sim setup](https://github.com/Developing-Gamer/agent-sim/blob/main/scripts/setup-vm.sh) ·
[Agent Sim launch settings](https://github.com/Developing-Gamer/agent-sim/blob/main/scripts/phone.sh) ·
[x86Sim architecture](https://github.com/x86sim/x86sim/blob/main/docs/ARCHITECTURE.md)

## Freestanding ARM64 executable

Open **iOS path → Open web Simulator lab** in SimuWeb and select **Run sample**.
The page loads a bundled ARM64 Mach-O executable marked for iOS Simulator. A
worker maps its segments, starts the existing QEMU/WebAssembly runtime, and
executes the program at ARM EL0. A small EL1 monitor handles Darwin `write` and
`exit`. The sample checks stdout, stderr, and errno through the real ARM
`svc #0x80` instruction before reporting exit status zero.

The lab uses static files and the local `ios-qemu` runtime. Use the normal
SimuWeb web server with cross-origin isolation enabled.

```sh
npm run dev -- --host 127.0.0.1 --port 5174
```

To regenerate the bundled sample and monitor, use Xcode’s iOS Simulator SDK
and the LLVM tools already used by the ARM64 fixtures.

```sh
bash scripts/build-simulator-lab.sh
node test/simulator-lab.mjs
```

