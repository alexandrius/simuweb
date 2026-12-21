import { useRef, useState } from 'react'
import { BrowserRuntime } from './components/BrowserRuntime'
import { DeviceShell } from './components/DeviceShell'
import { DocsModal } from './components/DocsModal'
import { EventLog } from './components/EventLog'
import { IosPanel } from './components/IosPanel'
import { RuntimePanel } from './components/RuntimePanel'
import { SessionPanel } from './components/SessionPanel'
import { CpuIcon, PowerGlyph, ShieldIcon, TerminalIcon } from './components/Icons'
import { wasmThreadsSupported } from './lib/qemu'
import { useQemuSession } from './lib/useQemuSession'

export function App() {
  const [docsOpen, setDocsOpen] = useState(false)
  const [view, setView] = useState<'simulator' | 'browser'>(() => {
    if (typeof window === 'undefined') return 'simulator'
    const q = new URLSearchParams(window.location.search)
    return q.get('view') === 'browser' || window.location.hash === '#browser' ? 'browser' : 'simulator'
  })
  const isolated =
    typeof window !== 'undefined' &&
    window.crossOriginIsolated &&
    typeof SharedArrayBuffer !== 'undefined' &&
    wasmThreadsSupported()

  return (
    <div className="app">
      <div className="bg-glow" aria-hidden />
      <div className="bg-grid" aria-hidden />

      <Topbar isolated={isolated} view={view} onView={setView} onOpenDocs={() => setDocsOpen(true)} />

      {view === 'browser' ? (
        <BrowserRuntime />
      ) : isolated ? (
        <Simulator onOpenDocs={() => setDocsOpen(true)} />
      ) : (
        <IsolationGate />
      )}

      <footer className="footer">
        <div className="footer-left">
          <span className="footer-dot" />
          {view === 'browser' ? 'Browser UIKit · unkernel WASM · offline' : 'Stage 1 · QEMU/WASM runtime'}
        </div>
        <div className="footer-right">
          {view === 'browser'
            ? 'Debian + Darling + the arm64 iOS runtime run locally.'
            : 'Bundled guest is Linux, not iOS.'}{' '}
          <button type="button" className="link-button" onClick={() => setDocsOpen(true)}>
            docs
          </button>
          .
        </div>
      </footer>

      <DocsModal open={docsOpen} onClose={() => setDocsOpen(false)} />
    </div>
  )
}

function Simulator({ onOpenDocs }: { onOpenDocs: () => void }) {
  const session = useQemuSession()
  const stageRef = useRef<HTMLElement>(null)

  const handleFullscreen = () => {
    const element = stageRef.current
    if (!element) return
    if (document.fullscreenElement) {
      void document.exitFullscreen()
      return
    }
    element.requestFullscreen?.().catch(() => {
      /* Safari on iPhone does not support element fullscreen. */
    })
  }

  return (
    <main className="layout">
      <DeviceShell
        stageRef={stageRef}
        hostRef={session.hostRef}
        phase={session.phase}
        detail={session.detail}
        progress={session.progress}
        hasOutput={session.hasOutput}
        shellReady={session.shellReady}
        bootMs={session.bootMs}
        error={session.error}
        onReboot={session.reboot}
        onFocus={session.focusTerminal}
      />

      <aside className="sidebar">
        <SessionPanel
          phase={session.phase}
          detail={session.detail}
          progress={session.progress}
          bootMs={session.bootMs}
          shellReady={session.shellReady}
          grid={session.grid}
          startedAt={session.startedAt}
          getLogText={session.getLogText}
          sendCommand={session.sendCommand}
          sendInterrupt={session.sendInterrupt}
          onReboot={session.reboot}
          onFullscreen={handleFullscreen}
        />
        <RuntimePanel />
        <IosPanel onOpenDocs={onOpenDocs} />
        <EventLog events={session.events} />
      </aside>
    </main>
  )
}

function Topbar({
  isolated,
  view,
  onView,
  onOpenDocs,
}: {
  isolated: boolean
  view: 'simulator' | 'browser'
  onView: (view: 'simulator' | 'browser') => void
  onOpenDocs: () => void
}) {
  return (
    <header className="topbar">
      <div className="brand">
        <span className="brand-mark" aria-hidden>
          <PowerGlyph />
        </span>
        <span className="brand-name">SimuWeb</span>
        <span className="brand-badge">LAB</span>
      </div>

      <nav className="view-tabs" aria-label="Runtime view">
        <button type="button" className={view === 'simulator' ? 'is-active' : ''} onClick={() => onView('simulator')}>
          QEMU Lab
        </button>
        <button type="button" className={view === 'browser' ? 'is-active' : ''} onClick={() => onView('browser')}>
          Browser UIKit
        </button>
      </nav>

      <div className="topbar-right">
        <span className="top-pill top-pill-qemu">
          <CpuIcon width={13} height={13} />
          QEMU · WASM
        </span>
        <span className={`top-pill ${isolated ? 'is-ok' : 'is-warn'}`}>
          <ShieldIcon width={13} height={13} />
          {isolated ? 'Isolated' : 'Not isolated'}
        </span>
        <button type="button" className="top-link" onClick={onOpenDocs}>
          <TerminalIcon width={13} height={13} />
          Docs
        </button>
      </div>
    </header>
  )
}

function IsolationGate() {
  return (
    <main className="gate">
      <div className="gate-card">
        <div className="gate-mark">
          <PowerGlyph />
        </div>
        <h1>Cross-origin isolation required</h1>
        <p className="gate-lead">
          QEMU&apos;s threaded TCG shares memory between the UI and its WebAssembly workers. Browsers
          only allow that on a cross-origin isolated page.
        </p>
        <pre className="gate-code">
          <span>Cross-Origin-Opener-Policy</span>: same-origin{'\n'}
          <span>Cross-Origin-Embedder-Policy</span>: require-corp
        </pre>
        <p className="gate-note">
          On a static host without header control, <code>coi-serviceworker.js</code> enables
          isolation via a service worker. It may reload the page once.
        </p>
        <button type="button" className="btn btn-primary gate-button" onClick={() => location.reload()}>
          Reload page
        </button>
      </div>
    </main>
  )
}
