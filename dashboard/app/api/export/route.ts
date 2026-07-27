import { NextRequest, NextResponse } from 'next/server';
import { fetchFromAppsScript } from '@/lib/appsScript';
import { hoursForRange } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/export?range=24h
 * Streams the raw sheet rows back as a CSV download — full resolution, not the
 * downsampled series the chart draws.
 */
export async function GET(request: NextRequest) {
  const range = request.nextUrl.searchParams.get('range') ?? '24h';
  const hours = hoursForRange(range);

  try {
    const upstream = await fetchFromAppsScript({ action: 'csv', hours });
    const csv = await upstream.text();

    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const filename = `ph-readings-${range}-${stamp}.csv`;

    return new NextResponse(csv, {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${filename}"`,
        'cache-control': 'no-store',
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return NextResponse.json({ ok: false, error: message }, { status: 502 });
  }
}
