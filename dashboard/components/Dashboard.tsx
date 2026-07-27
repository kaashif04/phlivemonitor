'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import PhChart from './PhChart';
import ReadingsTable from './ReadingsTable';
import StatusBadge, { type StatusLevel } from './StatusBadge';
import { RANGES, type RangeKey, type SeriesResponse } from '@/lib/types';

type Thresholds = {
  targetMin: number;
  targetMax: number;
  criticalMin: number;
  criticalMax: number;
  staleAfterSeconds: number;
};

const POLL_MS = 30_000; // matches the node's 60 s upload cadence, with headroom

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Eases a displayed number toward its target instead of snapping. A pH readout
 * that jumps is hard to read at a glance; one that slides shows direction too.
 */
function useAnimatedNumber(target: number | null, duration = 650): number | null {
  const [display, setDisplay] = useState(target);
  const currentRef = useRef(target ?? 0);
  const rafRef = useRef(0);

  useEffect(() => {
    if (target === null) {
      setDisplay(null);
      return;
    }
    if (prefersReducedMotion()) {
      currentRef.current = target;
      setDisplay(target);
      return;
    }

    const from = currentRef.current;
    const delta = target - from;
    if (Math.abs(delta) < 0.0005) {
      currentRef.current = target;
      setDisplay(target);
      return;
    }

    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      const value = from + delta * eased;
      currentRef.current = value;
      setDisplay(value);
      if (t < 1) rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [target, duration]);

  return display;
}

export default function Dashboard({
  configured,
  thresholds,
}: {
  configured: boolean;
  thresholds: Thresholds;
}) {
  const [range, setRange] = useState<RangeKey>('6h');
  const [data, setData] = useState<SeriesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [live, setLive] = useState(true);
  const [showTable, setShowTable] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark' | null>(null);
  const [mounted, setMounted] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const inFlight = useRef<AbortController | null>(null);

  useEffect(() => {
    setTheme((document.documentElement.dataset.theme as 'light' | 'dark') ?? null);
    setMounted(true);
  }, []);

  // The server cannot know the viewer's scheme, so the first client render must
  // match the server's assumption exactly; the real value lands after mount.
  const effectiveTheme = mounted ? (theme ?? preferredTheme()) : 'light';

  const load = useCallback(
    async (key: RangeKey) => {
      inFlight.current?.abort();
      const controller = new AbortController();
      inFlight.current = controller;

      setLoading(true);
      try {
        const response = await fetch(`/api/readings?range=${key}`, {
          signal: controller.signal,
          cache: 'no-store',
        });
        const json = (await response.json()) as SeriesResponse;

        if (!response.ok || json.ok === false) {
          setError(json.error ?? `Request failed (${response.status})`);
        } else {
          setData(json);
          setError(null);
        }
      } catch (err) {
        if ((err as Error).name !== 'AbortError') {
          setError((err as Error).message);
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    if (!configured) {
      setLoading(false);
      return;
    }
    void load(range);
  }, [range, configured, load]);

  useEffect(() => {
    if (!live || !configured) return;
    const id = setInterval(() => void load(range), POLL_MS);
    return () => clearInterval(id);
  }, [live, range, configured, load]);

  // Drives the "x seconds ago" readout without refetching.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const toggleTheme = () => {
    const next = effectiveTheme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem('ph-theme', next);
    } catch {
      /* private mode — the in-page toggle still works for this session */
    }
    setTheme(next);
  };

  const points = data?.points ?? [];
  const stats = data?.stats ?? null;
  const latest = data?.latest ?? null;

  const animatedPh = useAnimatedNumber(latest?.ph ?? null);

  const ageSeconds = latest ? Math.max(0, Math.round((now - latest.t) / 1000)) : null;
  const isStale = ageSeconds !== null && ageSeconds > thresholds.staleAfterSeconds;

  // The downsample keeps each bucket's min and max, so the global extremes
  // survive it and these are the real ones, not artefacts of the sampling.
  const extremes = useMemo(() => {
    if (points.length === 0) return null;
    let lo = points[0];
    let hi = points[0];
    for (const p of points) {
      if (p.ph < lo.ph) lo = p;
      if (p.ph > hi.ph) hi = p;
    }
    return { lo, hi };
  }, [points]);

  const status: StatusLevel = useMemo(() => {
    if (!latest || latest.ph === null || isStale) return 'offline';
    const ph = latest.ph;
    if (ph < thresholds.criticalMin || ph > thresholds.criticalMax) return 'critical';
    if (ph < thresholds.targetMin || ph > thresholds.targetMax) return 'warning';
    return 'good';
  }, [latest, isStale, thresholds]);

  return (
    <main className="shell">
      <header className="masthead">
        <div>
          <h1>Live pH Monitoring</h1>
          <p>PH4502C probe · ESP32 · logging continuously to Google Sheets</p>
        </div>
        <button className="btn" onClick={toggleTheme} aria-label="Toggle colour theme">
          {effectiveTheme === 'dark' ? '☀ Light' : '☾ Dark'}
        </button>
      </header>

      {!configured && (
        <div className="notice">
          <span aria-hidden>⚙</span>
          <div>
            <strong>Not connected yet.</strong> Set <code>APPS_SCRIPT_URL</code> and{' '}
            <code>APPS_SCRIPT_TOKEN</code> in <code>.env.local</code> (or in Vercel &rsaquo; Settings
            &rsaquo; Environment Variables) and reload.
          </div>
        </div>
      )}

      {error && (
        <div className="notice" style={{ borderColor: 'var(--critical)' }}>
          <span aria-hidden>⚠</span>
          <div>
            <strong>Could not reach the sheet.</strong> {error}
          </div>
        </div>
      )}

      {/* Filters: one row, above everything they scope */}
      <div className="filters">
        <div className="segmented" role="group" aria-label="Time range">
          {RANGES.map((r) => (
            <button
              key={r.key}
              onClick={() => setRange(r.key)}
              aria-pressed={range === r.key}
            >
              {r.label}
            </button>
          ))}
        </div>

        <div className="spacer" />

        <button
          className="btn"
          onClick={() => setLive((v) => !v)}
          aria-pressed={live}
          title={live ? `Refreshing every ${POLL_MS / 1000}s` : 'Auto-refresh paused'}
        >
          <span aria-hidden className={`live-dot${live ? '' : ' is-paused'}`} />
          {live ? 'Live' : 'Paused'}
        </button>

        <button className="btn" onClick={() => setShowTable((v) => !v)} aria-pressed={showTable}>
          {showTable ? 'Hide table' : 'Table view'}
        </button>

        <a className="btn" href={`/api/export?range=${range}`} download>
          ↓ Export CSV
        </a>
      </div>

      {/* Hero figure — exactly one per view */}
      <div className="hero-row">
        <section className="card tile enter" style={{ animationDelay: '0ms' }}>
          <p className="tile-label">Current pH</p>
          <p className="hero-value">
            {animatedPh !== null ? animatedPh.toFixed(2) : '—'}
            <span className="hero-unit">pH</span>
          </p>
          <div style={{ marginTop: 14 }}>
            <StatusBadge
              level={status}
              detail={
                ageSeconds === null
                  ? 'awaiting first reading'
                  : isStale
                    ? `last seen ${formatAge(ageSeconds)} ago`
                    : `updated ${formatAge(ageSeconds)} ago`
              }
            />
          </div>
          {latest && (
            <p className="tile-sub">
              {latest.device ?? 'esp32'}
              {latest.v !== null && ` · ${latest.v.toFixed(3)} V at probe`}
              {latest.rssi !== null && ` · ${latest.rssi} dBm`}
            </p>
          )}
        </section>

        <div className="stat-grid">
          <Tile
            delay={60}
            label="Mean"
            value={stats ? stats.mean.toFixed(2) : '—'}
            sub={stats ? `over ${stats.count.toLocaleString()} readings` : undefined}
          />
          <Tile
            delay={120}
            label="Drift (σ)"
            value={stats ? stats.stdev.toFixed(3) : '—'}
            sub={
              stats
                ? stats.meanWithin !== null
                  ? `probe noise ±${stats.meanWithin.toFixed(3)}`
                  : describeStability(stats.stdev)
                : undefined
            }
          />
          <Tile
            delay={180}
            label="Minimum"
            value={stats ? stats.min.toFixed(2) : '—'}
            sub={extremes ? `at ${formatClock(extremes.lo.t)}` : undefined}
          />
          <Tile
            delay={240}
            label="Maximum"
            value={stats ? stats.max.toFixed(2) : '—'}
            sub={extremes ? `at ${formatClock(extremes.hi.t)}` : undefined}
          />
        </div>
      </div>

      <section className="card chart-card enter" style={{ animationDelay: '300ms' }}>
        <div className="chart-head">
          <div>
            <h2>pH over time</h2>
            <p>
              {stats
                ? `${stats.count.toLocaleString()} readings`
                : 'Waiting for data'}
              {stats && stats.usable < stats.count
                ? ` · ${stats.count - stats.usable} flagged`
                : ''}
            </p>
          </div>
        </div>
        <PhChart
          points={points}
          targetMin={thresholds.targetMin}
          targetMax={thresholds.targetMax}
          loading={loading}
          revealKey={range}
        />
      </section>

      {showTable && <ReadingsTable points={points} />}

      <p className="footnote">Sampled every 5 s · aggregated to one point per minute</p>
    </main>
  );
}

function Tile({
  label,
  value,
  sub,
  delay = 0,
}: {
  label: string;
  value: string;
  sub?: string;
  delay?: number;
}) {
  return (
    <section className="card tile enter" style={{ animationDelay: `${delay}ms` }}>
      <p className="tile-label">{label}</p>
      <p className="tile-value">{value}</p>
      {sub && <p className="tile-sub">{sub}</p>}
    </section>
  );
}

function describeStability(stdev: number): string {
  if (stdev < 0.02) return 'very steady';
  if (stdev < 0.05) return 'steady';
  if (stdev < 0.15) return 'some drift';
  return 'unstable — check probe';
}

function formatClock(t: number): string {
  return new Date(t).toLocaleString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function preferredTheme(): 'light' | 'dark' {
  if (typeof window === 'undefined') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
