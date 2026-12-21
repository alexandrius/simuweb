import { useEffect, useRef } from 'react'
import type { SessionEvent } from '../lib/useQemuSession'

export function EventLog({ events }: { events: SessionEvent[] }) {
  const listRef = useRef<HTMLOListElement>(null)

  useEffect(() => {
    const list = listRef.current
    if (!list) return
    list.scrollTop = list.scrollHeight
  }, [events])

  return (
    <section className="panel log-panel" aria-labelledby="log-title">
      <header className="panel-head">
        <h2 id="log-title">Boot timeline</h2>
        <span className="mini-badge is-neutral">{events.length} events</span>
      </header>

      {events.length === 0 ? (
        <p className="log-empty">Waiting for the runtime…</p>
      ) : (
        <ol className="log-list" ref={listRef}>
          {events.map((event) => (
            <li key={event.id} className={`log-row is-${event.tone}`}>
              <span className="log-time">{formatElapsed(event.elapsedMs)}</span>
              <span className="log-dot" aria-hidden />
              <span className="log-label">{event.label}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}

function formatElapsed(ms: number): string {
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}m${String(Math.floor(seconds % 60)).padStart(2, '0')}s`
}
