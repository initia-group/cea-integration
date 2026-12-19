/**
 * Which cookies the browser sends with a cross-site request:
 * - `browser`: those current browsers send (SameSite, RFC 6265bis), see `crossSiteVerdict`;
 * - `all`: every cookie of the application's origin, so that a check's verdict
 *   does not depend on the cookies' SameSite attributes (#299).
 */
export type CookieRules = 'browser' | 'all';

/** A cookie the browser did not send with a request, and why. */
export interface WithheldCookie {
  readonly name: string;
  readonly reason: string;
}

interface StoredCookie {
  readonly value: string;
  /** The SameSite attribute as written, lower-cased; undefined without one or with an unknown value. */
  readonly sameSite: 'strict' | 'lax' | 'none' | undefined;
  readonly secure: boolean;
}

/** How a request reaches the application: from its own pages, or from the issuer's site. */
export type RequestSite = 'same-site' | 'cross-site';

/** The methods the browser sends requests with. */
type Method = 'GET' | 'POST';

/** How the browser sends a request: a `form` is posted, otherwise the request is a `GET`. */
export interface RequestOptions {
  readonly form?: URLSearchParams;
  /** `cross-site` for a request from the issuer's site, as the delivery of an authorization response is; default `same-site`. */
  readonly site?: RequestSite;
}

/** The application's answer to a request, with the cookies the browser withheld from it under the rules `browser`. */
export interface BrowserResponse {
  readonly response: Response;
  readonly withheld: readonly WithheldCookie[];
}

/**
 * Whether a browser keeps a cookie set with these attributes: Chrome, Edge
 * and Firefox reject a `SameSite=None` cookie without `Secure` when it is set,
 * so it neither enters the jar nor replaces a cookie of the same name (#299).
 */
const rejectedWhenSet = (cookie: Omit<StoredCookie, 'value'>): boolean => cookie.sameSite === 'none' && !cookie.secure;

/**
 * Whether a browser sends the cookie with a cross-site top-level request of
 * the given method; a reason when it does not. Current browsers' rules (#299):
 * - `SameSite=None` is sent cross-site; it is stored only with `Secure`, see
 *   `rejectedWhenSet`;
 * - `SameSite=Strict` is never sent cross-site;
 * - `SameSite=Lax` is sent with a top-level `GET` (the redirect of the response
 *   mode `query`), not with a `POST` (the form of the response mode `form_post`);
 * - a cookie without the attribute is `Lax`, as in Chrome and Edge ("Lax by
 *   default"). Chrome's "Lax+POST" exception, which sends such a cookie with a
 *   top-level `POST` for 2 minutes after it was set, is not applied: Chrome
 *   documents it as a temporary mitigation, and a sign-in at CEA (password,
 *   second factor, account selection) can take longer than 2 minutes.
 */
function crossSiteVerdict(name: string, cookie: StoredCookie, method: Method): WithheldCookie | undefined {
  if (cookie.sameSite === 'none') return undefined;
  if (cookie.sameSite === 'strict') {
    return { name, reason: `${name} is SameSite=Strict, which browsers never send with a cross-site request.` };
  }
  if (method === 'GET') return undefined;
  return { name, reason: cookie.sameSite === 'lax'
    ? `${name} is SameSite=Lax, which browsers send with a cross-site POST only when it is SameSite=None; Secure.`
    : `${name} has no SameSite attribute, which Chrome treats as SameSite=Lax and withholds from a cross-site POST; ` +
      'mark it SameSite=None; Secure.' };
}

const cookieAttributes = (attributes: readonly string[]): Omit<StoredCookie, 'value'> & { readonly removed: boolean } => {
  let sameSite: StoredCookie['sameSite'];
  let secure = false;
  let removed = false;
  for (const attribute of attributes) {
    const [key = '', value = ''] = attribute.split('=').map((part) => part.trim());
    const lower = key.toLowerCase();
    if (lower === 'secure') secure = true;
    else if (lower === 'samesite') {
      const mode = value.toLowerCase();
      // An unknown value counts as no attribute (RFC 6265bis).
      sameSite = mode === 'strict' || mode === 'lax' || mode === 'none' ? mode : undefined;
    } else if ((lower === 'max-age' && Number(value) <= 0) || (lower === 'expires' && Date.parse(value) <= Date.now())) {
      removed = true;
    }
  }
  return { sameSite, secure, removed };
};

/**
 * A browser stand-in for the application's origin: keeps its cookies and
 * never follows redirects on its own. Cookies are kept by name only and also
 * over `http`, so that `__Host-`/`Secure` cookies of a local application work,
 * as browsers treat `http://localhost` as a secure context.
 */
export class Browser {
  private readonly cookies = new Map<string, StoredCookie>();
  /** Cookies rejected when set under the rules `browser`, reported as withheld from every request to the application. */
  private readonly rejected = new Map<string, WithheldCookie>();

  constructor(private readonly origin: string, private readonly rules: CookieRules = 'all') {}

  /** Sends a request; cookies go only to the application's origin. */
  async request(url: string, options: RequestOptions = {}): Promise<BrowserResponse> {
    const sent = await this.send(url, options);
    // Free the connection; callers look at status and headers only.
    await sent.response.arrayBuffer().catch(() => undefined);
    return sent;
  }

  /** Sends a GET request and reads the page it answers with. */
  async page(url: string): Promise<{ readonly response: Response; readonly html: string }> {
    const { response } = await this.send(url, {});
    return { response, html: await response.text().catch(() => '') };
  }

  private async send(url: string, options: RequestOptions): Promise<BrowserResponse> {
    const target = new URL(url);
    const ownOrigin = target.origin === this.origin;
    const method: Method = options.form === undefined ? 'GET' : 'POST';
    const headers: Record<string, string> = { accept: 'text/html,application/json' };
    const { sent, withheld } = ownOrigin ? this.cookiesFor(options.site ?? 'same-site', method) : { sent: [], withheld: [] };
    if (sent.length > 0) headers['cookie'] = sent.join('; ');
    if (options.form !== undefined) headers['content-type'] = 'application/x-www-form-urlencoded';
    const response = await fetch(target, { method, headers,
      ...(options.form === undefined ? {} : { body: options.form.toString() }), redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    if (ownOrigin) this.store(response.headers.getSetCookie());
    return { response, withheld };
  }

  private cookiesFor(site: RequestSite, method: Method): { readonly sent: readonly string[]; readonly withheld: readonly WithheldCookie[] } {
    const sent: string[] = [];
    // A rejected cookie is reported unless an earlier cookie of its name is still kept and sent.
    const withheld: WithheldCookie[] = [...this.rejected.values()].filter((cookie) => !this.cookies.has(cookie.name));
    for (const [name, cookie] of this.cookies) {
      const verdict = this.rules === 'browser' && site === 'cross-site' ? crossSiteVerdict(name, cookie, method) : undefined;
      if (verdict === undefined) sent.push(`${name}=${cookie.value}`);
      else withheld.push(verdict);
    }
    return { sent, withheld };
  }

  private store(setCookies: readonly string[]): void {
    for (const header of setCookies) {
      const [pair, ...attributes] = header.split(';').map((part) => part.trim());
      const separator = pair?.indexOf('=') ?? -1;
      if (pair === undefined || separator <= 0) continue;
      const name = pair.slice(0, separator);
      const { removed, ...rest } = cookieAttributes(attributes);
      if (this.rules === 'browser' && rejectedWhenSet(rest)) {
        this.rejected.set(name, { name, reason: `${name} is SameSite=None without Secure, which browsers reject when it is set.` });
        continue;
      }
      this.rejected.delete(name);
      if (removed) this.cookies.delete(name);
      else this.cookies.set(name, { value: pair.slice(separator + 1), ...rest });
    }
  }
}
