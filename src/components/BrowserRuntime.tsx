import { useCallback, useEffect, useRef, useState } from 'react'
import { PowerGlyph } from './Icons'

type Phase = 'idle' | 'booting' | 'running' | 'done' | 'error'

interface Metrics {
  frames?: number
  distinct?: number
  sec?: number
  fps?: number
  tapMs?: number
  clickMs?: number
  seq?: number
}

const FRAME_SRC = '/unkernel-loop.html?embed=1'

export function BrowserRuntime() {
  const [phase, setPhase] = useState<Phase>('booting')
  const [status, setStatus] = useState('Booting…')
  const [error, setError] = useState<string | null>(null)
  const [log, setLog] = useState('')
  const [metrics, setMetrics] = useState<Metrics>({})

  const iframeRef = useRef<HTMLIFrameElement>(null)
  const logRef = useRef<HTMLPreElement>(null)
  const phaseRef = useRef<Phase>('booting')
  const seqShown = useRef(-1)

  const setPhaseSafe = useCallback((next: Phase) => {
    phaseRef.current = next
    setPhase(next)
  }, [])

  const boot = useCallback(() => {
    const frame = iframeRef.current
    if (!frame) return
    setError(null)
    setLog('')
    setMetrics({})
    setStatus('Booting…')
    setPhaseSafe('booting')
    frame.src = `${FRAME_SRC}&t=${Date.now()}`
  }, [setPhaseSafe])

  const tap = useCallback(() => {
    if (phaseRef.current !== 'running') return
    const w = iframeRef.current?.contentWindow as any
    w?.__frame?.tap?.()
  }, [])

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [log])

  useEffect(() => {
    const timer = window.setInterval(() => {
      const w = iframeRef.current?.contentWindow as any
      const st = w?.__l
      if (!st) return
      const text: string = st.text || ''
      if (text) setLog(text.slice(-16000))
      if (st.ringSeq && st.ringSeq !== seqShown.current) {
        seqShown.current = st.ringSeq
        setMetrics((prev) => ({ ...prev, seq: st.ringSeq }))
      }

      if (st.error && phaseRef.current !== 'error') {
        setError(String(st.error))
        setStatus('Run failed')
        setPhaseSafe('error')
        return
      }

      if (phaseRef.current === 'booting' && (st.loopStarted || text.includes('SIMUWEB_FRAME'))) {
        setStatus('Running 30 s…')
        setPhaseSafe('running')
      }

      const ring = /\[ring magic=SFBR [^\]]*seq=(\d+)\]/.exec(text)
      if (ring) {
        const n = Number(ring[1])
        if (n !== seqShown.current) {
          seqShown.current = n
          setMetrics((prev) => ({ ...prev, seq: n }))
        }
      }

      if (phaseRef.current !== 'done' && text.includes('BROWSER_LOOP_DONE')) {
        const m = /SIMUWEB_FPS frames=(\d+) distinct=(\d+) sec=([\d.]+) fps=([\d.]+) tap_ms=([\d.-]+)/.exec(text)
        const c = /\[browser tap click->frame ([\d.]+) ms/.exec(text)
        setMetrics({
          frames: m ? Number(m[1]) : undefined,
          distinct: m ? Number(m[2]) : undefined,
          sec: m ? Number(m[3]) : undefined,
          fps: m ? Number(m[4]) : undefined,
          tapMs: m ? Number(m[5]) : undefined,
          clickMs: c ? Number(c[1]) : undefined,
          seq: seqShown.current >= 0 ? seqShown.current : undefined,
        })
        setStatus('Complete')
        setPhaseSafe('done')
      }
    }, 300)
    return () => window.clearInterval(timer)
  }, [setPhaseSafe])

  const badge = phase === 'error' ? 'is-bad' : phase === 'running' ? 'is-warn' : 'is-ok'
  const showOverlay = phase === 'booting' || phase === 'error'

  return (
    <main className="layout browser-layout">
      <section className="stage panel browser-stage" aria-labelledby="browser-title">
        <header className="stage-head">
          <div>
            <div className="stage-eyebrow">Simulator runtime</div>
            <div className="stage-title">
              Browser UIKit
              <span className="stage-tag">arm64 · WASM · fixture</span>
            </div>
          </div>
          <div className="stage-meta">
            <span className="live-dot" data-live={phase === 'running'} />
            <span>{status}</span>
            <span className="stage-meta-sep">·</span>
            <span>160 × 240</span>
          </div>
        </header>

        <div className="stage-body browser-stage-body">
          <div className="browser-device">
            <div className="browser-notch" aria-hidden />
            <iframe
              ref={iframeRef}
              src={FRAME_SRC}
              className="browser-iframe"
              title="SimuWeb UIKit framebuffer"
            />
            <div className="browser-home" aria-hidden />
            {showOverlay && (
              <div className={`browser-overlay ${phase === 'error' ? 'is-error' : ''}`}>
                <div className="boot-mark">
                  <PowerGlyph />
                </div>
                <div className="browser-overlay-title">
                  {phase === 'error' ? 'Run failed' : 'Booting…'}
                </div>
                <div className="browser-overlay-sub">
                  {phase === 'error'
                    ? error || 'The runtime could not start.'
                    : 'Starting Linux, Darling and the iOS runtime…'}
                </div>
                {phase === 'error' && (
                  <button type="button" className="btn btn-primary" onClick={boot}>
                    Retry
                  </button>
                )}
                {phase === 'booting' && <div className="browser-spinner" aria-hidden />}
              </div>
            )}
          </div>
        </div>
      </section>

      <aside className="sidebar">
        <section className="panel">
          <header className="panel-head">
            <h2 id="browser-title">Runtime</h2>
            <span className={`mini-badge ${badge}`}>{status}</span>
          </header>

          <div className="browser-actions">
            <button type="button" className="btn btn-primary" onClick={boot}>
              Boot runtime
            </button>
            <button type="button" className="btn" onClick={boot} disabled={phase === 'booting'}>
              Run 30 s
            </button>
            <button
              type="button"
              className="btn"
              onClick={tap}
              disabled={phase !== 'running'}
            >
              Tap
            </button>
          </div>

          <dl className="browser-metrics">
            <div><dt>FPS</dt><dd>{metrics.fps?.toFixed(1) ?? '—'}</dd></div>
            <div><dt>Frames</dt><dd>{metrics.frames ?? '—'}</dd></div>
            <div><dt>Distinct</dt><dd>{metrics.distinct ?? '—'}</dd></div>
            <div><dt>Seconds</dt><dd>{metrics.sec?.toFixed(1) ?? '—'}</dd></div>
            <div><dt>Tap (fixture)</dt><dd>{metrics.tapMs !== undefined && metrics.tapMs >= 0 ? `${metrics.tapMs.toFixed(1)} ms` : '—'}</dd></div>
            <div><dt>Ring seq</dt><dd>{metrics.seq ?? '—'}</dd></div>
          </dl>

          <p className="panel-footnote">
            The runtime boots automatically. Press Tap while the 30 s loop is
            running. This is the SimuWeb UIKit fixture; the live SpringBoard
            window is still experimental. Everything stays local and offline.
          </p>
        </section>

        <section className="panel browser-log-panel">
          <header className="panel-head">
            <h2>Runtime log</h2>
            <span className="mini-badge is-neutral">{log ? `${log.split('\n').length} lines` : 'empty'}</span>
          </header>
          <pre ref={logRef} className="browser-log">{log || 'Waiting for boot…'}</pre>
        </section>
      </aside>
    </main>
  )
}
