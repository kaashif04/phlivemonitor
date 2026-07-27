export type Quality = 'ok' | 'noisy' | 'sparse' | 'rail';

export type Point = {
  t: number;          // epoch ms
  ph: number;         // window mean
  sd: number | null;  // within-window standard deviation — the error bar
  lo: number | null;  // min pH within the aggregation window
  hi: number | null;  // max pH within the aggregation window
  v: number | null;   // reconstructed sensor voltage
  q: Quality;
};

export type Stats = {
  count: number;
  mean: number;
  min: number;
  max: number;
  stdev: number;              // scatter across the window = process drift
  meanWithin: number | null;  // mean within-minute SD = measurement noise
  quality: Record<string, number>;
  usable: number;
  first: number;
  last: number;
};

export type Latest = {
  t: number;
  iso: string;
  ph: number | null;
  v: number | null;
  adc: number | null;
  lo: number | null;
  hi: number | null;
  samples: number | null;
  device: string | null;
  rssi: number | null;
  uptime: number | null;
  source: string;
};

export type SeriesResponse = {
  ok: boolean;
  points: Point[];
  stats: Stats | null;
  latest: Latest | null;
  total: number;
  windowCount?: number;
  downsampled?: boolean;
  generatedAt?: string;
  error?: string;
};

export type RangeKey = '1h' | '6h' | '24h' | '7d' | '30d' | 'all';

export const RANGES: { key: RangeKey; label: string; hours: number | null }[] = [
  { key: '1h', label: 'Last hour', hours: 1 },
  { key: '6h', label: '6 hours', hours: 6 },
  { key: '24h', label: '24 hours', hours: 24 },
  { key: '7d', label: '7 days', hours: 24 * 7 },
  { key: '30d', label: '30 days', hours: 24 * 30 },
  { key: 'all', label: 'All data', hours: null },
];

export function hoursForRange(key: string): number | null {
  const found = RANGES.find((r) => r.key === key);
  return found ? found.hours : 6;
}
