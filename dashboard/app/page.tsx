import Dashboard from '@/components/Dashboard';

export const dynamic = 'force-dynamic';

export default function Page() {
  const configured = Boolean(process.env.APPS_SCRIPT_URL && process.env.APPS_SCRIPT_TOKEN);

  const thresholds = {
    targetMin: num(process.env.NEXT_PUBLIC_PH_TARGET_MIN, 6.5),
    targetMax: num(process.env.NEXT_PUBLIC_PH_TARGET_MAX, 7.5),
    criticalMin: num(process.env.NEXT_PUBLIC_PH_CRITICAL_MIN, 6.0),
    criticalMax: num(process.env.NEXT_PUBLIC_PH_CRITICAL_MAX, 8.0),
    staleAfterSeconds: num(process.env.NEXT_PUBLIC_STALE_AFTER_SECONDS, 180),
  };

  return <Dashboard configured={configured} thresholds={thresholds} />;
}

function num(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}
