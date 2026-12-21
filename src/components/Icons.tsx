import type { SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement>

const base = (props: IconProps) => ({
  width: 16,
  height: 16,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
  ...props,
})

export function PowerIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 3v8" />
      <path d="M6.3 6.3a8 8 0 1 0 11.4 0" />
    </svg>
  )
}

export function ExpandIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M8 3H5a2 2 0 0 0-2 2v3" />
      <path d="M16 3h3a2 2 0 0 1 2 2v3" />
      <path d="M8 21H5a2 2 0 0 1-2-2v-3" />
      <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
    </svg>
  )
}

export function CopyIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V5a2 2 0 0 1 2-2h10" />
    </svg>
  )
}

export function DownloadIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 3v12" />
      <path d="m7 10 5 5 5-5" />
      <path d="M4 21h16" />
    </svg>
  )
}

export function CheckIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="m20 6-11 11-5-5" />
    </svg>
  )
}

export function XIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="m6 6 12 12" />
      <path d="m18 6-12 12" />
    </svg>
  )
}

export function AlertIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
      <path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
    </svg>
  )
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="m9 18 6-6-6-6" />
    </svg>
  )
}

export function TerminalIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="m4 17 6-6-6-6" />
      <path d="M12 19h8" />
    </svg>
  )
}

export function CpuIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <rect x="6" y="6" width="12" height="12" rx="2" />
      <path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" />
    </svg>
  )
}

export function ShieldIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 3 5 6v5c0 4.5 3 8.2 7 10 4-1.8 7-5.5 7-10V6l-7-3Z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  )
}

export function LayersIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="m12 3 9 5-9 5-9-5 9-5Z" />
      <path d="m3 13 9 5 9-5" />
      <path d="m3 18 9 5 9-5" />
    </svg>
  )
}

export function SparkIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 3v4M12 17v4M3 12h4M17 12h4" />
      <path d="M12 8.5 13.7 11l2.5 1-2.5 1-1.7 2.5L10.3 13l-2.5-1 2.5-1L12 8.5Z" />
    </svg>
  )
}

export function LinkIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.1 1.1" />
      <path d="M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1.1-1.1" />
    </svg>
  )
}

export function SignalIcon(props: IconProps) {
  return (
    <svg width="17" height="12" viewBox="0 0 17 12" fill="currentColor" aria-hidden {...props}>
      <rect x="0" y="8" width="3" height="4" rx="0.8" />
      <rect x="4.6" y="6" width="3" height="6" rx="0.8" />
      <rect x="9.2" y="3.5" width="3" height="8.5" rx="0.8" />
      <rect x="13.8" y="1" width="3" height="11" rx="0.8" />
    </svg>
  )
}

export function WifiIcon(props: IconProps) {
  return (
    <svg width="16" height="12" viewBox="0 0 16 12" fill="currentColor" aria-hidden {...props}>
      <path d="M8 9.2a1.4 1.4 0 1 0 0 2.8 1.4 1.4 0 0 0 0-2.8Z" />
      <path d="M8 5.6c1.4 0 2.7.55 3.6 1.45l-1.3 1.3A3.3 3.3 0 0 0 8 7.3c-.9 0-1.7.35-2.3.95l-1.3-1.3A5.1 5.1 0 0 1 8 5.6Z" />
      <path d="M8 2.2c2.3 0 4.4.9 6 2.45l-1.3 1.3A6.9 6.9 0 0 0 8 4c-1.8 0-3.5.7-4.7 1.95l-1.3-1.3A8.9 8.9 0 0 1 8 2.2Z" />
    </svg>
  )
}

export function BatteryIcon(props: IconProps) {
  return (
    <svg width="26" height="12" viewBox="0 0 26 12" fill="none" aria-hidden {...props}>
      <rect x="0.6" y="0.6" width="21" height="10.8" rx="3" stroke="currentColor" strokeOpacity="0.5" />
      <rect x="2.4" y="2.4" width="16" height="7.2" rx="1.7" fill="currentColor" />
      <path d="M23.4 4v4c1.1-.2 1.6-.9 1.6-2s-.5-1.8-1.6-2Z" fill="currentColor" fillOpacity="0.5" />
    </svg>
  )
}

export function PowerGlyph(props: IconProps) {
  return (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden {...props}>
      <rect x="2.5" y="2.5" width="43" height="43" rx="12.5" stroke="currentColor" strokeOpacity="0.28" />
      <rect x="13" y="9" width="22" height="30" rx="6" stroke="currentColor" strokeWidth="1.6" />
      <rect x="18.5" y="15" width="11" height="7" rx="2" fill="currentColor" opacity="0.9" />
      <circle cx="24" cy="32.5" r="1.9" fill="currentColor" />
    </svg>
  )
}
