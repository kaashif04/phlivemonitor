import { NextRequest, NextResponse } from 'next/server';
import { fetchFromAppsScript } from '@/lib/appsScript';
import { hoursForRange } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/readings?range=6h
 *
 * A 20 s server-side cache means ten open dashboards still cost Apps Script one
 * call every 20 s — which matters, because the free Apps Script quota is daily
 * runtime, not request count.
 */
type CacheEntry = { at: number; body: string };
const cache = new Map<string, CacheEntry>();
const CACHE_MS = 20_000;

export async function GET(request: NextRequest) {
  const range = request.nextUrl.searchParams.get('range') ?? '6h';
  const hours = hoursForRange(range);

  const key = `range:${range}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) {
    return new NextResponse(hit.body, {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-cache': 'HIT' },
    });
  }

  try {
    const upstream = await fetchFromAppsScript({
      action: 'series',
      hours,
      limit: 600,
    });

    const body = await upstream.text();

    // Apps Script returns an HTML error page rather than JSON when a deployment
    // is stale or unauthorised — surface that clearly instead of a parse crash.
    try {
      JSON.parse(body);
    } catch {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Apps Script did not return JSON. Check that the web app is deployed with access "Anyone" and that APPS_SCRIPT_TOKEN matches.',
        },
        { status: 502 }
      );
    }

    cache.set(key, { at: Date.now(), body });

    return new NextResponse(body, {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-cache': 'MISS' },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';

    // Serve stale rather than blanking the dashboard on a transient hiccup.
    if (hit) {
      return new NextResponse(hit.body, {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-cache': 'STALE' },
      });
    }

    return NextResponse.json({ ok: false, error: message }, { status: 502 });
  }
}
