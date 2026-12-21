import { useCallback, useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import {
  bootQemu,
  IsolationError,
  type EventTone,
  type QemuPhase,
} from './qemu'

export interface SessionEvent {
  id: number
  at: number
  elapsedMs: number
  label: string
  tone: EventTone
}

const TERMINAL_THEME = {
  background: '#000000',
  foreground: '#dfe7ee',
  cursor: '#8ef0b0',
  cursorAccent: '#000000',
  selectionBackground: 'rgba(142, 240, 176, 0.24)',
  black: '#0b0d10',
  red: '#ff7b72',
  green: '#8ef0b0',
  yellow: '#e3b341',
  blue: '#79c0ff',
  magenta: '#d2a8ff',
  cyan: '#56d4dd',
  white: '#dfe7ee',
  brightBlack: '#6e7681',
  brightRed: '#ffa198',
  brightGreen: '#b3f6c8',
  brightYellow: '#f2cc60',
  brightBlue: '#a5d6ff',
  brightMagenta: '#e2c5ff',
  brightCyan: '#9aeaf0',
  brightWhite: '#ffffff',
}

export function useQemuSession() {
  const hostRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const teardownRef = useRef<(() => void) | null>(null)
  const eventId = useRef(0)
  const seenEvents = useRef(new Set<string>())
  const mountedAt = useRef(Date.now())
  const bootStartedAt = useRef(performance.now())

  const [phase, setPhase] = useState<QemuPhase>('cold')
  const [detail, setDetail] = useState('Waiting for power')
  const [progress, setProgress] = useState<number | null>(null)
  const [events, setEvents] = useState<SessionEvent[]>([])
  const [error, setError] = useState<string | null>(null)
  const [bootMs, setBootMs] = useState<number | null>(null)
  const [hasOutput, setHasOutput] = useState(false)
  const [shellReady, setShellReady] = useState(false)
  const [grid, setGrid] = useState<string | null>(null)

  const addEvent = useCallback((label: string, tone: EventTone = 'info') => {
    if (seenEvents.current.has(label)) return
    seenEvents.current.add(label)
    const at = Date.now()
    setEvents((prev) => [
      ...prev.slice(-24),
      {
        id: ++eventId.current,
        at,
        elapsedMs: performance.now() - bootStartedAt.current,
        label,
        tone,
      },
    ])
  }, [])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const term = new Terminal({
      fontFamily:
        '"SF Mono", "JetBrains Mono", ui-monospace, "Cascadia Mono", Menlo, Consolas, monospace',
      fontSize: 11,
      lineHeight: 1.2,
      letterSpacing: 0,
      scrollback: 3000,
      cursorBlink: true,
      cursorStyle: 'bar',
      convertEol: false,
      allowTransparency: false,
      macOptionIsMeta: true,
      theme: TERMINAL_THEME,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    term.onResize(({ cols, rows }) => setGrid(`${cols} × ${rows}`))
    fit.fit()
    setGrid(`${term.cols} × ${term.rows}`)
    term.focus()
    terminalRef.current = term

    const refit = new ResizeObserver(() => fit.fit())
    refit.observe(host)

    let disposed = false
    const timer = window.setTimeout(() => {
      bootQemu(term, {
        onPhase: (nextPhase, nextDetail) => {
          setPhase(nextPhase)
          setDetail(nextDetail)
        },
        onProgress: (fraction) => setProgress(fraction),
        onEvent: ({ label, tone }) => addEvent(label, tone ?? 'info'),
        onFirstOutput: (elapsedMs) => {
          setHasOutput(true)
          setBootMs((current) => current ?? elapsedMs)
          addEvent('First serial output', 'ok')
        },
        onShellReady: (elapsedMs) => {
          setShellReady(true)
          setBootMs(elapsedMs)
          setPhase('running')
          setDetail('Interactive shell')
        },
        onError: (message) => {
          setError(message)
          setPhase('error')
          setDetail('Runtime error')
          addEvent('Runtime error', 'error')
        },
      })
        .then((teardown) => {
          if (disposed) teardown()
          else teardownRef.current = teardown
        })
        .catch((reason: unknown) => {
          const message =
            reason instanceof IsolationError
              ? 'This page is not cross-origin isolated. Serve it with COOP/COEP headers.'
              : reason instanceof Error
                ? reason.message
                : String(reason)
          setError(message)
          setPhase('error')
          setDetail('Could not start QEMU')
          addEvent('Boot failed', 'error')
          console.error('[simuweb] boot failed', reason)
        })
    }, 60)

    return () => {
      disposed = true
      window.clearTimeout(timer)
      refit.disconnect()
      teardownRef.current?.()
      teardownRef.current = null
      terminalRef.current = null
      term.dispose()
    }
  }, [addEvent])

  const sendCommand = useCallback(
    (command: string) => {
      const term = terminalRef.current
      if (!term || !shellReady) return
      term.focus()
      term.input(`${command}\r`)
    },
    [shellReady],
  )

  const sendInterrupt = useCallback(() => {
    terminalRef.current?.focus()
    terminalRef.current?.input('\x03')
  }, [])

  const focusTerminal = useCallback(() => terminalRef.current?.focus(), [])

  const getLogText = useCallback(() => {
    const term = terminalRef.current
    if (!term) return ''
    const buffer = term.buffer.active
    const lines: string[] = []
    for (let i = 0; i < buffer.length; i += 1) {
      lines.push(buffer.getLine(i)?.translateToString(true) ?? '')
    }
    return `${lines.join('\n').replace(/\n+$/, '')}\n`
  }, [])

  const reboot = useCallback(() => window.location.reload(), [])

  return {
    hostRef,
    phase,
    detail,
    progress,
    events,
    error,
    bootMs,
    hasOutput,
    shellReady,
    grid,
    startedAt: mountedAt.current,
    sendCommand,
    sendInterrupt,
    focusTerminal,
    getLogText,
    reboot,
  }
}
