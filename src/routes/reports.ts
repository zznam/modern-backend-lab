/** Reports from outside: violations of the Content Security Policy, and where to send security problems. */
import { apiRoutes } from './api-routes.js';
import { InputError, objectInput } from '../http-validation.js';
import { ContextLogger } from '../04-devops-reliability/observability/logger.js';
import { cspViolationsTotal } from '../04-devops-reliability/observability/metrics.js';
import type { AppRuntime } from '../app-runtime.js';

export const CSP_REPORT_PATH = '/api/csp-reports';
export const CSP_REPORT_TYPES = ['application/csp-report', 'application/reports+json', 'application/json'];

/** Anyone can post a report, so only known names may become metric labels. */
const DIRECTIVES = new Set([
  'default-src', 'script-src', 'script-src-elem', 'script-src-attr', 'style-src', 'style-src-elem', 'style-src-attr', 'img-src', 'font-src',
  'connect-src', 'worker-src', 'object-src', 'media-src', 'frame-src', 'child-src', 'manifest-src', 'base-uri', 'form-action', 'frame-ancestors',
]);

/** Keeps origin and path. Queries, fragments and credentials can hold personal data. */
export function withoutQuery(value: unknown): string {
  if (typeof value !== 'string') return 'unknown';
  // Browsers also send plain words here, such as `inline`, `eval` and `data`.
  if (/^[a-z-]{1,40}$/.test(value)) return value;
  if (!URL.canParse(value)) return 'unknown';
  const { protocol, origin, pathname } = new URL(value);
  // Such as data: and blob:, whose content is in the path.
  return (/^(?:https?|wss?):$/.test(protocol) ? origin + pathname : protocol).slice(0, 300);
}

interface Violation { directive: string; blocked: string; page: string }

/** Reads both formats: one `csp-report` object, and the list of the newer Reporting API. */
export function readViolations(body: unknown): Violation[] {
  if (Array.isArray(body)) {
    if (body.length > 20) throw new InputError('Send at most 20 reports at once');
    return body.map(item => objectInput(item, 'Report')).filter(item => item.type === 'csp-violation').map(item => {
      const report = objectInput(item.body, 'Report body');
      return violation(report.effectiveDirective, report.blockedURL, report.documentURL);
    });
  }
  const report = objectInput(objectInput(body, 'Report')['csp-report'], 'csp-report');
  return [violation(report['effective-directive'] ?? report['violated-directive'], report['blocked-uri'], report['document-uri'])];
}

function violation(directive: unknown, blocked: unknown, page: unknown): Violation {
  // Older browsers send the whole directive: `script-src 'self'`.
  const name = typeof directive === 'string' ? directive.trim().split(/\s/)[0]!.toLowerCase() : '';
  return { directive: DIRECTIVES.has(name) ? name : 'other', blocked: withoutQuery(blocked), page: withoutQuery(page) };
}

const DAY = 24 * 3600 * 1000;

export function reportsRouter(runtime: AppRuntime) {
  const router = apiRoutes();
  // Browsers send these by themselves, without a key.
  router.post(CSP_REPORT_PATH, 'public', (req, res) => {
    for (const found of readViolations(req.body)) {
      cspViolationsTotal.inc({ directive: found.directive });
      ContextLogger.warn('Content Security Policy violation', { ...found });
    }
    res.status(204).end();
  });

  // RFC 9116. The date moves on by itself, and stays the same for a day so the file can be cached.
  router.get('/.well-known/security.txt', 'public', (_req, res) => {
    const expires = new Date((Math.floor(Date.now() / DAY) + 180) * DAY).toISOString();
    res.type('text/plain').setHeader('Cache-Control', 'public, max-age=86400');
    res.send(`Contact: ${runtime.config.securityContact}\nExpires: ${expires}\nPreferred-Languages: en\nPolicy: https://github.com/zznam/modern-backend-lab/blob/main/SECURITY.md\n`);
  });
  return router.build();
}
