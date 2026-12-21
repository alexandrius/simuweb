import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Ref } from 'react'
import type { QemuPhase } from '../lib/qemu'
import {
  BatteryIcon,
  PowerGlyph,
  SignalIcon,
  TerminalIcon,
  WifiIcon,
} from './Icons'

const SCREEN_W = 393
const SCREEN_H = 852
const FRAME_PAD = 19
const DEVICE_W = SCREEN_W + FRAME_PAD * 2
const DEVICE_H = SCREEN_H + FRAME_PAD * 2

interface DeviceShellProps {
  stageRef: Ref<HTMLElement>
  hostRef: Ref<HTMLDivElement>
  phase: QemuPhase
  detail: string
  progress: number | null
  hasOutput: boolean
  shellReady: boolean
  bootMs: number | null
  error: string | null
  onReboot: () => void
  onFocus: () => void
}

export function DeviceShell({
  stageRef,
  hostRef,
  phase,
  detail,
  progress,
  hasOutput,
  shellReady,
  bootMs,
  error,
  onReboot,
  onFocus,
}: DeviceShellProps) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(0.86)
  const [clock, setClock] = useState(() => formatClock())
  const [hintVisible, setHintVisible] = useState(false)

  useLayoutEffect(() => {
    const body = bodyRef.current
    if (!body) return

    const measure = () => {
      const rect = body.getBoundingClientRect()
      const next = Math.min(
        1,
        Math.max(0.38, (rect.width - 40) / DEVICE_W),
        Math.max(0.38, (rect.height - 20) / DEVICE_H),
      )
      setScale(next)
    }

    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const timer = window.setInterval(() => setClock(formatClock()), 20_000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    if (!shellReady) {
      setHintVisible(false)
      return
    }
    setHintVisible(true)
    const timer = window.setTimeout(() => setHintVisible(false), 12_000)
    return () => window.clearTimeout(timer)
  }, [shellReady])

  const overlayHidden = hasOutput && phase !== 'error'

  return (
    <section className="stage panel" ref={stageRef}>
      <header className="stage-head">
        <div>
          <div className="stage-eyebrow">Virtual device</div>
          <div className="stage-title">
            iPhone-class shell
            <span className="stage-tag">AArch64 guest</span>
          </div>
        </div>
        <div className="stage-meta">
          <span className="live-dot" data-live={phase === 'running'} />
          <span>{phase === 'running' ? 'Running' : phase === 'error' ? 'Error' : 'Booting'}</span>
          <span className="stage-meta-sep">·</span>
          <span>393 × 852</span>
        </div>
      </header>

      <div className="stage-body" ref={bodyRef}>
        <div
          className="device-viewport"
          style={{ width: DEVICE_W * scale, height: DEVICE_H * scale }}
        >
          <div
            className="device"
            style={{ transform: `scale(${scale})`, transformOrigin: 'top left' }}
          >
            <div className="device-button mute" aria-hidden />
            <div className="device-button volume-up" aria-hidden />
            <div className="device-button volume-down" aria-hidden />
            <div className="device-button power" aria-hidden />

            <div className="device-bezel">
              <div className="device-screen">
                <div className="status-bar">
                  <span className="status-time">{clock}</span>
                  <span className="status-right">
                    <SignalIcon />
                    <WifiIcon />
                    <BatteryIcon />
                  </span>
                </div>

                <div
                  className="terminal-host"
                  ref={hostRef}
                  onClick={onFocus}
                  onKeyDown={() => setHintVisible(false)}
                  role="application"
                  aria-label="QEMU guest serial console"
                />

                <div className="dynamic-island">
                  <span className="island-camera" />
                </div>

                <div className="device-reflection" aria-hidden />
                <div className="home-indicator" aria-hidden />

                {hintVisible && (
                  <button
                    type="button"
                    className="tap-hint"
                    onClick={() => {
                      onFocus()
                      setHintVisible(false)
                    }}
                  >
                    <TerminalIcon width={13} height={13} />
                    Tap to type · try <code>uname -a</code>
                  </button>
                )}

                <BootOverlay
                  hidden={overlayHidden}
                  phase={phase}
                  detail={detail}
                  progress={progress}
                  bootMs={bootMs}
                  error={error}
                  onReboot={onReboot}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

function BootOverlay({
  hidden,
  phase,
  detail,
  progress,
  bootMs,
  error,
  onReboot,
}: {
  hidden: boolean
  phase: QemuPhase
  detail: string
  progress: number | null
  bootMs: number | null
  error: string | null
  onReboot: () => void
}) {
  const failed = phase === 'error'
  const pct = progress === null ? null : Math.round(Math.min(1, Math.max(0, progress)) * 100)

  return (
    <div className={`boot-overlay ${hidden ? 'is-hidden' : ''} ${failed ? 'is-error' : ''}`}>
      <div className="boot-glow" aria-hidden />
      <div className="boot-mark">
        <PowerGlyph />
      </div>
      <div className="boot-title">{failed ? 'Boot failed' : 'SimuWeb'}</div>
      <div className="boot-subtitle">QEMU · AArch64 · WebAssembly</div>

      {failed ? (
        <>
          <p className="boot-error">{error ?? 'The emulator could not start.'}</p>
          <button type="button" className="boot-retry" onClick={onReboot}>
            Reload and retry
          </button>
          <p className="boot-footnote">
            Check the browser console and <code>docs/ARCHITECTURE.md</code> for the isolation
            requirements.
          </p>
        </>
      ) : (
        <>
          <div className={`boot-progress ${pct === null ? 'is-indeterminate' : ''}`}>
            <span style={pct === null ? undefined : { width: `${pct}%` }} />
          </div>
          <div className="boot-status">
            <span className="boot-status-dot" />
            <span>{detail}</span>
            {pct !== null && <span className="boot-status-pct">{pct}%</span>}
          </div>
          <div className="boot-meta">
            <span className="boot-chip">
              <span className="boot-chip-dot" />
              Stage 1 · Linux guest
            </span>
            {bootMs !== null && <span>{formatSeconds(bootMs)} to first output</span>}
          </div>
        </>
      )}
    </div>
  )
}

function formatClock(): string {
  return new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}
