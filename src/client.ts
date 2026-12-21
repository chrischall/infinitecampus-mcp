import { lstat, realpath } from 'fs/promises';
import { basename, dirname, join, resolve } from 'path';
import {
  assertPathWithinRoots,
  cancellableSleep,
  createThrottle,
  detectEdgeBlock,
  parseRetryAfterMs,
  RateLimitedError,
  type Throttle,
  assertNotEdgeBlocked,
  FileWriteRefusedError,
  parseCookieJar,
  truncateErrorMessage,
  withAmbientCancellation,
  writeFileSafe,
  messageOf,
} from '@chrischall/mcp-utils';
import { createCookieSessionManager, type CookieSessionManager } from '@chrischall/mcp-utils/session';
import { resolveDownloadDir, type Account } from './config.js';
import { createSessionCache, reportCacheWriteFailure } from './session-cache.js';

/** Cookie session for one district, minted by verify.jsp or a CUPS switch. */
interface ICSession {
  cookieHeader: string;    // serialized "name=value; name2=value2" header
  xsrfToken: string;       // XSRF-TOKEN value for X-XSRF-TOKEN request header
}

export interface DisplayOptions { [key: string]: boolean; }

interface LinkedAccount {
  districtName: string;
  clientId: string;
  districtLoginUrl: string;
  appName: string;
  userId: number;
  state: string;
}

const SESSION_TTL_MS = 5 * 60 * 60 * 1000; // 5h, slightly under IC's typical 6h

/**
 * Light pacing between API request starts, so a burst of reads (a roster per
 * district, several tools at once) reaches the portal spaced rather than
 * together.
 */
export const DEFAULT_MIN_INTERVAL_MS = 250;
/** Retries after a 429. Bounded so a call still finishes promptly. */
export const MAX_RATE_LIMIT_RETRIES = 2;
/** Longest single wait before a retry, whatever `Retry-After` asks for. */
export const MAX_RATE_LIMIT_WAIT_MS = 5_000;
/** Wait before retry N (1-based) is N times this when no `Retry-After` is sent. */
const RATE_LIMIT_BACKOFF_MS = 1_000;

/**
 * Whether a failed response is a CDN/WAF refusal page rather than IC's own
 * answer (chrischall/mcp-host#1015). Nothing judged the session, so it must
 * not be treated as an expiry. Reads a clone, leaving the caller's body intact.
 */
async function isEdgeBlocked(res: Response): Promise<boolean> {
  return detectEdgeBlock({ body: await cloneText(res), headers: res.headers, status: res.status }) !== null;
}

/** A clone's body text ('' when unreadable), leaving the caller's body intact. */
function cloneText(res: Response): Promise<string> {
  return res.clone().text().catch(() => '');
}

export interface RequestOpts {
  method?: 'GET' | 'POST';
  body?: BodyInit;
  headers?: Record<string, string>;
  responseType?: 'json' | 'text';
}

export class ICClient {
  private accounts = new Map<string, Account>();
  /**
   * One CookieSessionManager per district (primary + each discovered linked
   * district). The manager owns the session lifecycle: single-flight login,
   * `withSession` exactly-one 401 replay, `invalidate()`, permanent-error
   * caching, proactive `maxAgeMs` (SESSION_TTL_MS) expiry, and — for linked
   * districts — the CUPS-minted session installed via `seed()` during
   * discovery.
   */
  private managers = new Map<string, CookieSessionManager<ICSession>>();
  private linkedTo = new Map<string, string>(); // linkedDistrictName → primaryDistrictName
  private primaryName: string;
  private featuresCache = new Map<string, { data: DisplayOptions; fetchedAt: number }>();
  /** Campus version per district, read once. A failed read is dropped, to be retried after VERSION_RETRY_MS. */
  private versions = new Map<string, Promise<string | null>>();
  /** When each district's last version read failed — see VERSION_RETRY_MS. */
  private versionFailedAt = new Map<string, number>();
  /**
   * True when the primary account has empty creds (fetchproxy mode). The
   * client uses pre-loaded cookies in place of the `verify.jsp` POST and
   * cannot re-login when those cookies expire — the user must re-sign-in
   * in the browser. CUPS linked-district discovery still runs lazily on
   * first call to `ensureDiscovery()`.
   */
  private fetchproxyMode = false;
  /**
   * Whether CUPS linked-district discovery has run IN THIS PROCESS. Not "is
   * there a session" — a session restored from the on-disk cache is real while
   * discovery has not run, and conflating the two leaves linked districts
   * invisible. See {@link InfiniteCampusClient.ensureDiscovery}.
   */
  private discoveryDone = false;
  /**
   * The in-flight discovery, so concurrent callers await the SAME one.
   *
   * A bare boolean is not enough: `discoveryDone` flips as soon as the CUPS
   * probe answers, but `accounts`/`linkedTo` are only populated further down.
   * A second request for a linked district landing in that window would read
   * the flag as done, find `accounts` still empty, and throw
   * UnknownDistrictError for a district that was moments from existing.
   */
  private discoveryInFlight: Promise<void> | null = null;
  /**
   * The session the last discovery attempt used.
   *
   * `login()` runs discovery on every fresh mint. If that probe fails without
   * latching, `ensureDiscovery` would immediately re-probe with the very same
   * session and fail identically — two requests for one answer. Retrying is
   * right; retrying the same session inside one call is not.
   */
  private lastDiscoverySession: ICSession | null = null;
  /**
   * fetchproxy lift. Called by the primary manager's login — on the first
   * request AND on every renewal, which is what keeps the path alive past
   * JSESSIONID's idle timeout.
   */
  private refreshSession: (() => Promise<ICSession>) | null = null;

  /**
   * `refreshSession` is the fetchproxy escape hatch: when set, it REPLACES
   * the `verify.jsp` POST as the way this client mints a primary session.
   * It is called lazily on the first request and again on every expiry, so a
   * lapsed servlet session recovers by re-reading the browser rather than
   * dead-ending. CUPS linked-district discovery still runs on first request.
   *
   * It must re-read the browser each time rather than return a captured
   * value: JSESSIONID lapses on a short idle timer and the account has no
   * credentials to fall back on.
   */
  /** Spaces every API request start (re-login replays and retries included). */
  private throttle: Throttle;
  private sleep: (ms: number) => Promise<void>;

  constructor(
    account: Account,
    opts: {
      refreshSession?: () => Promise<ICSession>;
      /** Minimum spacing between API request starts (default {@link DEFAULT_MIN_INTERVAL_MS}). */
      minIntervalMs?: number;
      /** Wait used between rate-limit retries — injectable for tests. */
      sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {
    this.throttle = createThrottle({ minIntervalMs: opts.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS });
    this.sleep = (ms) => cancellableSleep(ms, opts.sleep);
    this.accounts.set(account.name, account);
    this.primaryName = account.name;
    // BEFORE makeManager: it reads `fetchproxyMode` to decide what a cached
    // record binds to. Setting it afterwards left the primary manager built with
    // browserBacked:false, and fetchproxy accounts carry empty credentials — so
    // the binding came back null and the mode this cache helps MOST was the one
    // mode that never got one.
    if (opts.refreshSession) {
      this.refreshSession = opts.refreshSession;
      this.fetchproxyMode = true;
    }
    this.managers.set(account.name, this.makeManager(account));
  }

  /**
   * Build the per-district CookieSessionManager.
   *
   * - `maxAgeMs: SESSION_TTL_MS` makes `ensure()` proactively invalidate and
   *   re-login a session older than 5h (single-flight), replacing IC's old
   *   hand-rolled `ensureFresh` wrapper. `now` reads `Date.now` at call time so
   *   the clock stays mockable in tests.
   * - `isPermanentError` caches the one config error the process can never
   *   recover from (fetchproxy no-creds) so `ensure()` fails fast instead of
   *   pointlessly retrying a login that can never succeed.
   * - `onReplayLoginError` rethrows the re-login failure from `withSession`'s
   *   expiry-replay path. By default that failure is swallowed and the stale
   *   401 returned; rethrowing surfaces the actionable error (e.g. fetchproxy's
   *   "sign back into your IC portal in the browser") to the caller instead of
   *   a generic SessionExpiredError — the behavior IC's `lastLoginError`
   *   bookkeeping used to provide.
   */
  private makeManager(account: Account): CookieSessionManager<ICSession> {
    // PRIMARY ONLY. A linked district's session is seeded by the primary's
    // discovery and has no `linkedTo` entry behind it until that runs, so a
    // linked record restored on its own would be a session belonging to nothing.
    // Caching the primary is what makes the expensive part free; discovery
    // re-runs from the restored session and re-establishes the rest.
    const cache =
      account.name === this.primaryName
        ? createSessionCache({
            district: account.name,
            baseUrl: account.baseUrl,
            username: account.username,
            password: account.password,
            browserBacked: this.fetchproxyMode,
          })
        : null;

    return createCookieSessionManager<ICSession>({
      login: () => this.login(account),
      persistence: cache ?? undefined,
      onPersistError: reportCacheWriteFailure,
      isExpired: (res) => this.detectExpiredSession(account.name, res),
      isPermanentError: (e) => e instanceof AuthFailedError && e.permanent,
      maxAgeMs: SESSION_TTL_MS,
      now: () => Date.now(),
      onReplayLoginError: (err) => { throw err; },
    });
  }

  /**
   * `isExpired` predicate for `withSession`: a 401 means the session died.
   * Side effect for linked districts: the shared CUPS SSO umbrella died with
   * it, so drop the primary and every *sibling* linked session too — the
   * linked district's re-login (via `login()`'s linked branch) then re-logs
   * the primary in, whose discovery re-establishes all of them. `withSession`
   * invalidates the requesting district itself. Mirrors the old hand-rolled
   * doRequest 401 handling.
   *
   * A 401 that is a CDN/WAF refusal page is NOT an expiry: returning false
   * here (rather than leaning on withSession's own edge check, which runs
   * only AFTER this predicate) keeps the primary and sibling sessions alive.
   */
  private async detectExpiredSession(district: string, res: Response): Promise<boolean> {
    if (res.status !== 401) return false;
    if (await isEdgeBlocked(res)) return false;
    const primaryName = this.linkedTo.get(district);
    if (primaryName) {
      this.managers.get(primaryName)!.invalidate();
      for (const linked of this.linkedTo.keys()) {
        if (linked !== district) this.managers.get(linked)!.invalidate();
      }
    }
    return true;
  }

  async ensureDiscovery(): Promise<void> {
    const session = await this.managers.get(this.primaryName)!.ensure();
    // This used to be a no-op, resting on "a cached primary session means
    // discovery already ran for it". That held while the only cache was in
    // memory: a session in hand implied THIS process had minted it, and every
    // mint runs discovery. A session RESTORED from disk breaks it — the session
    // is real, discovery never ran here, and `accounts`/`linkedTo` are empty,
    // so linked districts would silently not exist.
    //
    // Tracking it explicitly is the fix, and it is the right shape regardless
    // of persistence: the invariant is "discovery has run in this process",
    // which is now stated rather than inferred from a side effect.
    if (this.discoveryDone) return;
    // ORDER MATTERS. The in-flight check comes first: a concurrent caller must
    // AWAIT a discovery already running, not skip it — returning early would
    // let it proceed on a half-populated `accounts` and throw
    // UnknownDistrictError for a district that was moments from existing. The
    // same-session guard below returns early by design, so putting it first
    // would reintroduce exactly that race.
    if (this.discoveryInFlight !== null) {
      await this.discoveryInFlight;
      return;
    }
    // Cleared on settle so a transiently-failed probe can be retried later.
    // Non-null like every other primary lookup in this file: the constructor
    // registers the primary account and sets primaryName from it.
    const primary = this.accounts.get(this.primaryName)!;
    const manager = this.managers.get(this.primaryName)!;
    this.discoveryInFlight = (async () => {
      // Reaching here means discovery has not latched. Both routes out are the
      // same: get a FRESH session, because `login()` runs discovery itself on
      // every mint — so re-minting IS the retry. Coverage made that plain, by
      // showing the explicit re-probes this once had were unreachable: the
      // latch was always already set by login's own discovery.
      if (this.lastDiscoverySession === session) {
        // Already probed this exact session and it did not latch, so it is
        // spent. A re-mint (after the failed probe invalidated it) runs
        // discovery against the new one.
        await manager.ensure();
        return;
      }

      if (await this.discoverLinkedDistricts(primary, session)) return;

      // The probe rejected that session, so it has just been invalidated.
      // Re-minting here rather than on the NEXT call is the whole point: before
      // this, the first ic_list_districts after a restart silently omitted
      // linked districts and the first request('<linked>') threw
      // UnknownDistrictError. Once — login's discovery either succeeds or the
      // problem is not staleness.
      await manager.ensure();
    })().finally(() => {
      this.discoveryInFlight = null;
    });
    await this.discoveryInFlight;
  }

  /**
   * `primary` — the configured account's own district (IC_DISTRICT), the one
   * the credentials sign into. `linked` — a district found by CUPS discovery
   * THROUGH the primary's session. The two are mutually exclusive, so the
   * primary always reads `linked: false`; neither flag reports session health.
   */
  listDistricts(): { name: string; baseUrl: string; primary: boolean; linked: boolean }[] {
    return [...this.accounts.values()].map((a) => ({
      name: a.name,
      baseUrl: a.baseUrl,
      primary: a.name === this.primaryName,
      linked: this.linkedTo.has(a.name),
    }));
  }

  /**
   * Fetch the per-structure displayOptions feature-flag allowlist for a student.
   * Results are cached per (district, structureID) for the duration of the
   * session TTL — flags rarely change mid-session and the call costs ~1 RT.
   */
  async getFeatures(
    district: string, structureID: number, studentId: string,
  ): Promise<DisplayOptions> {
    const key = `${district}:${structureID}`;
    const cached = this.featuresCache.get(key);
    if (cached && Date.now() - cached.fetchedAt < SESSION_TTL_MS) return cached.data;
    const data = await this.request<DisplayOptions>(
      district,
      `/campus/api/portal/displayOptions/${structureID}?personID=${encodeURIComponent(studentId)}`,
    );
    this.featuresCache.set(key, { data, fetchedAt: Date.now() });
    return data;
  }

  async request<T>(district: string, path: string, opts: RequestOpts = {}): Promise<T> {
    const account = await this.resolveAccount(district);
    await this.managers.get(account.name)!.ensure();
    try {
      return await this.doRequest<T>(account, path, opts);
    } catch (e) {
      // A 5xx is the failure most likely to be a Campus release changing
      // behaviour under us (#253), so it carries the version into the report.
      if (e instanceof PortalUnreachableError) e.setCampusVersion(await this.campusVersion(account.name));
      throw e;
    }
  }

  /**
   * The district's Campus version (e.g. "2635.16"), or null when it cannot be
   * read. DIAGNOSTIC ONLY — nothing chooses behaviour by it. The only place IC
   * states it is the parent login page footer ("Version:Campus-2635.16"),
   * which needs no session, so this works in fetchproxy mode too and never
   * touches a district's cookies.
   */
  campusVersion(district: string): Promise<string | null> {
    const account = this.accounts.get(district);
    if (!account) return Promise.resolve(null);
    const failedAt = this.versionFailedAt.get(account.name);
    if (failedAt !== undefined && Date.now() - failedAt < VERSION_RETRY_MS) return Promise.resolve(null);
    let pending = this.versions.get(account.name);
    if (!pending) {
      pending = fetchCampusVersion(account).then((v) => {
        if (v === null) {
          this.versions.delete(account.name);
          this.versionFailedAt.set(account.name, Date.now());
        }
        return v;
      });
      this.versions.set(account.name, pending);
    }
    return pending;
  }

  /**
   * The account for `district`, running CUPS discovery once on a miss.
   *
   * Cold-start: linked districts are only added to the accounts map after
   * primary login + CUPS discovery. If the caller asks for a linked district
   * before any other request triggered login, we'd otherwise throw
   * UnknownDistrictError despite the district being valid. Shared by request()
   * and download() — download() once looked the map up directly, so a linked
   * district's document failed on a cold start (fleet-audit#142).
   */
  private async resolveAccount(district: string): Promise<Account> {
    let account = this.accounts.get(district);
    if (!account) {
      await this.ensureDiscovery();
      account = this.accounts.get(district);
      if (!account) throw new UnknownDistrictError(district, [...this.accounts.keys()]);
    }
    return account;
  }

  private async login(account: Account): Promise<ICSession> {
    // Linked districts have no real credentials of their own — they hold
    // synthetic '(linked)' placeholders and are authenticated by the primary's
    // CUPS SSO switch, not by their own verify.jsp. Whether the linked session
    // expired by TTL or by 401 (detectExpiredSession dropped the primary in
    // that case), re-auth through the primary: refresh it, which re-runs
    // discoverLinkedDistricts and `seed()`s a fresh session into this
    // district's manager — POSTing the placeholder creds to verify.jsp would
    // instead yield a misleading password-error.
    //
    // This runs as the linked manager's `login`, which `ensure()` only invokes
    // after invalidating any stale session — so `current` is `undefined` on
    // entry and becomes non-undefined ONLY if the primary refresh re-ran
    // discovery and seeded us. If the primary was still fresh (or discovery
    // failed to restore this district), `current` stays undefined — surface a
    // clear error rather than handing callers a dead session.
    const primaryName = this.linkedTo.get(account.name);
    if (primaryName) {
      await this.managers.get(primaryName)!.ensure();
      const restored = this.managers.get(account.name)!.current;
      if (!restored) {
        throw new AuthFailedError(
          account.name,
          'linked-district session could not be re-established via the primary district',
          { credentialHint: false },
        );
      }
      return restored;
    }

    // fetchproxy mode: mint the primary session by re-reading the browser
    // instead of POSTing to verify.jsp. This runs on EVERY login, not just
    // the first — a lapsed JSESSIONID recovers by lifting the live session
    // the browser still holds, which is the whole point.
    if (this.refreshSession) {
      const session = await this.refreshSession();
      // Mirror mintSessionCookie(): a primary re-mint re-runs CUPS discovery
      // so linked districts get re-seeded. Without this a linked district
      // could never recover — its login() defers to the primary and then
      // reads `current`, which would stay unset because the primary's mint
      // short-circuited past discovery. By construction we only reach here
      // for the primary (linked districts return early above).
      await this.discoverLinkedDistricts(account, session);
      return session;
    }

    // fetchproxy mode: empty primary creds, can't post to verify.jsp.
    // The user must re-sign-in in the browser (and the next process start
    // will pick up the fresh cookies). Marked permanent: the manager caches
    // and rethrows this instead of retrying a login that can never succeed.
    if (!account.username || !account.password) {
      throw new AuthFailedError(
        account.name,
        'session expired and no IC_USERNAME/IC_PASSWORD set — ' +
          'sign back into your IC portal in the browser, or set IC_USERNAME/IC_PASSWORD',
        { permanent: true },
      );
    }

    // ic_parent_api's pattern: single POST to verify.jsp, let the response
    // set cookies. No pre-login GET needed (unlike OFW's Spring Security).
    // Credentials go in the urlencoded form body, NOT the URL query string —
    // query-string creds land in proxy/LB/server access logs even over HTTPS.
    // Mirrors the CUPS switch POST body construction against the same host.
    const postRes = await icFetch(
      `${account.baseUrl}/campus/verify.jsp?nonBrowser=true`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          username: account.username,
          password: account.password,
          appName: account.district,
          portalLoginPage: 'parents',
        }).toString(),
      },
    );

    if (postRes.status >= 500) throw new PortalUnreachableError(account.name, postRes.status);

    // IC's verify.jsp returns 200 with an <AUTHENTICATION>X</AUTHENTICATION>
    // body where X is the auth state (success / password-error / account-locked
    // / etc.). 4xx is also possible on misconfigured endpoints. Surface the
    // actual reason so the LLM can give the user something useful.
    const body = await postRes.text();
    if (postRes.status >= 400) {
      throw new AuthFailedError(account.name, `HTTP ${postRes.status} from verify.jsp`, {
        bodyPreview: bodyPreviewOf(body),
      });
    }
    const authMatch = body.match(/<AUTHENTICATION>([^<]+)<\/AUTHENTICATION>/i);
    const authState = authMatch?.[1]?.trim().toLowerCase() ?? '';
    if (authState === 'password-error') {
      throw new AuthFailedError(account.name, 'IC returned password-error — wrong username or password');
    }
    if (authState && authState !== 'success') {
      throw new AuthFailedError(account.name, `IC returned authentication state '${authState}'`);
    }

    // Capture cookies, deduplicating and filtering out deletions (Max-Age=0).
    const cookies = parseSetCookies(postRes.headers);
    if (!cookies.cookieHeader) {
      throw new AuthFailedError(account.name, 'login response missing session cookies');
    }

    const session: ICSession = {
      cookieHeader: cookies.cookieHeader,
      xsrfToken: cookies.xsrfToken,
    };

    // Discover linked districts (CUPS SSO) — non-blocking, errors logged not
    // thrown. By construction we only reach here for the primary: linked
    // districts return early above and re-auth via the primary, so no
    // `linkedTo` guard is needed.
    await this.discoverLinkedDistricts(account, session);
    return session;
  }

  /**
   * @returns whether the CUPS probe ANSWERED. `false` means the session was
   * rejected (and has been invalidated), so the caller can mint a fresh one and
   * try once more — without that, recovery lands a call too late and the first
   * `ic_list_districts` after a restart silently omits linked districts.
   */
  private async discoverLinkedDistricts(account: Account, session: ICSession): Promise<boolean> {
    this.lastDiscoverySession = session;
    // The latch is set where the CUPS probe ANSWERS, not here. Setting it up
    // front conflated two very different silences: "this district has no CUPS"
    // (permanent — never retry) and "the session was dead so the probe 401'd"
    // (transient — must retry). A restored-but-idle-expired session hit the
    // second, latched the flag, and left linked districts invisible for the
    // life of the process.
    try {
      const baseHeaders = {
        Cookie: session.cookieHeader,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Referer: `${account.baseUrl}/campus/nav-wrapper/`,
        Origin: account.baseUrl,
        ...(session.xsrfToken ? { 'X-XSRF-TOKEN': session.xsrfToken } : {}),
      };

      // 1. Get linked accounts
      const laRes = await icFetch(
        `${account.baseUrl}/campus/api/campus/authentication/cups/linkedAccounts`,
        { headers: baseHeaders },
      );
      if (!laRes.ok) {
        // A 401/403 here does not mean "no CUPS" — it means the session this
        // probe used is dead. Leaving it in place was the half-fix: the latch
        // was gone, but `lastDiscoverySession` then blocked every retry, so
        // linked districts stayed invisible and request('<linked>') threw
        // UnknownDistrictError until some unrelated primary call happened to
        // 401. Dropping the session is what makes the retry real — the next
        // ensure() mints a fresh one and discovery runs against that.
        if (laRes.status === 401 || laRes.status === 403) {
          // Invalidate ONLY. `lastDiscoverySession` deliberately keeps pointing
          // at this dead session: it stops ensureDiscovery re-probing the same
          // one immediately (two requests for one answer), while the
          // invalidation guarantees the NEXT call mints a different session
          // object — which the guard then lets through as a genuine retry.
          this.managers.get(account.name)?.invalidate();
          return false; // dead session — the caller can retry with a fresh one
        }
        // The session was fine — this is a 404 (no CUPS here) or a 5xx. Either
        // way discovery did NOT complete, so it stays unlatched and a later
        // call retries. `true` says only "do not re-mint the session".
        return true;
      }
      const laData = await laRes.json() as { accounts: LinkedAccount[] };
      if (!laData.accounts?.length) {
        // The one genuinely permanent answer in this method: the endpoint
        // responded and said there are no linked accounts. Latch it.
        this.discoveryDone = true;
        return true;
      }

      // 2. Get original district info (needed for all linked accounts)
      const [origRes, currRes] = await Promise.all([
        icFetch(`${account.baseUrl}/campus/api/campus/user/userAccountSwitch/originalDistrict`, { headers: baseHeaders }),
        icFetch(`${account.baseUrl}/campus/api/campus/districts/current`, { headers: baseHeaders }),
      ]);
      // Same shape as above: the session answered, so no re-mint — but
      // discovery did not complete, so no latch either, and a later call
      // retries.
      if (!origRes.ok || !currRes.ok) return true;
      const origData = await origRes.json() as { clientID: string };
      const currData = await currRes.json() as { name: string };

      // 3. For each linked account, get CUPS token and authenticate
      for (const linked of laData.accounts) {
        try {
          // The linked district's login URL comes from the primary's JSON, not
          // from config, so hold it to loadAccount's IC_BASE_URL rule before
          // anything is sent to it: the CUPS token is POSTed there and its
          // origin carries the linked session cookies for every later request.
          // Checked before the token is minted, so a cleartext URL never even
          // gets one. An unparseable URL throws into the catch below.
          const loginUrl = new URL(linked.districtLoginUrl);
          if (loginUrl.protocol !== 'https:') {
            console.error(`[ic] CUPS: skipping ${linked.districtName} — its login URL is not https (${loginUrl.protocol})`);
            continue;
          }

          // Get CUPS login token
          const tokenRes = await icFetch(
            `${account.baseUrl}/campus/api/campus/authentication/cups/loginToken`,
            {
              method: 'POST',
              headers: baseHeaders,
              body: JSON.stringify({ dstClientId: linked.clientId, dstUserId: linked.userId }),
            },
          );
          if (!tokenRes.ok) { console.error(`[ic] CUPS loginToken failed for ${linked.districtName}`); continue; }
          const tokenData = await tokenRes.json() as { token: { token: string } };

          const linkedBaseUrl = loginUrl.origin;

          // POST to linked district's verify.jsp with CUPS token
          const switchRes = await icFetch(
            `${linked.districtLoginUrl}?nonBrowser=true&appName=${encodeURIComponent(linked.appName)}&portalLoginPage=parents`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({
                cupsToken: tokenData.token.token,
                originalDistrictClientID: origData.clientID,
                previousDistrictName: currData.name,
                loggedIntoCampusParent: 'true',
              }).toString(),
            },
          );

          const body = await switchRes.text();
          if (!body.includes('success')) { console.error(`[ic] CUPS switch to ${linked.districtName} failed: ${body.substring(0, 100)}`); continue; }

          const switchCookies = parseSetCookies(switchRes.headers);
          if (!switchCookies.cookieHeader) { console.error(`[ic] CUPS switch to ${linked.districtName}: no cookies`); continue; }

          // Store synthetic account + `seed()` the freshly-minted CUPS session
          // into the linked district's own manager. `seed()` installs it with a
          // fresh maxAgeMs clock and DETACHES any in-flight login — so when this
          // discovery is itself being awaited by a mid-flight linked `login()`
          // (the re-auth-through-primary path), that login's late resolution
          // won't overwrite the seed. The manager must exist before we seed it.
          const syntheticAccount: Account = {
            name: linked.districtName,
            baseUrl: linkedBaseUrl,
            district: linked.appName,
            username: '(linked)',
            password: '(linked)',
          };
          this.accounts.set(linked.districtName, syntheticAccount);
          this.linkedTo.set(linked.districtName, account.name);
          if (!this.managers.has(linked.districtName)) {
            this.managers.set(linked.districtName, this.makeManager(syntheticAccount));
          }
          this.managers.get(linked.districtName)!.seed({
            cookieHeader: switchCookies.cookieHeader,
            xsrfToken: switchCookies.xsrfToken,
          });
          console.error(`[ic] Linked district discovered: ${linked.districtName} (${linked.appName})`);
        } catch (e) {
          console.error(`[ic] CUPS flow failed for ${linked.districtName}: ${messageOf(e)}`);
        }
      }
      // Latched HERE, at the end of a run that got all the way through, rather
      // than at the first probe. Everything between — originalDistrict,
      // districts/current, the per-linked switch loop — can fail transiently,
      // and latching early wrote linked districts off permanently on any of
      // them. A per-district CUPS failure inside the loop is caught and logged
      // above, so it does not block the latch: that one district is genuinely
      // unavailable, the rest were established.
      this.discoveryDone = true;
      return true;
    } catch (e) {
      // Don't fail primary login on linked-district errors, and do NOT latch —
      // an exception here means discovery did not complete, so a later call
      // with a live session should try again. Reported as "answered" so the
      // caller does not re-mint: the session was fine, something else broke.
      console.error(`[ic] Linked district discovery failed: ${messageOf(e)}`);
      return true;
    }
  }

  async download(
    district: string, path: string, destinationPath: string,
    opts: { overwrite?: boolean } = {},
  ): Promise<{ path: string; bytes: number; contentType: string }> {
    // Pre-flight checks before authenticating, so we fail fast on bad paths —
    // and, for the confinement checks, before anything is fetched at all.
    const target = await confinedDestination(destinationPath);
    let destStat: Awaited<ReturnType<typeof lstat>> | null = null;
    try { destStat = await lstat(target.real); } catch { /* not present, ok */ }
    // lstat, not stat: a symlink here would redirect the write anywhere. This
    // is the fail-fast check; writeConfined() re-enforces it atomically at
    // open time, since a link can be planted while the document is fetched.
    if (destStat?.isSymbolicLink()) throw new InvalidPathError(destinationPath, 'is a symlink');
    if (destStat?.isDirectory()) throw new InvalidPathError(destinationPath);
    if (destStat && !opts.overwrite) throw new FileExistsError(destinationPath);

    const doc = await this.fetchDocument(district, path);
    await writeConfined(target.real, destinationPath, doc.bytes, !!opts.overwrite);
    return { path: target.requested, bytes: doc.bytes.byteLength, contentType: doc.contentType };
  }

  /**
   * Fetch a document into memory — the network half of {@link download}, for
   * callers that hand the bytes back some other way (a signed link when
   * hosted, inline content). Same origin fence, session replay, timeout and
   * {@link MAX_DOWNLOAD_BYTES} cap as download(); writes nothing.
   * `fileName` is the basename from a Content-Disposition header, if any.
   */
  async fetchDocument(
    district: string, path: string,
  ): Promise<{ bytes: Uint8Array; contentType: string; fileName?: string }> {
    const account = await this.resolveAccount(district);
    const url = documentUrl(account, path);

    // Same session contract as doRequest(): withSession invalidates a 401'd
    // session (one restored from disk, or idled out server-side), re-logs in
    // and replays exactly once. A bare ensure()+fetch left a stale session in
    // place, so every retry 401'd until some unrelated call refreshed it.
    const res = await this.managers.get(account.name)!.withSession(async (session) =>
      icFetch(url, {
        headers: {
          Cookie: session.cookieHeader,
          ...(session.xsrfToken ? { 'X-XSRF-TOKEN': session.xsrfToken } : {}),
        },
      }, DOWNLOAD_TIMEOUT_MS),
    );
    if (!res.ok) {
      // A CDN/WAF refusal page (chrischall/mcp-host#1015) never reached IC, so
      // nothing judged the session: withSession already returned it untouched
      // (no invalidate, no re-login), and it must not read as an expiry here.
      assertNotEdgeBlocked(
        { status: res.status, headers: res.headers, body: await cloneText(res) },
        { service: 'Infinite Campus', method: 'GET', path: new URL(url).pathname },
      );
    }
    if (res.status === 401) throw new SessionExpiredError(account.name);
    if (!res.ok) throw new Error(`IC download ${res.status} for ${path}`);

    const bytes = await readCapped(res, path);
    const fileName = dispositionFileName(res.headers.get('content-disposition'));
    return {
      bytes,
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      ...(fileName ? { fileName } : {}),
    };
  }

  private async doRequest<T>(account: Account, path: string, opts: RequestOpts): Promise<T> {
    const mgr = this.managers.get(account.name)!;
    const accept = opts.responseType === 'text' ? 'text/html, text/plain, */*' : 'application/json';
    // withSession: on a 401 (detectExpiredSession, which also drops the
    // primary + sibling sessions for a linked district), the manager
    // invalidates this district, re-logs-in single-flight, and replays the
    // request EXACTLY once.
    const send = () => mgr.withSession(async (session) =>
      this.throttle(() =>
        icFetch(`${account.baseUrl}${path}`, {
          method: opts.method ?? 'GET',
          headers: {
            Cookie: session.cookieHeader,
            Accept: accept,
            ...(session.xsrfToken ? { 'X-XSRF-TOKEN': session.xsrfToken } : {}),
            ...(opts.headers ?? {}),
          },
          body: opts.body,
        }),
      ),
    );
    let res = await send();
    // A 429 is the portal asking us to slow down: wait (Retry-After when sent,
    // capped) and retry a bounded number of times, then report it as a rate
    // limit. Nothing else is retried here.
    for (let attempt = 1; res.status === 429; attempt++) {
      if (attempt > MAX_RATE_LIMIT_RETRIES) {
        const seconds = Number(res.headers.get('retry-after') ?? Number.NaN);
        throw new RateLimitedError('Infinite Campus', Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined);
      }
      await res.body?.cancel();
      await this.sleep(parseRetryAfterMs(res.headers.get('retry-after'), {
        defaultMs: RATE_LIMIT_BACKOFF_MS * attempt,
        capMs: MAX_RATE_LIMIT_WAIT_MS,
      }));
      res = await send();
    }

    // A 401 refusal page comes back untouched (no re-login): report it with
    // its body below, so it reads as a block rather than an expired session.
    if (res.status === 401 && !(await isEdgeBlocked(res))) {
      // We only reach here when the re-login SUCCEEDED but the replayed request
      // 401'd again (a fresh session the portal still rejects). If the re-login
      // itself failed, the `onReplayLoginError` hook already rethrew that
      // error out of `withSession` — carrying the actionable message (e.g.
      // fetchproxy's "sign back into your IC portal") — so control never
      // reaches this branch in that case.
      throw new SessionExpiredError(account.name);
    }
    if (res.status >= 500) throw new PortalUnreachableError(account.name, res.status);
    if (!res.ok) {
      const failure = new Error(`IC ${res.status} ${res.statusText} for ${path}`) as Error & { bodyPreview: string };
      failure.bodyPreview = bodyPreviewOf(await res.text().catch(() => ''));
      throw failure;
    }

    const text = await res.text();
    if (opts.responseType === 'text') {
      return text as T;
    }
    return (text ? JSON.parse(text) : null) as T;
  }
}

/**
 * The file name a Content-Disposition header suggests, reduced to a basename
 * (it is server-supplied, so `../` must not survive into a saved name), or
 * undefined when there is none worth using. `filename*` (RFC 5987) wins.
 */
function dispositionFileName(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(header);
  let raw: string | undefined;
  if (star) {
    try { raw = decodeURIComponent(star[1].trim()); } catch { raw = star[1].trim(); }
  } else {
    raw = /filename\s*=\s*"?([^";]+)"?/i.exec(header)?.[1];
  }
  const name = raw ? basename(raw.trim().replace(/\\/g, '/')) : '';
  return name && name !== '.' && name !== '..' ? name : undefined;
}

/**
 * Write a download to its (already confined) destination without ever
 * following a symlink at the final path component. The pre-flight lstat in
 * download() is separated from this write by a network fetch, so a link can
 * be planted in between; mcp-utils `writeFileSafe` opens with O_NOFOLLOW (the
 * open itself refuses a link) and, without overwrite, O_EXCL (refusing
 * anything that appeared at all) — the open this repo pioneered, upstreamed.
 */
async function writeConfined(
  real: string, requested: string, buf: Uint8Array, overwrite: boolean,
): Promise<void> {
  try {
    // Owner-only (fleet-audit#1027): these are a child's report cards and
    // transcripts, so match the 0600 session cache rather than 0666 & ~umask.
    // With overwrite, writeFileSafe also fchmods the truncated inode (whose
    // mode the create flag would not touch).
    await writeFileSafe(real, buf, { overwrite, mode: 0o600 });
  } catch (e) {
    if (e instanceof FileWriteRefusedError) {
      if (e.reason === 'symlink') throw new InvalidPathError(requested, 'is a symlink');
      throw new FileExistsError(requested);
    }
    throw e;
  }
}

/**
 * Resolve a model-supplied destinationPath inside the download directory, or
 * refuse it (fleet-audit#145).
 *
 * Relative paths resolve against the download dir. The containment check runs
 * on REAL paths: the parent directory is realpath'd, so a symlinked directory
 * inside the download dir that points elsewhere is caught, and a download dir
 * that is itself reached through a symlink (macOS /var → /private/var) still
 * matches. `requested` is the path as the caller named it, for the receipt.
 */
async function confinedDestination(destinationPath: string): Promise<{ requested: string; real: string }> {
  const root = resolveDownloadDir();
  let rootReal: string;
  try { rootReal = await realpath(root); } catch { throw new DownloadDirMissingError(root); }
  const requested = resolve(root, destinationPath);
  const parent = dirname(requested);
  let parentReal: string;
  try { parentReal = await realpath(parent); } catch { throw new ParentDirectoryMissingError(parent); }
  // The parent must already exist (stricter than assertPathWithinRoots, which
  // would accept a not-yet-created tail) — downloads never create directories.
  // Containment is judged on the REAL parent; the final component is
  // re-attached unresolved so a symlink there is refused by lstat/O_NOFOLLOW
  // rather than followed.
  try {
    assertPathWithinRoots(parentReal, [rootReal]);
  } catch {
    throw new PathOutsideDownloadDirError(destinationPath, root);
  }
  return { requested, real: join(parentReal, basename(requested)) };
}

/**
 * Resolve a documentId to the URL download() may fetch WITH the district's
 * session cookies — or refuse it.
 *
 * Both relative paths (/campus/...) and absolute URLs are accepted, because
 * report-card URLs from ic_list_documents come fully-qualified. But documentId
 * is model-controlled, and the text the model reads (teacher messages, district
 * announcements) is not ours: honouring any absolute URL handed the parent's
 * live IC session to whatever host a prompt injection named, and made the
 * server a credentialed SSRF primitive when hosted. So the result must be https
 * on the district's own origin, checked on the PARSED URL — a string prefix
 * test would pass `https://<district-host>.evil.example` and, via the
 * concatenation below, `@evil.example/x` (userinfo) too.
 */
function documentUrl(account: Account, path: string): string {
  const raw = /^[a-z][a-z0-9+.-]*:/i.test(path) ? path : `${account.baseUrl}${path}`;
  let parsed: URL | null = null;
  try { parsed = new URL(raw); } catch { /* unparseable — refused below */ }
  const allowed = new URL(account.baseUrl).origin;
  if (!parsed || parsed.protocol !== 'https:' || parsed.origin !== allowed) {
    throw new DocumentOriginNotAllowedError(path, allowed);
  }
  return parsed.href;
}

/**
 * Parse Set-Cookie headers into a deduplicated Cookie header + XSRF token via
 * `parseCookieJar` (see inline comment for the splitter/jar details).
 */
function parseSetCookies(headers: Headers): { cookieHeader: string; xsrfToken: string } {
  // Prefer the structured getSetCookie() split (one cookie per array entry,
  // what real Node fetch Responses provide). When it's unavailable, hand the
  // joined `set-cookie` string to parseCookieJar, which splits it defensively
  // (safe around the commas inside `Expires` dates, unlike a naive comma
  // split). parseCookieJar then does the jar logic: drop deletion markers
  // (Max-Age=0 / expired Expires) and empty values, dedupe by name. That's
  // load-bearing so the synthesized Cookie header never carries both the
  // `appName=` deletion and the real value (IC rejects "conflicting app name").
  const raw = headers.getSetCookie?.() ?? [];
  const { cookies, cookieHeader } = parseCookieJar(
    raw.length > 0 ? raw : headers.get('set-cookie'),
  );
  return { cookieHeader, xsrfToken: cookies['XSRF-TOKEN'] ?? '' };
}

/**
 * A bounded, redacted excerpt of a failed response's body, kept on the thrown
 * error as `bodyPreview`. The shared healthcheck reads that field to tell a
 * CDN/WAF refusal page (CloudFront "Request blocked", a Cloudflare challenge)
 * from the portal's own answer; without it a block on this host is
 * indistinguishable from any other failure (chrischall/mcp-host#1015).
 */
function bodyPreviewOf(body: string): string {
  return truncateErrorMessage(body, 500);
}

export class UnknownDistrictError extends Error {
  constructor(public district: string, public available: string[]) {
    super(`Unknown district '${district}'. Configured: [${available.join(', ')}]`);
    this.name = 'UnknownDistrictError';
  }
}

export class AuthFailedError extends Error {
  /**
   * A *permanent* configuration failure: retrying the login inside this
   * process can never succeed (e.g. fetchproxy mode with no creds — the user
   * must re-sign-in in the browser and restart). CookieSessionManager caches
   * and rethrows permanent errors instead of retrying.
   */
  public permanent: boolean;
  /** A bounded, redacted excerpt of the login response body, when there was one. */
  public bodyPreview?: string;

  /**
   * @param opts.credentialHint When `false`, the message omits the
   *   "Check IC_USERNAME and IC_PASSWORD" suffix — used for failures where the
   *   credentials are known-good (e.g. a linked-district CUPS/SSO re-discovery
   *   failure) and pointing the user at their creds would be misleading.
   * @param opts.permanent See {@link AuthFailedError.permanent}.
   * @param opts.bodyPreview See {@link AuthFailedError.bodyPreview}.
   */
  constructor(
    public district: string,
    public reason?: string,
    opts?: { credentialHint?: boolean; permanent?: boolean; bodyPreview?: string },
  ) {
    const detail = reason ? ` (${reason})` : '';
    const remedy =
      opts?.credentialHint === false
        ? 'Sign in again at the IC portal in your browser, then restart the MCP.'
        : 'Check IC_USERNAME and IC_PASSWORD; ' +
          'if those are correct, the account may be locked or the portal may be down.';
    super(`Login failed for district '${district}'${detail}. ${remedy}`);
    this.name = 'AuthFailedError';
    this.permanent = opts?.permanent ?? false;
    if (opts?.bodyPreview !== undefined) this.bodyPreview = opts.bodyPreview;
  }
}

export class PortalUnreachableError extends Error {
  /** The district's Campus version, when it could be read — for bug reports. */
  public campusVersion?: string;
  constructor(public district: string, public status: number) {
    super(`Portal unreachable for district '${district}' (status ${status})`);
    this.name = 'PortalUnreachableError';
  }
  setCampusVersion(version: string | null): void {
    if (version === null) return;
    this.campusVersion = version;
    this.message += ` [Campus ${version}]`;
  }
}

/** The version from a Campus login page footer ("Version:Campus-2635.16"), or null. */
export function parseCampusVersion(html: string): string | null {
  return /Version:\s*Campus-([0-9][\w.-]*)/.exec(html)?.[1] ?? null;
}

async function fetchCampusVersion(account: Account): Promise<string | null> {
  try {
    const res = await icFetch(
      `${account.baseUrl}/campus/portal/parents/${encodeURIComponent(account.district)}.jsp`,
      {},
      VERSION_TIMEOUT_MS,
    );
    if (!res.ok) return null;
    return parseCampusVersion(await res.text());
  } catch {
    return null;
  }
}

export class SessionExpiredError extends Error {
  constructor(public district: string) {
    super(`Session expired for district '${district}' after re-login retry`);
    this.name = 'SessionExpiredError';
  }
}

export class DocumentOriginNotAllowedError extends Error {
  constructor(public documentId: string, public allowedOrigin: string) {
    super(
      `DocumentOriginNotAllowed: refusing to send the IC session to '${documentId}'. ` +
        `Documents are only downloaded over https from ${allowedOrigin} — pass the url ` +
        'field from ic_list_documents for this district.',
    );
    this.name = 'DocumentOriginNotAllowedError';
  }
}
/** Per-request ceiling for every IC call except a document download. */
export const REQUEST_TIMEOUT_MS = 30_000;
/**
 * The Campus version read rides on failures (request() reads it on every 5xx),
 * so it must not add the full request timeout to a call that already failed.
 */
export const VERSION_TIMEOUT_MS = 5_000;
/** How long a failed version read is remembered before the page is read again. */
export const VERSION_RETRY_MS = 5 * 60 * 1000;
/** Ceiling for a document download, which moves a whole file. */
export const DOWNLOAD_TIMEOUT_MS = 120_000;
/**
 * Largest document download accepted. Report cards and transcripts are
 * single-digit MB; anything past this is not a school document worth holding
 * in memory before it is written.
 */
export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

/**
 * The one way this client calls Infinite Campus (fleet-audit#1026): every
 * request carries a timeout, combined with the running tool call's cancel
 * signal, so a stalled portal cannot hang a tool and a cancelled call stops
 * its fetch instead of letting it run on.
 */
function icFetch(url: string, init: RequestInit = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  return fetch(url, { ...init, signal: withAmbientCancellation(AbortSignal.timeout(timeoutMs)) });
}

/**
 * Read a download body into memory, refusing it past {@link MAX_DOWNLOAD_BYTES}
 * — up front from content-length when the server declares one, and otherwise
 * by counting as it streams, so an oversized body is never fully buffered.
 */
async function readCapped(res: Response, path: string): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  if (Number(res.headers.get('content-length')) > MAX_DOWNLOAD_BYTES) {
    await res.body.cancel();
    throw new DownloadTooLargeError(path, MAX_DOWNLOAD_BYTES);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_DOWNLOAD_BYTES) {
      await reader.cancel();
      throw new DownloadTooLargeError(path, MAX_DOWNLOAD_BYTES);
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { buf.set(c, offset); offset += c.byteLength; }
  return buf;
}

export class DownloadTooLargeError extends Error {
  constructor(public path: string, public limit: number) {
    super(`DownloadTooLarge: ${path} exceeds the ${limit / (1024 * 1024)} MB download limit`);
    this.name = 'DownloadTooLargeError';
  }
}

export class InvalidPathError extends Error {
  constructor(public path: string, reason = 'is a directory') {
    super(`InvalidPath: destinationPath must be a regular filename, but ${path} ${reason}`);
    this.name = 'InvalidPathError';
  }
}
export class PathOutsideDownloadDirError extends Error {
  constructor(public path: string, public downloadDir: string) {
    super(
      `PathOutsideDownloadDir: ${path} is outside the download directory ${downloadDir}. ` +
        'Documents are only written inside it — pass a path under it (or a relative one), ' +
        'or set IC_DOWNLOAD_DIR to change it.',
    );
    this.name = 'PathOutsideDownloadDirError';
  }
}
export class DownloadDirMissingError extends Error {
  constructor(public path: string) {
    super(`DownloadDirMissing: the download directory ${path} does not exist. Create it or set IC_DOWNLOAD_DIR.`);
    this.name = 'DownloadDirMissingError';
  }
}
export class ParentDirectoryMissingError extends Error {
  constructor(public path: string) {
    super(`ParentDirectoryMissing: ${path}`);
    this.name = 'ParentDirectoryMissingError';
  }
}
export class FileExistsError extends Error {
  constructor(public path: string) {
    super(`FileExists at ${path}. Pass overwrite:true to replace.`);
    this.name = 'FileExistsError';
  }
}
