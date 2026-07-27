'use client';

import type { Point } from '@/lib/types';

/**
 * The table view is the accessibility floor: every value the chart draws is
 * reachable here without hovering anything. Newest first.
 */
export default function ReadingsTable({ points }: { points: Point[] }) {
  const rows = [...points].reverse().slice(0, 400);

  return (
    <div className="card table-card">
      <div className="table-scroll">
        <table>
          <caption className="sr-only">pH readings in the selected time range, newest first</caption>
          <thead>
            <tr>
              <th scope="col">Time</th>
              <th scope="col">pH mean</th>
              <th scope="col">SD</th>
              <th scope="col">Min</th>
              <th scope="col">Max</th>
              <th scope="col">Probe V</th>
              <th scope="col">Quality</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.t}>
                <td>
                  {new Date(p.t).toLocaleString(undefined, {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                  })}
                </td>
                <td>{p.ph.toFixed(3)}</td>
                <td>{p.sd !== null ? p.sd.toFixed(4) : '—'}</td>
                <td>{p.lo !== null ? p.lo.toFixed(3) : '—'}</td>
                <td>{p.hi !== null ? p.hi.toFixed(3) : '—'}</td>
                <td>{p.v !== null ? p.v.toFixed(4) : '—'}</td>
                <td>{p.q ?? 'ok'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {points.length > rows.length && (
        <p style={{ margin: 0, padding: '10px 16px', fontSize: 12, color: 'var(--text-muted)' }}>
          Showing the most recent {rows.length} of {points.length} charted points. Export CSV for the full-resolution log.
        </p>
      )}
    </div>
  );
}
