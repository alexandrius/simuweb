import { useEffect, useState } from 'react'
import type { QemuPhase } from '../lib/qemu'
import {
  CopyIcon,
  DownloadIcon,
  ExpandIcon,
  PowerIcon,
  TerminalIcon,
} from './Icons'

interface SessionPanelProps {
  phase: QemuPhase
  detail: string
  progress: number | null
  bootMs: number | null
  shellReady: boolean
  grid: string | null
  startedAt: number
  getLogText: () => string
  sendCommand: (command: string) => void
  sendInterrupt: () => void
  onReboot: () => void
  onFullscreen: () => void
}

const QUICK_COMMANDS = ['uname -a', 'cat /proc/cpuinfo', 'free -h', 'dmesg | tail']

export function SessionPanel({
  phase,
  detail,
  progress,
  bootMs,
  shellReady,
  grid,
  startedAt,
  getLogText,
  sendCommand,
  sendInterrupt,
  onReboot,
  onFullscreen,
}: SessionPanelProps) {
  const [now, setNow] = useState(() => Date.now())
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (bootMs !== null) return
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [bootMs])

  const elapsed = bootMs ?? Math.max(0, now - startedAt)
  const pct = progress === null ? null : Math.round(Math.min(1, Math.max(0, progress)) * 100)
  const status = statusLabel(phase, shellReady)

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(getLogText())
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      setCopied(false)
    }
  }

  const handleDownload = () => {
    const blob = new Blob([getLogText()], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = 'simuweb-serial.log'
    anchor.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  return (
    <section
      className="panel session-panel"
      aria-labelledby="session-title"
      data-phase={phase}
      data-shell-ready={shellReady ? 'true' : 'false'}
    >
      <header className="panel-head">
        <h2 id="session-title">Session</h2>
        <span className={`status-pill status-${phase}`}>
          <span className="status-dot" />
          {status}
        </span>
      </header>

      <div className="session-hero">
        <div>
          <div className="session-state">{status}</div>
          <div className="session-detail">{detail}</div>
        </div>
        <div className="session-clock">
          <span className="session-clock-value">{formatDuration(elapsed)}</span>
          <span className="session-clock-label">{bootMs !== null ? 'boot' : 'elapsed'}</span>
        </div>
      </div>

      <div className={`progress ${pct === null ? 'is-indeterminate' : ''}`} aria-hidden>
        <span style={pct === null ? undefined : { width: `${pct}%` }} />
      </div>

      <dl className="spec-list">
        <div>
          <dt>Machine</dt>
          <dd>raspi3ap</dd>
        </div>
        <div>
          <dt>Guest</dt>
          <dd>Linux 6.1 · arm64</dd>
        </div>
        <div>
          <dt>CPU</dt>
          <dd>4 vCPU · TCG</dd>
        </div>
        <div>
          <dt>Memory</dt>
          <dd>512 MB</dd>
        </div>
        <div>
          <dt>Console</dt>
          <dd>ttyAMA0 · pty</dd>
        </div>
        <div>
          <dt>Grid</dt>
          <dd>{grid ?? '—'} cells</dd>
        </div>
      </dl>

      <div className="quick-block">
        <div className="quick-head">
          <span>Try it</span>
          <span className="quick-hint">{shellReady ? 'sends to guest' : 'waiting for shell'}</span>
        </div>
        <div className="quick-grid">
          {QUICK_COMMANDS.map((command) => (
            <button
              key={command}
              type="button"
              className="chip"
              disabled={!shellReady}
              onClick={() => sendCommand(command)}
            >
              {command}
            </button>
          ))}
          <button
            type="button"
            className="chip chip-interrupt"
            disabled={!shellReady}
            onClick={sendInterrupt}
            title="Send Ctrl-C"
          >
            <TerminalIcon width={12} height={12} />
            Ctrl-C
          </button>
        </div>
      </div>

      <div className="action-row">
        <button type="button" className="btn btn-primary" onClick={onReboot} title="Reload a fresh session">
          <PowerIcon width={14} height={14} />
          Reboot
        </button>
        <button type="button" className="btn btn-icon" onClick={onFullscreen} title="Fullscreen device">
          <ExpandIcon width={15} height={15} />
          <span className="sr-only">Fullscreen</span>
        </button>
        <button type="button" className="btn btn-icon" onClick={handleCopy} title="Copy serial log">
          <CopyIcon width={15} height={15} />
          <span className="sr-only">Copy log</span>
        </button>
        <button type="button" className="btn btn-icon" onClick={handleDownload} title="Download serial log">
          <DownloadIcon width={15} height={15} />
          <span className="sr-only">Download log</span>
        </button>
      </div>
      <div className={`copy-note ${copied ? 'is-visible' : ''}`}>Serial log copied</div>
    </section>
  )
}

function statusLabel(phase: QemuPhase, shellReady: boolean): string {
  switch (phase) {
    case 'cold':
      return 'Cold'
    case 'loading':
      return 'Loading'
    case 'starting':
      return 'Starting'
    case 'running':
      return shellReady ? 'Running' : 'Booting'
    case 'error':
      return 'Error'
  }
}

function formatDuration(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.floor((ms % 60_000) / 1000)
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`
}
