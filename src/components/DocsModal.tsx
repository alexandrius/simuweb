import { useEffect } from 'react'
import roadmap from '../../docs/IOS_ROADMAP.md?raw'
import { LinkIcon, XIcon } from './Icons'

interface DocsModalProps {
  open: boolean
  onClose: () => void
}

const LINKS = [
  {
    label: 'Inferno-iOS — primary t8030 reference',
    href: 'https://github.com/MakrSas/Inferno-iOS',
  },
  {
    label: 'eShard — Emulating an iPhone in QEMU, Part I',
    href: 'https://www.eshard.com/blog/emulating-ios-14-with-qemu',
  },
  {
    label: 'eShard — Part II: SpringBoard, touch and networking',
    href: 'https://eshard.com/blog/emulating-ios-14-with-qemu-part2',
  },
  {
    label: 'qemu-t8030 — iPhone 11 machine fork',
    href: 'https://github.com/TrungNguyen1909/qemu-t8030',
  },
  {
    label: 'qemu-wasm — QEMU ported to the browser',
    href: 'https://github.com/ktock/qemu-wasm',
  },
]

const BLOCKERS = [
  {
    title: 'The machine',
    copy: 'The experimental browser build models t8030/A13 for iPhone12,1. It runs six vCPUs with single-thread TCG, using the same kernel and device models as the verified native boot.',
  },
  {
    title: 'The display',
    copy: 'Native QEMU and the 4 GiB browser build render the real iOS 26.6.2 upgrade screen. A browser drag from the bottom edge now advances to Enter Passcode. Side-button input also works.',
  },
  {
    title: 'The firmware',
    copy: 'A bootable iOS disk is created by restoring an IPSW through a companion QEMU. The image is multi-gigabyte and Apple-proprietary; it cannot be bundled here.',
  },
]

export function DocsModal({ open, onClose }: DocsModalProps) {
  useEffect(() => {
    if (!open) return
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = previous
      window.removeEventListener('keydown', onKey)
    }
  }, [open, onClose])

  if (!open) return null

  return (
    <div className="modal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="docs-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="modal-head">
          <div>
            <div className="modal-eyebrow">Technical path</div>
            <h2 id="docs-title">iOS on QEMU/WASM</h2>
          </div>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Close">
            <XIcon width={18} height={18} />
          </button>
        </header>

        <div className="modal-body">
          <div className="modal-callout">
            <strong>What runs today:</strong> QEMU compiled to WebAssembly, threaded TCG, an
            AArch64 Linux guest and an interactive serial console inside the device shell. A
            separate iOS 26.6.2 experiment boots from local files and accepts a bottom-edge swipe to its passcode screen.
          </div>

          <div className="blocker-grid">
            {BLOCKERS.map((blocker) => (
              <article key={blocker.title} className="blocker">
                <h3>{blocker.title}</h3>
                <p>{blocker.copy}</p>
              </article>
            ))}
          </div>

          <h3 className="modal-section-title">Current path</h3>
          <ol className="modal-steps">
            <li>
              <span>1</span>
              <p>
                The native iPhone12,1 guest reaches userspace and displays “Swipe up to upgrade”,
                including in a separate 2 GiB guest-memory comparison.
              </p>
            </li>
            <li>
              <span>2</span>
              <p>
                The verified browser build preserves the native A13 target and six vCPUs,
                uses 4 GiB of guest RAM, and copies the guest&apos;s pixels into a canvas.
              </p>
            </li>
            <li>
              <span>3</span>
              <p>
                Choose prepared iOS 26.6.2 firmware and a NAND image in the experiment page.
                Blocks are read on demand; writes stay in a session overlay.
              </p>
            </li>
            <li>
              <span>4</span>
              <p>
                Drag upward from the very bottom of the iOS screen with one finger or the mouse.
                Screen updates can take several minutes. Multiple fingers and persistent
                disk writes remain future work.
              </p>
            </li>
          </ol>

          <h3 className="modal-section-title">References</h3>
          <ul className="modal-links">
            {LINKS.map((link) => (
              <li key={link.href}>
                <a href={link.href} target="_blank" rel="noreferrer">
                  <LinkIcon width={14} height={14} />
                  {link.label}
                </a>
              </li>
            ))}
          </ul>

          <details className="modal-details">
            <summary>Full technical plan (docs/IOS_ROADMAP.md)</summary>
            <pre>{roadmap}</pre>
          </details>

          <p className="modal-legal">
            iOS firmware is Apple proprietary. Use an IPSW you own; nothing here redistributes Apple
            code or signing material.
          </p>
        </div>
      </div>
    </div>
  )
}
