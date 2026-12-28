import { isProductionDeploymentOrigin } from '../../scripts/production-origin.ts';

export function protectionHeaders(baseURL: string): Record<string, string> {
  const secret = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  if (!secret) return {};
  if (!isProductionDeploymentOrigin(baseURL)) {
    throw new Error('Protection credentials require this project\'s immutable HTTPS deployment origin.');
  }
  return { 'x-vercel-protection-bypass': secret };
}

export async function verifyRemoteTarget(baseURL: string): Promise<void> {
  const headers = protectionHeaders(baseURL);
  let response;
  try {
    response = await fetch(new URL('/api/v1/ready', baseURL), {
      headers, redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error('Remote readiness request failed; check deployment access and availability.');
  }
  if (!response.ok) throw new Error(`Remote lab readiness failed (HTTP ${response.status}).`);
  const readiness = await response.json() as {
    status?: string;
    deployment?: { id?: string; commitSha?: string };
    adapters?: Record<string, { mode?: string; status?: string }>;
  };
  if (readiness.status !== 'READY' || ['postgres', 'redis'].some(name =>
    readiness.adapters?.[name]?.mode !== 'IN_MEMORY_FALLBACK'
    || readiness.adapters?.[name]?.status !== 'FALLBACK_READY')) {
    throw new Error('Remote E2E requires a ready simulator deployment with both adapters in IN_MEMORY_FALLBACK mode.');
  }
  for (const [field, expected] of [
    ['id', process.env.E2E_EXPECTED_DEPLOYMENT_ID],
    ['commitSha', process.env.E2E_EXPECTED_COMMIT_SHA],
  ] as const) {
    if (expected && readiness.deployment?.[field] !== expected) {
      throw new Error(`Remote deployment ${field} does not match the requested release.`);
    }
  }
}

/** Snapshot only public catalogs before the offline fixture starts serving local pages. */
export async function loadOfflineCatalogs(baseURL: string): Promise<Map<string, unknown>> {
  const headers = protectionHeaders(baseURL);
  const paths = ['/api/artifact-tools', '/api/playground', '/api/workbench'];
  const entries = await Promise.all(paths.map(async path => {
    let status = '';
    try {
      const response = await fetch(new URL(path, baseURL), {
        headers, redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      status = ` (HTTP ${response.status})`;
      if (response.ok) return [path, await response.json()] as const;
    } catch {
      // Do not surface native errors or deployment response bodies in a test report.
    }
    throw new Error(`Cannot load offline catalog ${path}${status}`);
  }));
  return new Map(entries);
}

/** Keep secret headers outside Playwright instrumentation. Retry only transport and server failures. */
export async function deploymentCookie(baseURL: string): Promise<string | undefined> {
  const headers = protectionHeaders(baseURL);
  if (!Object.keys(headers).length) return;
  const failure = new Error('Could not establish protected deployment browser access.');
  for (let attempt = 0; attempt < 2; attempt++) {
    let response;
    try {
      response = await fetch(baseURL + '/api/v1/ready', {
        headers: { ...headers, 'x-vercel-set-bypass-cookie': 'true' },
        redirect: 'manual', signal: AbortSignal.timeout(12_000),
      });
    } catch {
      // Native errors can include credentials. Never propagate them to the report.
      continue;
    }
    if (response.status >= 500) continue;
    if (![200, 302, 307].includes(response.status)) throw failure;
    try {
      const location = response.headers.get('location');
      if (location && new URL(location, baseURL).origin !== baseURL) throw failure;
      const cookie = response.headers.getSetCookie().find(value => value.startsWith('_vercel_jwt='));
      const value = cookie?.split(';', 1)[0].slice('_vercel_jwt='.length);
      if (value && /^[A-Za-z0-9._-]+$/.test(value)) return value;
    } catch {
      // Malformed redirects and cookies must fail without exposing their contents.
    }
    throw failure;
  }
  throw failure;
}
