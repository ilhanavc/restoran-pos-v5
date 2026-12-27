import { useMemo } from 'react';
import { encode } from 'uqr';

/** Drawn as one SVG path in the page: no image request, no inline style (ADR-065 K4.2). */
export function QrCode({ content, label }: { content: string; label: string }): JSX.Element {
  // The quiet zone is needed for reading; `encode` adds it with `border`.
  const { data, size } = useMemo(() => encode(content, { ecc: 'M', border: 4 }), [content]);
  const path = data
    .flatMap((row, y) => row.map((isDark, x) => (isDark ? `M${x} ${y}h1v1h-1z` : '')))
    .join('');
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className="mx-auto h-56 w-56 rounded-md bg-white"
    >
      <path d={path} fill="#000" />
    </svg>
  );
}
