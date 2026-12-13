// Small stroke icons drawn to match the header logo (round caps, 1.6 px at 16 px). All decorative: callers label buttons.
import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 16, children, ...rest }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...rest}>
      {children}
    </svg>
  );
}

export function GearIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 1.6v1.6M8 12.8v1.6M1.6 8h1.6M12.8 8h1.6M3.5 3.5l1.1 1.1M11.4 11.4l1.1 1.1M3.5 12.5l1.1-1.1M11.4 4.6l1.1-1.1" />
    </Svg>
  );
}

export function BracesIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M5.5 2.5c-1.4 0-2 .6-2 1.8v1.6c0 .9-.5 1.6-1.4 2.1.9.5 1.4 1.2 1.4 2.1v1.6c0 1.2.6 1.8 2 1.8M10.5 2.5c1.4 0 2 .6 2 1.8v1.6c0 .9.5 1.6 1.4 2.1-.9.5-1.4 1.2-1.4 2.1v1.6c0 1.2-.6 1.8-2 1.8" />
    </Svg>
  );
}

export function EyeIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8Z" />
      <circle cx="8" cy="8" r="1.9" />
    </Svg>
  );
}

export function EyeOffIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M2.5 2.5l11 11M6.6 3.7c.4-.1.9-.2 1.4-.2 4.1 0 6.5 4.5 6.5 4.5a12 12 0 0 1-1.8 2.4M4.2 5.1A11.6 11.6 0 0 0 1.5 8s2.4 4.5 6.5 4.5c1 0 1.9-.3 2.7-.7M6.7 6.7a1.9 1.9 0 0 0 2.6 2.6" />
    </Svg>
  );
}

export function ArrowLeftIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M13 8H3.5M7.5 3.8 3.3 8l4.2 4.2" />
    </Svg>
  );
}

export function ExternalIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M9.5 2.5h4v4M13.3 2.7 7.5 8.5M12 9.5V13a.5.5 0 0 1-.5.5h-8A.5.5 0 0 1 3 13V5a.5.5 0 0 1 .5-.5H7" />
    </Svg>
  );
}

export function CheckIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M3 8.4 6.4 11.6 13 4.6" />
    </Svg>
  );
}

export function ChevronIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M4.5 6.2 8 9.8l3.5-3.6" />
    </Svg>
  );
}

export function SparkIcon(p: IconProps) {
  // Engine glyph for "computed, no AI": a small grid of exact cells.
  return (
    <Svg {...p}>
      <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="0.8" />
      <rect x="9" y="2.5" width="4.5" height="4.5" rx="0.8" />
      <rect x="2.5" y="9" width="4.5" height="4.5" rx="0.8" />
      <path d="M9.4 11.3l1.5 1.5 2.8-3" />
    </Svg>
  );
}

export function MicIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="5.6" y="1.8" width="4.8" height="8" rx="2.4" />
      <path d="M3.2 7.6a4.8 4.8 0 0 0 9.6 0M8 12.4v1.8" />
    </Svg>
  );
}
