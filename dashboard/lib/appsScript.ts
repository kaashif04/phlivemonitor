/**
 * Server-side bridge to the Apps Script web app.
 *
 * Everything the browser asks for goes through here, so APPS_SCRIPT_TOKEN never
 * leaves the Vercel function and the browser never has to deal with the
 * script.google.com -> googleusercontent.com redirect or its CORS rules.
 */

export function appsScriptConfig() {
  const url = process.env.APPS_SCRIPT_URL;
  const token = process.env.APPS_SCRIPT_TOKEN;

  if (!url || !token) {
    throw new Error(
      'APPS_SCRIPT_URL and APPS_SCRIPT_TOKEN must be set. Copy .env.example to .env.local (or add them in Vercel > Settings > Environment Variables).'
    );
  }
  return { url, token };
}

type QueryValue = string | number | null | undefined;

export function buildUrl(params: Record<string, QueryValue>): string {
  const { url, token } = appsScriptConfig();
  const target = new URL(url);

  target.searchParams.set('token', token);
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== '') {
      target.searchParams.set(key, String(value));
    }
  }
  return target.toString();
}

/** Apps Script can be slow and occasionally 500s under quota pressure — retry once. */
export async function fetchFromAppsScript(
  params: Record<string, QueryValue>,
  init?: RequestInit
): Promise<Response> {
  const url = buildUrl(params);
  let lastError: unknown = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, {
        ...init,
        cache: 'no-store',
        redirect: 'follow',
        signal: AbortSignal.timeout(20_000),
      });
      if (response.ok) return response;
      lastError = new Error(`Apps Script responded ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 600));
  }

  throw lastError instanceof Error ? lastError : new Error('Apps Script unreachable');
}
