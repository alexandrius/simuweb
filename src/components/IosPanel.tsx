import { ChevronRightIcon, LayersIcon } from './Icons'

type StepStatus = 'done' | 'next' | 'planned' | 'research'

const STEPS: Array<{ label: string; note: string; status: StepStatus }> = [
  { label: 'AArch64 Linux foundation', note: 'Default guest · interactive serial', status: 'done' },
  { label: 'Native iOS 26.6.2 display', note: 'Real PreBoard upgrade screen', status: 'done' },
  { label: 't8030 boot in WebAssembly', note: '6 vCPU · kernel + APFS', status: 'done' },
  { label: 'Browser iOS userspace/display', note: 'Real upgrade screen · 4 GiB RAM', status: 'done' },
  { label: 'Single-finger touch', note: 'Bottom-edge swipe reaches passcode screen', status: 'done' },
  { label: 'Persistent storage', note: 'Writes currently last for one session', status: 'planned' },
]

const STATUS_COPY: Record<StepStatus, string> = {
  done: 'Done',
  next: 'Next',
  planned: 'Planned',
  research: 'Research',
}

export function IosPanel({ onOpenDocs }: { onOpenDocs: () => void }) {
  return (
    <section className="panel ios-panel" aria-labelledby="ios-title">
      <header className="panel-head">
        <h2 id="ios-title">iOS path</h2>
        <span className="mini-badge is-neutral">
          <LayersIcon width={12} height={12} />
          Stage 1
        </span>
      </header>

      <div className="image-list">
        <div className="image-row">
          <span className="image-icon is-done" aria-hidden>
            <span />
          </span>
          <div className="image-copy">
            <div className="image-name">AArch64 demo image</div>
            <div className="image-meta">Buildroot · 25.5 MB · raspi3ap</div>
          </div>
          <span className="image-badge is-loaded">Loaded</span>
        </div>
        <div className="image-row">
          <span className="image-icon is-pending" aria-hidden>
            <span />
          </span>
          <div className="image-copy">
            <div className="image-name">iOS 26.6.2 (23G90)</div>
            <div className="image-meta">iPhone12,1 · t8030/A13 · local firmware</div>
          </div>
          <span className="image-badge">Experimental</span>
        </div>
      </div>

      <p className="panel-footnote ios-note">
        Linux remains the default. The separate iOS experiment loads prepared firmware and
        a NAND image from your computer. Disk changes last for that browser session.
      </p>

      <ol className="roadmap">
        {STEPS.map((step, index) => (
          <li key={step.label} className={`roadmap-step is-${step.status}`}>
            <span className="roadmap-node">{index + 1}</span>
            <span className="roadmap-copy">
              <span className="roadmap-label">{step.label}</span>
              <span className="roadmap-note">{step.note}</span>
            </span>
            <span className="roadmap-status">{STATUS_COPY[step.status]}</span>
          </li>
        ))}
      </ol>

      <a className="btn btn-ghost btn-wide" href="/simulator/index.html">
        Open web Simulator lab
        <ChevronRightIcon width={14} height={14} />
      </a>
      <a className="btn btn-ghost btn-wide" href="/ios/index.html?memory64=fast&touch=7&icount=2&jitThreshold=64">
        Open iOS experiment
        <ChevronRightIcon width={14} height={14} />
      </a>
      <button type="button" className="btn btn-ghost btn-wide" onClick={onOpenDocs}>
        Read the port plan
        <ChevronRightIcon width={14} height={14} />
      </button>
    </section>
  )
}
