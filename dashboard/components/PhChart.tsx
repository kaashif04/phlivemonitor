'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Point } from '@/lib/types';

type Props = {
  points: Point[];
  targetMin: number;
  targetMax: number;
  loading: boolean;
  /** Changes when the time range changes, which replays the reveal animation. */
  revealKey: string;
};

const HEIGHT = 340;
const M = { top: 18, right: 64, bottom: 30, left: 46 };

export default function PhChart({ points, targetMin, targetMax, loading, revealKey }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(900);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      setWidth(Math.max(320, entry.contentRect.width));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const plotW = Math.max(10, width - M.left - M.right);
  const plotH = HEIGHT - M.top - M.bottom;

  const scale = useMemo(() => {
    if (points.length === 0) return null;

    const t0 = points[0].t;
    const t1 = points[points.length - 1].t;
    const tSpan = t1 - t0 || 1;

    // The domain always contains the target band, so "in range" is judged
    // against a fixed visual reference rather than a rescaling one.
    let lo = Math.min(targetMin, ...points.map((p) => p.ph));
    let hi = Math.max(targetMax, ...points.map((p) => p.ph));

    const pad = Math.max((hi - lo) * 0.12, 0.15);
    lo -= pad;
    hi += pad;

    const x = (t: number) => M.left + ((t - t0) / tSpan) * plotW;
    const y = (ph: number) => M.top + (1 - (ph - lo) / (hi - lo)) * plotH;

    return { t0, t1, tSpan, lo, hi, x, y };
  }, [points, plotW, plotH, targetMin, targetMax]);

  const ticks = useMemo(() => {
    if (!scale) return { y: [] as number[], x: [] as number[] };

    const yTicks: number[] = [];
    const rawStep = (scale.hi - scale.lo) / 5;
    const step = niceStep(rawStep);
    const start = Math.ceil(scale.lo / step) * step;
    for (let v = start; v <= scale.hi + 1e-9; v += step) {
      yTicks.push(Number(v.toFixed(4)));
    }

    const xCount = plotW > 720 ? 6 : plotW > 460 ? 4 : 3;
    const xTicks: number[] = [];
    for (let i = 0; i <= xCount; i++) {
      xTicks.push(scale.t0 + (scale.tSpan * i) / xCount);
    }

    return { y: yTicks, x: xTicks };
  }, [scale, plotW]);

  const paths = useMemo(() => {
    if (!scale || points.length === 0) return null;

    const coords = points.map(
      (p) => `${scale.x(p.t).toFixed(2)},${scale.y(p.ph).toFixed(2)}`
    );

    const line = `M${coords.join('L')}`;

    const baseline = (M.top + plotH).toFixed(2);
    const firstX = scale.x(points[0].t).toFixed(2);
    const lastX = scale.x(points[points.length - 1].t).toFixed(2);
    const area = `M${firstX},${baseline}L${coords.join('L')}L${lastX},${baseline}Z`;

    return { line, area };
  }, [scale, points, plotH]);

  const timeFormat = useMemo(() => {
    if (!scale) return (t: number) => '';
    const spanHours = scale.tSpan / 3_600_000;
    if (spanHours <= 2) return (t: number) => fmt(t, { hour: '2-digit', minute: '2-digit' });
    if (spanHours <= 36) return (t: number) => fmt(t, { hour: '2-digit', minute: '2-digit' });
    return (t: number) => fmt(t, { month: 'short', day: 'numeric' });
  }, [scale]);

  const handleMove = useCallback(
    (event: React.PointerEvent<SVGSVGElement>) => {
      if (!scale || points.length === 0) return;
      const rect = event.currentTarget.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const t = scale.t0 + ((px - M.left) / plotW) * scale.tSpan;

      // Nearest by time — the reader aims at a moment, never at a 2px line.
      let best = 0;
      let bestDist = Infinity;
      for (let i = 0; i < points.length; i++) {
        const d = Math.abs(points[i].t - t);
        if (d < bestDist) {
          bestDist = d;
          best = i;
        }
      }
      setHoverIndex(best);
    },
    [scale, points, plotW]
  );

  if (points.length === 0 || !scale || !paths) {
    return (
      <div ref={wrapRef} className="chart-wrap">
        <div className="empty">
          No readings in this window yet. The node uploads once a minute — give it
          a moment, or widen the time range.
        </div>
      </div>
    );
  }

  const last = points[points.length - 1];
  const hovered = hoverIndex !== null ? points[hoverIndex] : null;

  const bandTop = scale.y(Math.min(targetMax, scale.hi));
  const bandBottom = scale.y(Math.max(targetMin, scale.lo));

  return (
    <div ref={wrapRef} className={`chart-wrap${loading ? ' is-loading' : ''}`}>
      <svg
        width={width}
        height={HEIGHT}
        viewBox={`0 0 ${width} ${HEIGHT}`}
        role="img"
        aria-label={`pH over time. ${points.length} readings, from ${fmtFull(points[0].t)} to ${fmtFull(last.t)}. Latest ${last.ph.toFixed(2)}.`}
        onPointerMove={handleMove}
        onPointerLeave={() => setHoverIndex(null)}
        style={{ display: 'block', touchAction: 'pan-y' }}
      >
        <defs>
          {/* A wash, not a block: strongest just under the line, fading to nothing
              at the baseline so it never competes with the data. */}
          <linearGradient id="ph-area" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--series-1)" stopOpacity="0.20" />
            <stop offset="100%" stopColor="var(--series-1)" stopOpacity="0.015" />
          </linearGradient>

          {/* Wipes the plotted data in from the left on first paint and whenever
              the range changes. Keyed so it replays only then, never on a poll. */}
          <clipPath id="ph-reveal">
            <rect
              key={revealKey}
              className="reveal-rect"
              x={M.left}
              y={0}
              width={plotW}
              height={HEIGHT}
            />
          </clipPath>
        </defs>

        {/* Target band — delimited by hairlines, not filled. A fill here would
            sit under the area gradient and split the plot into a grey half and
            a blue half, making one region carry two different encodings. */}
        <line x1={M.left} x2={M.left + plotW} y1={bandTop} y2={bandTop} stroke="var(--axis)" strokeWidth="1" />
        <line x1={M.left} x2={M.left + plotW} y1={bandBottom} y2={bandBottom} stroke="var(--axis)" strokeWidth="1" />
        <text
          x={M.left + plotW - 6}
          y={bandTop - 6}
          textAnchor="end"
          fontSize="10.5"
          fill="var(--text-muted)"
        >
          target {targetMin} – {targetMax}
        </text>

        {/* Gridlines — hairline, solid, recessive */}
        {ticks.y.map((v) => (
          <line
            key={`g${v}`}
            x1={M.left}
            x2={M.left + plotW}
            y1={scale.y(v)}
            y2={scale.y(v)}
            stroke="var(--grid)"
            strokeWidth="1"
          />
        ))}

        {/* Y axis labels */}
        {ticks.y.map((v) => (
          <text
            key={`yl${v}`}
            x={M.left - 10}
            y={scale.y(v) + 3.5}
            textAnchor="end"
            fontSize="11"
            fill="var(--text-muted)"
            style={{ fontVariantNumeric: 'tabular-nums' }}
          >
            {v.toFixed(1)}
          </text>
        ))}

        {/* X axis */}
        <line
          x1={M.left}
          x2={M.left + plotW}
          y1={M.top + plotH}
          y2={M.top + plotH}
          stroke="var(--axis)"
          strokeWidth="1"
        />
        {ticks.x.map((t, i) => (
          <text
            key={`xl${i}`}
            x={scale.x(t)}
            y={M.top + plotH + 17}
            textAnchor={i === 0 ? 'start' : i === ticks.x.length - 1 ? 'end' : 'middle'}
            fontSize="11"
            fill="var(--text-muted)"
            style={{ fontVariantNumeric: 'tabular-nums' }}
          >
            {timeFormat(t)}
          </text>
        ))}

        {/* Data */}
        <g clipPath="url(#ph-reveal)">
          <path d={paths.area} fill="url(#ph-area)" />
          <path
            d={paths.line}
            fill="none"
            stroke="var(--series-1)"
            strokeWidth="2"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </g>

        {/* Crosshair */}
        {hovered && (
          <>
            <line
              x1={scale.x(hovered.t)}
              x2={scale.x(hovered.t)}
              y1={M.top}
              y2={M.top + plotH}
              stroke="var(--axis)"
              strokeWidth="1"
            />
            <circle
              cx={scale.x(hovered.t)}
              cy={scale.y(hovered.ph)}
              r="5"
              fill="var(--series-1)"
              stroke="var(--surface)"
              strokeWidth="2"
            />
          </>
        )}

        {/* Endpoint marker + direct label — the one value worth labelling.
            Fades in after the reveal wipe has reached the right edge. */}
        <g key={`end-${revealKey}`} className="endpoint-in">
          <circle
            cx={scale.x(last.t)}
            cy={scale.y(last.ph)}
            r="4.5"
            fill="var(--series-1)"
            stroke="var(--surface)"
            strokeWidth="2"
          />
          <text
            x={scale.x(last.t) + 10}
            y={scale.y(last.ph) + 4}
            fontSize="12.5"
            fontWeight="600"
            fill="var(--text-primary)"
          >
            {last.ph.toFixed(2)}
          </text>
        </g>
      </svg>

      {hovered && (
        <div
          className="tooltip"
          style={{
            left: clamp(scale.x(hovered.t) + 14, 8, width - 156),
            top: clamp(scale.y(hovered.ph) - 20, 8, HEIGHT - 96),
          }}
        >
          <div className="tooltip-value">
            {hovered.ph.toFixed(3)}
            {hovered.sd !== null && (
              <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--text-secondary)' }}>
                {' '}± {hovered.sd.toFixed(3)}
              </span>
            )}
            <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--text-secondary)' }}> pH</span>
          </div>
          <div className="tooltip-time">{fmtFull(hovered.t)}</div>
          {hovered.lo !== null && hovered.hi !== null && (
            <div className="tooltip-row">
              <span className="tooltip-key" style={{ background: 'var(--series-1)' }} />
              range {hovered.lo.toFixed(2)} – {hovered.hi.toFixed(2)}
            </div>
          )}
          {hovered.v !== null && (
            <div className="tooltip-row">
              <span className="tooltip-key" style={{ background: 'var(--axis)' }} />
              {hovered.v.toFixed(3)} V at probe
            </div>
          )}
          {hovered.q && hovered.q !== 'ok' && (
            <div className="tooltip-row" style={{ color: 'var(--text-primary)', fontWeight: 550 }}>
              <span className="tooltip-key" style={{ background: 'var(--warning)' }} />
              flagged: {hovered.q}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// --- helpers ---------------------------------------------------------------

function niceStep(raw: number): number {
  const candidates = [0.01, 0.02, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5];
  for (const c of candidates) if (raw <= c) return c;
  return 10;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), Math.max(lo, hi));
}

function fmt(t: number, options: Intl.DateTimeFormatOptions): string {
  return new Date(t).toLocaleString(undefined, options);
}

function fmtFull(t: number): string {
  return new Date(t).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}
