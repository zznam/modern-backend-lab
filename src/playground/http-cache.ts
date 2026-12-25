import { action, choiceField, defineLab, intField, reject, textField, rule } from './model.js';

type Locale = 'en' | 'vi';
type Representation = { body: string; etag: string };
type CachePolicy = { maxAge: number; staleIfError: number; store: boolean };
type OriginVariant = Representation & { revision: number; policy: CachePolicy };
type CacheEntry = Representation & CachePolicy & { storedAt: number };
type ReadMode = 'normal' | 'validate' | 'cache-only';
type Response = {
  locale: Locale; status: number; originStatus: number | null; source: string;
  etag: string | null; body: string | null; age: number | null;
};
type Cache = {
  now: number; online: boolean; origin: Record<Locale, OriginVariant>;
  entries: Partial<Record<Locale, CacheEntry>>; lastResponse: Response | null;
};

function variant(locale: Locale, body: string): OriginVariant {
  return { body, etag: `"${locale}-1"`, revision: 1, policy: { maxAge: 10, staleIfError: 5, store: true } };
}

function read(state: Cache, locale: Locale, mode: ReadMode, ifNoneMatch?: string): string {
  const entry = state.entries[locale];
  const age = entry ? state.now - entry.storedAt : 0;
  function respond(source: string, originStatus: number | null, representation: Representation | undefined, responseAge: number | null) {
    let status: number;
    if (!representation) status = mode === 'cache-only' ? 504 : 503;
    else status = ifNoneMatch === representation.etag ? 304 : 200;
    state.lastResponse = {
      locale, status, originStatus, source, etag: representation?.etag ?? null,
      body: status === 200 && representation ? representation.body : null, age: responseAge,
    };
    const upstream = originStatus === null ? 'No origin request.' : `Origin returned ${originStatus}.`;
    return `${locale} · ${source}. ${upstream} Client received ${status}.`;
  }

  if (entry && age < entry.maxAge && mode !== 'validate') return respond('Fresh cache hit', null, entry, age);
  if (mode === 'cache-only') return respond('No fresh cached response', null, undefined, null);
  if (!state.online) {
    if (mode === 'normal' && entry && entry.staleIfError > 0 && age <= entry.maxAge + entry.staleIfError) {
      return respond('Stale response on origin error', 503, entry, age);
    }
    return respond('Origin unavailable', 503, undefined, null);
  }

  const origin = state.origin[locale];
  const unchanged = entry?.etag === origin.etag;
  const representation = unchanged ? entry : origin;
  if (origin.policy.store) {
    state.entries[locale] = { body: representation.body, etag: representation.etag, ...origin.policy, storedAt: state.now };
  } else {
    delete state.entries[locale];
  }
  const source = unchanged ? 'Validated cached representation' : 'Fetched representation';
  return respond(source, unchanged ? 304 : 200, representation, 0);
}

const cache = action<Cache>;
const localeField = choiceField('locale', 'Language variant', 'en', ['en', 'vi']);
export const httpCache = defineLab<Cache>({
  id: 'http-cache', title: 'HTTP cache revalidation', area: 'Traffic management',
  description: 'Follow two language variants of one resource through a shared cache. Compare freshness, validator round trips and stale responses during an origin outage using a logical clock.',
  initial: () => ({ now: 0, online: true, origin: { en: variant('en', 'In stock'), vi: variant('vi', 'Còn hàng') }, entries: {}, lastResponse: null }),
  invariants: [
    rule('A response marked no-store is never kept', s => Object.values(s.entries).every(entry => !entry || entry.store)),
    rule('One entity tag never names two bodies', s => (['en', 'vi'] as const).every(locale =>
      s.entries[locale]?.etag !== s.origin[locale].etag || s.entries[locale]?.body === s.origin[locale].body)),
  ],
  actions: [
    cache('get', 'Fetch through the cache', 'Use a fresh entry directly. Otherwise contact the origin, sending the stored ETag when available.', [localeField], (s, a) => read(s, a.locale as Locale, 'normal')),
    cache('revalidate', 'Force validation', 'Model a request with no-cache. Contact the origin even for a fresh entry. A matching ETag refreshes its storage time.', [localeField], (s, a) => read(s, a.locale as Locale, 'validate')),
    cache('conditional-get', 'Send a client validator', 'Enter one exact ETag from an earlier response. A matching representation returns 304 to the client with no response body.',
      [localeField, textField('etag', 'Client ETag', '"en-1"')], (s, a) => read(s, a.locale as Locale, 'normal', String(a.etag))),
    cache('cache-only', 'Request only cached data', 'Skip the origin and require a fresh response. A missing or stale language variant yields 504.', [localeField], (s, a) => read(s, a.locale as Locale, 'cache-only')),
    cache('publish', 'Publish an origin revision', 'Change a language variant and issue a new ETag. Existing cached copies keep their current freshness lifetime.',
      [localeField, textField('body', 'New response body', 'Sold out')], (s, a) => {
        const locale = a.locale as Locale;
        const origin = s.origin[locale];
        const body = String(a.body);
        if (body === origin.body) reject('Provide a changed response body.');
        origin.body = body;
        origin.etag = `"${locale}-${++origin.revision}"`;
        return `Published ${locale} with validator ${origin.etag}.`;
      }),
    cache('policy', 'Set origin cache directives', 'Set max-age, stale-if-error and storage permission for the next origin responses. A zero error window disables stale fallback.',
      [localeField, intField('maxAge', 'Fresh lifetime (seconds)', 10, 0, 3600), intField('staleIfError', 'Error window (seconds)', 5, 0, 3600),
        choiceField('storage', 'Storage directive', 'public', ['public', 'no-store'])], (s, a) => {
        s.origin[a.locale as Locale].policy = { maxAge: Number(a.maxAge), staleIfError: Number(a.staleIfError), store: a.storage === 'public' };
        return `Next ${a.locale} origin response uses ${a.storage}, max-age=${a.maxAge} and stale-if-error=${a.staleIfError}.`;
      }),
    cache('advance', 'Age the cached variants', 'Move the logical clock. An entry becomes stale when its age reaches max-age.', [intField('seconds', 'Elapsed seconds', 10, 1, 3600)], (s, a) => {
      s.now += Number(a.seconds);
      return `Clock advanced to ${s.now} seconds.`;
    }),
    cache('availability', 'Change origin availability', 'An offline origin returns 503. A shared cache can still serve fresh entries and eligible stale entries.',
      [choiceField('status', 'Origin state', 'offline', ['offline', 'online'])], (s, a) => {
        s.online = a.status === 'online';
        return `The origin is ${a.status}.`;
      }),
    cache('purge', 'Purge a cached variant', 'Evict the selected language from the shared cache without changing its origin representation.', [localeField], (s, a) => {
      const locale = a.locale as Locale;
      if (!s.entries[locale]) reject('Fetch this variant before purging it.');
      delete s.entries[locale];
      return `Purged the cached ${locale} representation.`;
    }),
  ],
  example: [{ action: 'get' }, { action: 'advance' }, { action: 'get' }, { action: 'publish' }, { action: 'get' }, { action: 'revalidate' }],
});
