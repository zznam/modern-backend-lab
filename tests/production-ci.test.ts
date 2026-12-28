import { afterEach, describe, expect, it, vi } from 'vitest';
import { productionTarget } from '../scripts/production-target.ts';
import { deploymentCookie, loadOfflineCatalogs, protectionHeaders, verifyRemoteTarget } from './e2e/remote-target.ts';

const url = 'https://modern-backend-83dqzbuor-zznams-projects.vercel.app';
const currentUrl = 'https://modern-backend-6719wa889-zznam.vercel.app';
const sha = '45ee445cd58a6f7433f28d065cdcbf01e0b71e9e';
const id = 'dpl_example';
const event = () => ({
  action: 'vercel.deployment.promoted',
  client_payload: {
    environment: 'production', project: { id: 'prj_pNttLosL1ocNsfDPbDAn0MPTQoQq' },
    state: { type: 'promoted' }, id, url, git: { sha },
  },
});

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('production deployment event contract', () => {
  it('selects the promoted deployment instead of the moving production alias', () => {
    expect(productionTarget(event(), 'repository_dispatch')).toEqual({ id, url, sha });
    expect(productionTarget({ inputs: { deployment_id: id, deployment_url: url, commit_sha: sha } },
      'workflow_dispatch')).toEqual({ id, url, sha });
  });
  it('accepts the immutable URL under the current Vercel team slug', () => {
    const input = event();
    input.client_payload.url = currentUrl;
    vi.stubEnv('VERCEL_AUTOMATION_BYPASS_SECRET', 'test-only-credential');
    expect(productionTarget(input, 'repository_dispatch')).toEqual({ id, url: currentUrl, sha });
    expect(protectionHeaders(currentUrl)).toEqual({ 'x-vercel-protection-bypass': 'test-only-credential' });
  });
  it.each(['preview', 'staging', ''])('rejects %s environments', environment => {
    const input = event(); input.client_payload.environment = environment;
    expect(() => productionTarget(input, 'repository_dispatch')).toThrow(/production promotion/);
  });
  it('rejects another project, unfinished deployments, and unsupported events', () => {
    const input = event(); input.client_payload.project.id = 'prj_other';
    expect(() => productionTarget(input, 'repository_dispatch')).toThrow();
    const unfinished = event(); unfinished.client_payload.state.type = 'ready';
    expect(() => productionTarget(unfinished, 'repository_dispatch')).toThrow();
    expect(() => productionTarget(event(), 'pull_request')).toThrow();
  });
  it.each([
    'https://evil.example', 'https://modern-backend-lab.vercel.app',
    'https://modern-backend-lab-git-main-zznam.vercel.app',
    'https://modern-backend-6719wa889-zznam.vercel.app.example.com',
    `${url}/path`, `${url}?secret=x`, `${url}#fragment`, `${url}:8443`,
    url.replace('https:', 'http:'), url.replace('https://', 'https://user:pass@'),
  ])('rejects an unsafe or mutable deployment URL: %s', unsafe => {
    const input = event(); input.client_payload.url = unsafe;
    expect(() => productionTarget(input, 'repository_dispatch')).toThrow();
  });
  it('rejects output injection and incomplete commit IDs', () => {
    const input = event(); input.client_payload.id = 'dpl_ok\nsha=other';
    expect(() => productionTarget(input, 'repository_dispatch')).toThrow();
    const short = event(); short.client_payload.git.sha = sha.slice(0, 7);
    expect(() => productionTarget(short, 'repository_dispatch')).toThrow();
  });
});

describe('remote deployment preflight', () => {
  const readiness = () => ({
    status: 'READY', deployment: { id, commitSha: sha },
    adapters: {
      postgres: { mode: 'IN_MEMORY_FALLBACK', status: 'FALLBACK_READY' },
      redis: { mode: 'IN_MEMORY_FALLBACK', status: 'FALLBACK_READY' },
    },
  });
  function mockReady(body = readiness()) {
    return vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body))));
  }
  it('checks the exact deployment and keeps authentication off redirects', async () => {
    vi.stubEnv('VERCEL_AUTOMATION_BYPASS_SECRET', 'test-only-credential');
    vi.stubEnv('E2E_EXPECTED_DEPLOYMENT_ID', id);
    vi.stubEnv('E2E_EXPECTED_COMMIT_SHA', sha);
    mockReady();
    await expect(verifyRemoteTarget(url)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledWith(new URL('/api/v1/ready', url), expect.objectContaining({
      redirect: 'error', headers: { 'x-vercel-protection-bypass': 'test-only-credential' },
    }));
  });
  it.each(['E2E_EXPECTED_DEPLOYMENT_ID', 'E2E_EXPECTED_COMMIT_SHA'])('refuses mismatched %s', key => {
    vi.stubEnv(key, 'wrong-release'); mockReady();
    return expect(verifyRemoteTarget(url)).rejects.toThrow(/does not match/);
  });
  it('refuses a live database before running experiments', async () => {
    const body = readiness(); body.adapters.postgres.mode = 'LIVE_DATABASE'; mockReady(body);
    await expect(verifyRemoteTarget(url)).rejects.toThrow(/ready simulator/);
  });
  it('does not leak credentials through errors or send them to another origin', async () => {
    vi.stubEnv('VERCEL_AUTOMATION_BYPASS_SECRET', 'test-only-credential');
    expect(() => protectionHeaders('https://evil.example')).toThrow(/immutable/);
    expect(() => protectionHeaders('https://modern-backend-lab.vercel.app')).toThrow(/immutable/);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('headers: test-only-credential')));
    await expect(verifyRemoteTarget(url)).rejects.toThrow('Remote readiness request failed; check deployment access and availability.');
  });
  it('retains public alias support when no bypass credential is configured', () => {
    vi.stubEnv('VERCEL_AUTOMATION_BYPASS_SECRET', '');
    expect(protectionHeaders('https://modern-backend-lab.vercel.app')).toEqual({});
  });
});

describe('offline browser catalog fixture', () => {
  it('loads only the three public catalogs from the selected deployment before starting the local site', async () => {
    vi.stubEnv('VERCEL_AUTOMATION_BYPASS_SECRET', 'test-only-credential');
    const request = vi.fn(async (target: URL) => Response.json({ from: target.pathname }));
    vi.stubGlobal('fetch', request);
    const catalogs = await loadOfflineCatalogs(currentUrl);
    const paths = ['/api/artifact-tools', '/api/playground', '/api/workbench'];
    expect([...catalogs.keys()].sort()).toEqual(paths);
    expect(request).toHaveBeenCalledTimes(paths.length);
    for (const path of paths) {
      expect(catalogs.get(path)).toEqual({ from: path });
      expect(request).toHaveBeenCalledWith(new URL(path, currentUrl), expect.objectContaining({
        headers: { 'x-vercel-protection-bypass': 'test-only-credential' }, redirect: 'error',
      }));
    }
  });

  it('reports an unavailable catalog at setup without exposing response bodies or native errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(new Response('private', { status: 403 }))));
    await expect(loadOfflineCatalogs(url)).rejects.toThrow(/^Cannot load offline catalog \/api\/[\w-]+ \(HTTP 403\)$/);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('private')));
    await expect(loadOfflineCatalogs(url)).rejects.toThrow(/^Cannot load offline catalog \/api\/[\w-]+$/);
  });
});

describe('protected browser setup', () => {
  it('retries a temporary connection error once on the same deployment', async () => {
    vi.stubEnv('VERCEL_AUTOMATION_BYPASS_SECRET', 'test-credential');
    const request = vi.fn().mockRejectedValueOnce(new Error('connection lost'))
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: {
        location: '/api/v1/ready', 'set-cookie': '_vercel_jwt=test.cookie; Secure; HttpOnly',
      } }));
    vi.stubGlobal('fetch', request);
    await expect(deploymentCookie(currentUrl)).resolves.toBe('test.cookie');
    expect(request).toHaveBeenCalledTimes(2);
    for (const [target, options] of request.mock.calls) {
      expect(target).toBe(currentUrl + '/api/v1/ready');
      expect(options.redirect).toBe('manual');
    }
  });

  it.each([401, 403, 307, 200, 503])('fails closed for HTTP %i without exposing headers', async status => {
    vi.stubEnv('VERCEL_AUTOMATION_BYPASS_SECRET', 'test-credential');
    const request = vi.fn(async () => new Response(null, { status, headers: status === 307
      ? { location: 'https://example.org/', 'set-cookie': '_vercel_jwt=test.cookie' } : {} }));
    vi.stubGlobal('fetch', request);
    await expect(deploymentCookie(currentUrl)).rejects.toThrow(/^Could not establish protected deployment browser access\.$/);
    expect(request).toHaveBeenCalledTimes(status === 503 ? 2 : 1);
  });

  it('redacts native errors and stops after two failed requests', async () => {
    vi.stubEnv('VERCEL_AUTOMATION_BYPASS_SECRET', 'test-credential');
    const request = vi.fn().mockRejectedValue(new Error('test-credential'));
    vi.stubGlobal('fetch', request);
    await expect(deploymentCookie(currentUrl)).rejects.toThrow(/^Could not establish protected deployment browser access\.$/);
    expect(request).toHaveBeenCalledTimes(2);
  });
});
