import { useMemo } from 'react'
import { wasmThreadsSupported } from '../lib/qemu'
import { AlertIcon, CheckIcon, ShieldIcon, XIcon } from './Icons'

interface Check {
  label: string
  value: string
  ok: boolean
  detail: string
}

export function RuntimePanel() {
  const checks = useMemo<Check[]>(() => {
    const isolated = typeof window !== 'undefined' && window.crossOriginIsolated
    const sab = typeof SharedArrayBuffer !== 'undefined'
    const threads = wasmThreadsSupported()
    return [
      {
        label: 'Cross-origin isolated',
        value: isolated ? 'Yes' : 'No',
        ok: isolated,
        detail: 'COOP: same-origin + COEP: require-corp',
      },
      {
        label: 'SharedArrayBuffer',
        value: sab ? 'Available' : 'Blocked',
        ok: sab,
        detail: 'Shared memory between the UI and TCG worker',
      },
      {
        label: 'WASM threads',
        value: threads ? 'Ready' : 'Unavailable',
        ok: threads,
        detail: 'Shared WebAssembly.Memory + Atomics',
      },
      {
        label: 'CPU threads',
        value: `${navigator.hardwareConcurrency || '?'} cores`,
        ok: (navigator.hardwareConcurrency || 0) >= 2,
        detail: 'QEMU uses 4 vCPU threads when available',
      },
    ]
  }, [])

  const allOk = checks.every((check) => check.ok)

  return (
    <section className="panel runtime-panel" aria-labelledby="runtime-title">
      <header className="panel-head">
        <h2 id="runtime-title">Runtime</h2>
        <span className={`mini-badge ${allOk ? 'is-ok' : 'is-warn'}`}>
          <ShieldIcon width={12} height={12} />
          {allOk ? 'Compatible' : 'Needs attention'}
        </span>
      </header>

      <ul className="check-list">
        {checks.map((check) => (
          <li key={check.label} className="check-row">
            <span className={`check-icon ${check.ok ? 'is-ok' : 'is-bad'}`}>
              {check.ok ? <CheckIcon width={13} height={13} /> : <XIcon width={13} height={13} />}
            </span>
            <span className="check-copy">
              <span className="check-label">{check.label}</span>
              <span className="check-detail">{check.detail}</span>
            </span>
            <span className={`check-value ${check.ok ? '' : 'is-bad'}`}>{check.value}</span>
          </li>
        ))}
      </ul>

      {!allOk && (
        <div className="notice notice-warn">
          <AlertIcon width={15} height={15} />
          <p>
            QEMU needs a cross-origin isolated page. Serve COOP/COEP headers, or let{' '}
            <code>coi-serviceworker.js</code> enable them.
          </p>
        </div>
      )}

      <p className="panel-footnote">
        QEMU&apos;s TCG backend compiles guest basic blocks to WebAssembly modules at runtime.
        Expect roughly an order of magnitude slowdown versus native QEMU.
      </p>
    </section>
  )
}
