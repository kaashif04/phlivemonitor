'use client';

export type StatusLevel = 'good' | 'warning' | 'critical' | 'offline';

const CONFIG: Record<StatusLevel, { color: string; label: string }> = {
  good:     { color: 'var(--good)',     label: 'In range' },
  warning:  { color: 'var(--warning)',  label: 'Drifting' },
  critical: { color: 'var(--critical)', label: 'Out of range' },
  offline:  { color: 'var(--text-muted)', label: 'No signal' },
};

/**
 * Status is carried by icon + text, never by colour alone — the colour is the
 * third channel, so this still reads correctly in greyscale or with CVD.
 */
export default function StatusBadge({ level, detail }: { level: StatusLevel; detail?: string }) {
  const { color, label } = CONFIG[level];

  return (
    <span className="badge">
      <Icon level={level} color={color} />
      <span>{label}</span>
      {detail && <span style={{ color: 'var(--text-secondary)', fontWeight: 400 }}>· {detail}</span>}
    </span>
  );
}

function Icon({ level, color }: { level: StatusLevel; color: string }) {
  const common = { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none' as const, 'aria-hidden': true };

  if (level === 'good') {
    return (
      <svg {...common}>
        <circle cx="8" cy="8" r="7" fill={color} />
        <path d="M4.8 8.2l2.1 2.1 4.3-4.4" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  if (level === 'critical') {
    return (
      <svg {...common}>
        <circle cx="8" cy="8" r="7" fill={color} />
        <path d="M8 4.4v4.2" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
        <circle cx="8" cy="11.3" r="1" fill="#fff" />
      </svg>
    );
  }

  if (level === 'warning') {
    return (
      <svg {...common}>
        <path d="M8 1.6l6.6 11.5H1.4L8 1.6z" fill={color} />
        <path d="M8 6v3.2" stroke="#1a1a19" strokeWidth="1.7" strokeLinecap="round" />
        <circle cx="8" cy="11.4" r="0.95" fill="#1a1a19" />
      </svg>
    );
  }

  return (
    <svg {...common}>
      <circle cx="8" cy="8" r="6.4" stroke={color} strokeWidth="1.7" />
      <path d="M5.2 5.2l5.6 5.6" stroke={color} strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}
