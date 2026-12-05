import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile as fsWriteFile } from 'fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { ICClient, AuthFailedError, DownloadTooLargeError, MAX_DOWNLOAD_BYTES, PortalUnreachableError, parseCampusVersion, VERSION_RETRY_MS, VERSION_TIMEOUT_MS } from '../src/client.js';
import { withCallSignal } from '@chrischall/mcp-utils';
import type { Account } from '../src/config.js';

const primaryAccount: Account = {
  name: 'anoka', baseUrl: 'https://anoka.infinitecampus.org', district: 'anoka',
  username: 'u', password: 'p',
};
const mplsAccount: Account = {
  name: 'mpls', baseUrl: 'https://mpls.infinitecampus.org', district: 'mpls',
  username: 'u', password: 'p',
};

/** Mock response for the CUPS linkedAccounts call that returns no linked accounts. */
function noLinkedAccounts() {
  return new Response(JSON.stringify({ accounts: [] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('AuthFailedError', () => {
  it('formats a message without a reason', () => {
    const e = new AuthFailedError('anoka');
    expect(e.message).toContain("Login failed for district 'anoka'");
    expect(e.message).not.toContain('(');
  });
  it('includes the reason in parens when provided', () => {
    const e = new AuthFailedError('anoka', 'wrong creds');
    expect(e.message).toContain("Login failed for district 'anoka' (wrong creds)");
    expect(e.message).toContain('Check IC_USERNAME and IC_PASSWORD');
  });
  it('omits the credential suffix when credentialHint is false', () => {
    const e = new AuthFailedError('d2', 'SSO re-discovery failed', { credentialHint: false });
    expect(e.message).not.toContain('Check IC_USERNAME');
    expect(e.message).toContain('Sign in again at the IC portal');
  });
  it('defaults permanent to false and sets it when requested', () => {
    expect(new AuthFailedError('d').permanent).toBe(false);
    expect(new AuthFailedError('d', 'no creds', { permanent: true }).permanent).toBe(true);
  });
});

describe('ICClient.listDistricts', () => {
  it('returns name + baseUrl + primary + linked for the configured account, no creds', () => {
    const client = new ICClient(primaryAccount);
    expect(client.listDistricts()).toEqual([
      { name: 'anoka', baseUrl: 'https://anoka.infinitecampus.org', primary: true, linked: false },
    ]);
  });
});

describe('ICClient.ensureDiscovery', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  beforeEach(() => { fetchSpy = vi.spyOn(globalThis, 'fetch'); });
  afterEach(() => vi.restoreAllMocks());

  it('triggers login for the primary account', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', {
        status: 200,
        headers: { 'set-cookie': 'JSESSIONID=disc; Path=/' },
      }))
      .mockResolvedValueOnce(noLinkedAccounts());

    const client = new ICClient(primaryAccount);
    await client.ensureDiscovery();

    // Should have called fetch twice: login POST + CUPS linkedAccounts
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/campus/verify.jsp');
  });

  it('is a no-op when session is already active', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', {
        status: 200,
        headers: { 'set-cookie': 'JSESSIONID=disc; Path=/' },
      }))
      .mockResolvedValueOnce(noLinkedAccounts());

    const client = new ICClient(primaryAccount);
    await client.ensureDiscovery();
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Second call should be a no-op (session still valid)
    await client.ensureDiscovery();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe('ICClient.request — login + GET', () => {
  let fetchSpy: MockInstance<typeof fetch>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });
  afterEach(() => vi.restoreAllMocks());

  function mockLoginThenGet(jsonData: unknown) {
    // 1st call: POST login → 200 with Set-Cookie
    // 2nd call: CUPS linkedAccounts → 200 empty
    // 3rd call: GET data → 200 JSON
    fetchSpy
      .mockResolvedValueOnce(new Response('', {
        status: 200,
        headers: { 'set-cookie': 'JSESSIONID=session-after-login; Path=/' },
      }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response(JSON.stringify(jsonData), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
  }

  it('logs in lazily on first request, reuses cookie on second', async () => {
    const client = new ICClient(primaryAccount);
    mockLoginThenGet({ ok: true });

    const result = await client.request<{ ok: boolean }>('anoka', '/campus/api/portal/parents/students');

    expect(result).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledTimes(3); // POST login, CUPS linkedAccounts, GET data

    // 2nd request: only one new fetch (data only, login reused)
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ok: 2 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    await client.request('anoka', '/campus/api/portal/parents/students');
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it('sends credentials in the POST form body, never in the URL query string', async () => {
    // Security: credentials in URLs land in proxy/LB/server access logs even
    // over HTTPS. The login POST must carry username+password in a
    // urlencoded form body, mirroring the CUPS switch POST against the same host.
    const credAccount: Account = {
      name: 'anoka', baseUrl: 'https://anoka.infinitecampus.org', district: 'anoka',
      username: 'parent-jdoe', password: 'sup3r-secret-pw',
    };
    const client = new ICClient(credAccount);
    mockLoginThenGet({ ok: true });

    await client.request('anoka', '/campus/api/portal/parents/students');

    // First fetch call is the login POST.
    const [loginUrl, loginInit] = fetchSpy.mock.calls[0];
    const urlStr = String(loginUrl);

    // The verify.jsp URL must NOT contain the password or username.
    expect(urlStr).toContain('/campus/verify.jsp');
    expect(urlStr).not.toContain('password');
    expect(urlStr).not.toContain('username');
    expect(urlStr).not.toContain(credAccount.password);
    expect(urlStr).not.toContain(credAccount.username);

    // Method + content-type + body shape.
    expect(loginInit?.method).toBe('POST');
    const headers = loginInit?.headers as Record<string, string> | undefined;
    expect(headers?.['Content-Type']).toBe('application/x-www-form-urlencoded');

    const body = String(loginInit?.body ?? '');
    const params = new URLSearchParams(body);
    expect(params.get('username')).toBe(credAccount.username);
    expect(params.get('password')).toBe(credAccount.password);
    expect(params.get('appName')).toBe(credAccount.district);
    expect(params.get('portalLoginPage')).toBe('parents');
  });

  it('encodes special characters in form-body credentials', async () => {
    const specialAccount: Account = {
      name: 'spec', baseUrl: 'https://spec.infinitecampus.org', district: 'spec',
      username: 'user name+1', password: 'p@ss&w/rd=secret',
    };
    const client = new ICClient(specialAccount);
    mockLoginThenGet({ ok: true });

    await client.request('spec', '/campus/api/x');

    const [loginUrl, loginInit] = fetchSpy.mock.calls[0];
    expect(String(loginUrl)).not.toContain('secret');
    const params = new URLSearchParams(String(loginInit?.body ?? ''));
    expect(params.get('username')).toBe('user name+1');
    expect(params.get('password')).toBe('p@ss&w/rd=secret');
  });

  it('throws UnknownDistrictError when district not configured (after CUPS discovery)', async () => {
    // request() now triggers ensureDiscovery on cache miss to handle linked
    // districts that haven't been discovered yet. If the district is still
    // unknown after discovery, throw.
    fetchSpy
      .mockResolvedValueOnce(new Response('<AUTHENTICATION>success</AUTHENTICATION>', {
        status: 200,
        headers: { 'set-cookie': 'JSESSIONID=disc; Path=/' },
      }))
      .mockResolvedValueOnce(noLinkedAccounts());

    const client = new ICClient(primaryAccount);
    await expect(client.request('nope', '/x')).rejects.toThrow(/Unknown district 'nope'/);
  });

  it('auto-runs CUPS discovery when an unknown district is requested first', async () => {
    // Cold-start scenario: linked districts exist but haven't been discovered
    // because no other call has triggered primary login yet.
    let primaryLoggedIn = false;
    fetchSpy.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('anoka.infinitecampus.org/campus/verify.jsp')) {
        primaryLoggedIn = true;
        return new Response('<AUTHENTICATION>success</AUTHENTICATION>', {
          status: 200,
          headers: { 'set-cookie': 'JSESSIONID=primary; Path=/' },
        });
      }
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({
          accounts: [{
            districtName: 'Linked',
            clientId: 'X',
            districtLoginUrl: 'https://linked.infinitecampus.org/campus/verify.jsp',
            appName: 'linked',
            userId: 1,
            state: 'NC',
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/userAccountSwitch/originalDistrict')) {
        return new Response(JSON.stringify({ clientID: 'orig' }), { status: 200 });
      }
      if (u.includes('/districts/current')) {
        return new Response(JSON.stringify({ name: 'Primary' }), { status: 200 });
      }
      if (u.includes('/cups/loginToken')) {
        return new Response(JSON.stringify({ token: { token: 'jwt' } }), { status: 200 });
      }
      if (u.includes('linked.infinitecampus.org/campus/verify.jsp')) {
        return new Response('<AUTHENTICATION>success</AUTHENTICATION>', {
          status: 200,
          headers: { 'set-cookie': 'JSESSIONID=linked; Path=/; XSRF-TOKEN=xtok; Path=/' },
        });
      }
      // The actual data request
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    });

    const client = new ICClient(primaryAccount);
    // First call is for the LINKED district before any other call has triggered login
    const result = await client.request<{ ok: boolean }>('Linked', '/x');
    expect(result).toEqual({ ok: true });
    expect(primaryLoggedIn).toBe(true);
  });
});

describe('ICClient.request — retry + concurrency', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  beforeEach(() => { fetchSpy = vi.spyOn(globalThis, 'fetch'); });
  afterEach(() => vi.restoreAllMocks());

  it('re-logs in once on 401 and retries', async () => {
    fetchSpy
      // First login (POST only)
      .mockResolvedValueOnce(new Response('', { status: 200,
        headers: { 'set-cookie': 'JSESSIONID=b; Path=/' } }))
      // CUPS linkedAccounts
      .mockResolvedValueOnce(noLinkedAccounts())
      // GET returns 401
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      // Re-login (POST only)
      .mockResolvedValueOnce(new Response('', { status: 200,
        headers: { 'set-cookie': 'JSESSIONID=d; Path=/' } }))
      // CUPS linkedAccounts (re-login)
      .mockResolvedValueOnce(noLinkedAccounts())
      // Retry succeeds
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }));

    const client = new ICClient(primaryAccount);
    const result = await client.request('anoka', '/x');
    expect(result).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledTimes(6);
  });

  it('throws SessionExpiredError on second 401', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=d' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response('', { status: 401 }));

    const client = new ICClient(primaryAccount);
    await expect(client.request('anoka', '/x')).rejects.toThrow(/Session expired/);
  });

  it('shares a single in-flight login across concurrent requests to same district', async () => {
    let loginCount = 0;
    fetchSpy.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/campus/verify.jsp')) {
        loginCount++;
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } });
      }
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: 1 }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    });

    const client = new ICClient(primaryAccount);
    await Promise.all([
      client.request('anoka', '/x'),
      client.request('anoka', '/y'),
      client.request('anoka', '/z'),
    ]);
    expect(loginCount).toBe(1);
  });

  it('coalesces a burst of TTL-expired requests into ONE re-login', async () => {
    // The manager's `maxAgeMs` (SESSION_TTL_MS) invalidates a stale session
    // inside `ensure()`; the invalidate only fires while a session is present,
    // so the second and third concurrent callers see `current === undefined`
    // and join the in-flight login instead of clobbering it and starting their own.
    let loginCount = 0;
    fetchSpy.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/campus/verify.jsp')) {
        loginCount++;
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } });
      }
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: 1 }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    });

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/x');
    expect(loginCount).toBe(1);

    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 6 * 60 * 60 * 1000);
    await Promise.all([
      client.request('anoka', '/a'),
      client.request('anoka', '/b'),
      client.request('anoka', '/c'),
    ]);
    expect(loginCount).toBe(2); // exactly one re-login for the whole burst
  });

});

describe('ICClient.request — error paths', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  beforeEach(() => { fetchSpy = vi.spyOn(globalThis, 'fetch'); });
  afterEach(() => vi.restoreAllMocks());

  it('throws AuthFailedError when login POST returns 4xx without cookie', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 401 }));
    const client = new ICClient(primaryAccount);
    await expect(client.request('anoka', '/x')).rejects.toThrow(/Login failed/);
  });

  it('throws AuthFailedError when verify.jsp returns AUTHENTICATION=password-error', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('<AUTHENTICATION>password-error</AUTHENTICATION>', { status: 200 }));
    const client = new ICClient(primaryAccount);
    await expect(client.request('anoka', '/x')).rejects.toThrow(/wrong username or password/);
  });

  it('throws AuthFailedError with the IC auth state when it is neither success nor password-error', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('<AUTHENTICATION>account-locked</AUTHENTICATION>', { status: 200 }));
    const client = new ICClient(primaryAccount);
    await expect(client.request('anoka', '/x')).rejects.toThrow(/account-locked/);
  });

  it('throws PortalUnreachableError when login POST returns 5xx', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 502 }));
    const client = new ICClient(primaryAccount);
    await expect(client.request('anoka', '/x')).rejects.toThrow(/Portal unreachable/);
  });

  it('throws PortalUnreachableError when data GET returns 5xx', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockResolvedValueOnce(new Response('<p>Version:Campus-2635.16</p>', { status: 200 }));
    const client = new ICClient(primaryAccount);
    await expect(client.request('anoka', '/x')).rejects.toThrow(/Portal unreachable/);
  });

  it('a data GET 5xx carries the district Campus version, for bug reports', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockResolvedValueOnce(new Response('<p>Version:Campus-2635.16</p>', { status: 200 }));
    const client = new ICClient(primaryAccount);
    const err = await client.request<never>('anoka', '/x').catch((e: unknown) => e as PortalUnreachableError);
    expect(err).toBeInstanceOf(PortalUnreachableError);
    expect(err.campusVersion).toBe('2635.16');
    expect(err.message).toContain('Campus 2635.16');
  });

  it('a data GET 5xx stays unannotated when the version is unknown', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockResolvedValueOnce(new Response('no footer here', { status: 200 }));
    const client = new ICClient(primaryAccount);
    const err = await client.request<never>('anoka', '/x').catch((e: unknown) => e as PortalUnreachableError);
    expect(err).toBeInstanceOf(PortalUnreachableError);
    expect(err.campusVersion).toBeUndefined();
    expect(err.message).toBe("Portal unreachable for district 'anoka' (status 500)");
  });

  it('throws on non-ok, non-5xx, non-401 response', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response('', { status: 404, statusText: 'Not Found' }));
    const client = new ICClient(primaryAccount);
    await expect(client.request('anoka', '/x')).rejects.toThrow(/IC 404/);
  });

  it('returns null when response body is empty', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response('', { status: 200 }));
    const client = new ICClient(primaryAccount);
    const result = await client.request('anoka', '/x');
    expect(result).toBeNull();
  });

  it('returns raw text (no JSON parsing) when responseType=text', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response('<html><title>Hi</title></html>', {
        status: 200, headers: { 'content-type': 'text/html' },
      }));
    const client = new ICClient(primaryAccount);
    const result = await client.request<string>('anoka', '/campus/messageView.xsl', { responseType: 'text' });
    expect(result).toBe('<html><title>Hi</title></html>');
    // Verify Accept header was text-flavored
    const dataCall = fetchSpy.mock.calls[2];
    const headers = (dataCall[1] as RequestInit).headers as Record<string, string>;
    expect(headers.Accept).toContain('text/html');
  });

  it('returns empty string when responseType=text and body is empty', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response('', { status: 200 }));
    const client = new ICClient(primaryAccount);
    const result = await client.request<string>('anoka', '/campus/empty', { responseType: 'text' });
    expect(result).toBe('');
  });

  it('re-logs in after TTL expires (existing session branch)', async () => {
    fetchSpy
      // login 1 (POST only)
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      // CUPS linkedAccounts
      .mockResolvedValueOnce(noLinkedAccounts())
      // request 1 OK
      .mockResolvedValueOnce(new Response(JSON.stringify({ n: 1 }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }))
      // login 2 (after TTL expiry, POST only)
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=d' } }))
      // CUPS linkedAccounts (re-login)
      .mockResolvedValueOnce(noLinkedAccounts())
      // request 2 OK
      .mockResolvedValueOnce(new Response(JSON.stringify({ n: 2 }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }));

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/x');

    // Force expiry: mutate session loggedInAt via Date.now spy
    const sixHoursMs = 6 * 60 * 60 * 1000;
    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + sixHoursMs);

    await client.request('anoka', '/x');
    expect(fetchSpy).toHaveBeenCalledTimes(6);
  });

  it('throws AuthFailedError when login POST returns no cookie', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200 })); // no cookie
    const client = new ICClient(primaryAccount);
    await expect(client.request('anoka', '/x')).rejects.toThrow(/Login failed/);
  });

  it('throws on download non-ok response', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response('', { status: 404 }));
    const client = new ICClient(primaryAccount);
    const { mkdtemp, rm } = await import('fs/promises');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const dir = await mkdtemp(join(tmpdir(), 'ic-dl-'));
    try {
      await expect(client.download('anoka', '/x', join(dir, 'a.pdf'))).rejects.toThrow(/IC download 404/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('download throws UnknownDistrictError for unknown district (after CUPS discovery)', async () => {
    // Like request(), download() runs discovery once on a miss before giving up.
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=disc; Path=/' } }))
      .mockResolvedValueOnce(noLinkedAccounts());
    const client = new ICClient(primaryAccount);
    await expect(client.download('nope', '/x', join(tmpdir(), 'foo.pdf'))).rejects.toThrow(
      /Unknown district/,
    );
  });

  it('download uses octet-stream when no content-type header', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response(new Uint8Array([1]), { status: 200 }));
    const { mkdtemp, rm } = await import('fs/promises');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const dir = await mkdtemp(join(tmpdir(), 'ic-dl-'));
    try {
      const client = new ICClient(primaryAccount);
      const meta = await client.download('anoka', '/x', join(dir, 'a.bin'));
      expect(meta.contentType).toBe('application/octet-stream');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('parseSetCookies handles empty header via login with no cookies at all', async () => {
    // Covers the no-cookie branch in parseSetCookies
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200 }));
    const client = new ICClient(primaryAccount);
    await expect(client.request('anoka', '/x')).rejects.toThrow(/Login failed/);
  });

  it('omits X-XSRF-TOKEN header when login returns no XSRF-TOKEN cookie', async () => {
    // Covers the false branch of the xsrfToken ternary on lines 102 and 125.
    // Login sets JSESSIONID but no XSRF-TOKEN → xsrfToken stays ''.
    fetchSpy
      .mockResolvedValueOnce(new Response('', {
        status: 200,
        headers: { 'set-cookie': 'JSESSIONID=abc123; Path=/' },
      }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: 1 }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }));

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');

    // Verify the data request (3rd fetch call) does NOT have X-XSRF-TOKEN
    const dataCall = fetchSpy.mock.calls[2];
    const dataHeaders = (dataCall[1] as RequestInit).headers as Record<string, string>;
    expect(dataHeaders).not.toHaveProperty('X-XSRF-TOKEN');
  });

  it('omits X-XSRF-TOKEN header on download when login returns no XSRF-TOKEN cookie', async () => {
    // Covers the false branch of the xsrfToken ternary on line 102 (download path).
    fetchSpy
      .mockResolvedValueOnce(new Response('', {
        status: 200,
        headers: { 'set-cookie': 'JSESSIONID=abc123; Path=/' },
      }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), {
        status: 200, headers: { 'content-type': 'application/pdf' },
      }));

    const { mkdtemp, rm } = await import('fs/promises');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const tmpDir = await mkdtemp(join(tmpdir(), 'ic-xsrf-'));
    try {
      const client = new ICClient(primaryAccount);
      await client.download('anoka', '/campus/doc', join(tmpDir, 'test.pdf'));

      // Verify the download request (3rd fetch call) does NOT have X-XSRF-TOKEN
      const dlCall = fetchSpy.mock.calls[2];
      const dlHeaders = (dlCall[1] as RequestInit).headers as Record<string, string>;
      expect(dlHeaders).not.toHaveProperty('X-XSRF-TOKEN');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('parseSetCookies filters Max-Age=0, malformed, empty-value cookies and extracts XSRF-TOKEN', async () => {
    // Use the fallback path (getSetCookie = undefined) with a comma-separated
    // set-cookie header containing all the edge cases. mcp-utils'
    // parseCookieJar splits the joined string on commas that start a new
    // `name=` pair — safe around the comma inside an Expires date (which the
    // old naive comma-split broke on). A nameless `=noname` fragment can't
    // start a new pair, so it glues onto the previous entry and is discarded
    // with it (attributes after the first `;` are ignored).
    const cookieHeader = [
      'expired=gone; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT', // epoch Expires (comma inside) → filtered
      'deleted=old; Path=/; Max-Age=0',   // Max-Age=0 deletion marker → filtered
      'emptyval=; Path=/',                 // empty value → filtered
      '=noname; Path=/',                   // malformed: no name → glued to emptyval entry, discarded
      'JSESSIONID=sess123; Path=/',        // normal cookie kept
      'XSRF-TOKEN=xsrf-abc; Path=/',      // XSRF extraction
    ].join(', ');

    const loginRes = new Response('', {
      status: 200,
      headers: { 'set-cookie': cookieHeader },
    });
    // Force the fallback path so comma-splitting is used
    (loginRes.headers as any).getSetCookie = undefined;

    fetchSpy
      .mockResolvedValueOnce(loginRes)
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }));

    const client = new ICClient(primaryAccount);
    const result = await client.request('anoka', '/campus/api/test');
    expect(result).toEqual({ ok: true });

    // Verify the data request includes X-XSRF-TOKEN (proving extraction worked)
    const dataCall = fetchSpy.mock.calls[2];
    const dataHeaders = (dataCall[1] as RequestInit).headers as Record<string, string>;
    expect(dataHeaders['X-XSRF-TOKEN']).toBe('xsrf-abc');

    // Verify the Cookie header has JSESSIONID and XSRF-TOKEN but NOT deleted/emptyval
    expect(dataHeaders['Cookie']).toContain('JSESSIONID=sess123');
    expect(dataHeaders['Cookie']).toContain('XSRF-TOKEN=xsrf-abc');
    expect(dataHeaders['Cookie']).not.toContain('deleted');
    expect(dataHeaders['Cookie']).not.toContain('emptyval');
    expect(dataHeaders['Cookie']).not.toContain('expired');
    expect(dataHeaders['Cookie']).not.toContain('noname');
  });

  it('parseSetCookies falls back to get("set-cookie") when getSetCookie is unavailable', async () => {
    // Covers the fallback branch in parseSetCookies when getSetCookie
    // is not present on the headers object (optional chaining + comma fallback).
    const loginRes = new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=fallback; Path=/' } });
    // Delete getSetCookie entirely so optional chaining evaluates to undefined
    (loginRes.headers as any).getSetCookie = undefined;
    fetchSpy
      .mockResolvedValueOnce(loginRes)
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }));
    const client = new ICClient(primaryAccount);
    const result = await client.request('anoka', '/x');
    expect(result).toEqual({ ok: true });
  });
});

describe('ICClient.getFeatures', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  beforeEach(() => { fetchSpy = vi.spyOn(globalThis, 'fetch'); });
  afterEach(() => vi.restoreAllMocks());

  function mockLoginThenGet(jsonData: unknown) {
    fetchSpy
      .mockResolvedValueOnce(new Response('', {
        status: 200,
        headers: { 'set-cookie': 'JSESSIONID=s; Path=/' },
      }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response(JSON.stringify(jsonData), {
        status: 200, headers: { 'content-type': 'application/json' },
      }));
  }

  it('fetches and caches displayOptions per (district, structureID)', async () => {
    const flags = { attendance: true, behavior: false };
    mockLoginThenGet(flags);
    const client = new ICClient(primaryAccount);
    const result = await client.getFeatures('anoka', 3917, '481');
    expect(result).toEqual(flags);
    // Verify the right path was hit
    const dataCall = fetchSpy.mock.calls[2];
    expect(String(dataCall[0])).toContain('/campus/api/portal/displayOptions/3917?personID=481');

    // Second call — cache hit, no new fetch
    const result2 = await client.getFeatures('anoka', 3917, '481');
    expect(result2).toEqual(flags);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('re-fetches after TTL expires', async () => {
    mockLoginThenGet({ attendance: true });
    const client = new ICClient(primaryAccount);
    await client.getFeatures('anoka', 3917, '481');
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    // Force TTL expiry
    const sixHoursMs = 6 * 60 * 60 * 1000;
    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + sixHoursMs);

    // Next call will re-login (session also expired) + re-fetch displayOptions
    fetchSpy
      .mockResolvedValueOnce(new Response('', {
        status: 200, headers: { 'set-cookie': 'JSESSIONID=s2; Path=/' },
      }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response(JSON.stringify({ attendance: false }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }));

    const refreshed = await client.getFeatures('anoka', 3917, '481');
    expect(refreshed).toEqual({ attendance: false });
    expect(fetchSpy).toHaveBeenCalledTimes(6);
  });

  it('returns undefined for flags missing from the response', async () => {
    mockLoginThenGet({ attendance: true });
    const client = new ICClient(primaryAccount);
    const features = await client.getFeatures('anoka', 3917, '481');
    expect(features.attendance).toBe(true);
    expect(features.nonexistent).toBeUndefined();
  });
});

describe('ICClient.fetchDocument', () => {
  afterEach(() => vi.restoreAllMocks());

  function loginThenDoc(res: Response) {
    return vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(res);
  }

  it('returns the bytes and content type in memory, writing nothing', async () => {
    const fetchSpy = loginThenDoc(new Response(new Uint8Array([1, 2, 3]), {
      status: 200, headers: { 'content-type': 'application/pdf' },
    }));
    const doc = await new ICClient(primaryAccount).fetchDocument('anoka', '/campus/doc');
    expect(Array.from(doc.bytes)).toEqual([1, 2, 3]);
    expect(doc.contentType).toBe('application/pdf');
    expect(doc.fileName).toBeUndefined();
    expect(String(fetchSpy.mock.calls[2][0])).toBe('https://anoka.infinitecampus.org/campus/doc');
  });

  it('reads the server-suggested file name from content-disposition, reduced to a basename', async () => {
    loginThenDoc(new Response(new Uint8Array([1]), {
      status: 200, headers: { 'content-disposition': 'attachment; filename="../sub/Report Card.pdf"' },
    }));
    const doc = await new ICClient(primaryAccount).fetchDocument('anoka', '/campus/doc');
    expect(doc.fileName).toBe('Report Card.pdf');
    expect(doc.contentType).toBe('application/octet-stream');
  });

  it('reads an unquoted / RFC 5987 file name', async () => {
    loginThenDoc(new Response(new Uint8Array([1]), {
      status: 200, headers: { 'content-disposition': "inline; filename*=UTF-8''report%20card.pdf" },
    }));
    expect((await new ICClient(primaryAccount).fetchDocument('anoka', '/campus/doc')).fileName).toBe('report card.pdf');
  });

  it('ignores a content-disposition with no usable name', async () => {
    loginThenDoc(new Response(new Uint8Array([1]), {
      status: 200, headers: { 'content-disposition': 'attachment; filename=".."' },
    }));
    expect((await new ICClient(primaryAccount).fetchDocument('anoka', '/campus/doc')).fileName).toBeUndefined();
  });

  it('ignores a bare disposition, and strips a Windows-style directory', async () => {
    loginThenDoc(new Response(new Uint8Array([1]), { status: 200, headers: { 'content-disposition': 'inline' } }));
    expect((await new ICClient(primaryAccount).fetchDocument('anoka', '/campus/doc')).fileName).toBeUndefined();
    vi.restoreAllMocks();
    loginThenDoc(new Response(new Uint8Array([1]), {
      status: 200, headers: { 'content-disposition': 'attachment; filename=C:\\tmp\\card.pdf' },
    }));
    expect((await new ICClient(primaryAccount).fetchDocument('anoka', '/campus/doc')).fileName).toBe('card.pdf');
  });

  it('keeps a malformed percent-encoding verbatim rather than throwing', async () => {
    loginThenDoc(new Response(new Uint8Array([1]), {
      status: 200, headers: { 'content-disposition': "attachment; filename*=UTF-8''bad%E0.pdf" },
    }));
    expect((await new ICClient(primaryAccount).fetchDocument('anoka', '/campus/doc')).fileName).toBe('bad%E0.pdf');
  });

  it('refuses an off-origin documentId before any request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(new ICClient(primaryAccount).fetchDocument('anoka', 'https://evil.example/x'))
      .rejects.toThrow(/DocumentOriginNotAllowed/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('throws IC download <status> on a non-ok response', async () => {
    loginThenDoc(new Response('nope', { status: 404 }));
    await expect(new ICClient(primaryAccount).fetchDocument('anoka', '/campus/doc')).rejects.toThrow(/IC download 404/);
  });
});

describe('ICClient.download', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'ic-test-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

  it('writes response body to destinationPath and returns metadata', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response(new Uint8Array([1,2,3,4,5]), {
        status: 200,
        headers: { 'content-type': 'application/pdf' },
      }));

    const client = new ICClient(primaryAccount);
    const dest = join(dir, 'report.pdf');
    const meta = await client.download('anoka', '/campus/path/to/doc', dest);

    // Verify fetch was called with the base URL + relative path
    const lastCall = fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1];
    expect(String(lastCall[0])).toBe('https://anoka.infinitecampus.org/campus/path/to/doc');
    expect(meta).toEqual({ path: dest, bytes: 5, contentType: 'application/pdf' });
    expect((await readFile(dest)).length).toBe(5);
  });

  it('uses the path verbatim when it is already an absolute URL', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response(new Uint8Array([9, 9, 9]), {
        status: 200,
        headers: { 'content-type': 'application/pdf' },
      }));

    const client = new ICClient(primaryAccount);
    const dest = join(dir, 'report.pdf');
    // absolute URL as delivered by ic_list_documents
    const absoluteUrl = 'https://anoka.infinitecampus.org/campus/grading/reports/reportCard.fop?reportID=15';
    const meta = await client.download('anoka', absoluteUrl, dest);

    const lastCall = fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1];
    // Should be the exact URL, NOT concatenated (no double baseUrl)
    expect(String(lastCall[0])).toBe(absoluteUrl);
    expect(meta.bytes).toBe(3);
  });

  // SEC-1 (fleet-audit#144): documentId is model-controlled, and the fetch
  // carries the parent's live IC session. It must never leave the district's
  // own https origin — and the refusal must come before ANY fetch, so no
  // cookie is ever minted for, or sent to, a foreign host.
  it.each([
    ['a foreign https host', 'https://evil.example/r.pdf'],
    ['plain http on the district host', 'http://anoka.infinitecampus.org/campus/doc'],
    ['a look-alike host suffix', 'https://anoka.infinitecampus.org.evil.example/x'],
    ['userinfo smuggling via a relative path', '@evil.example/x'],
    ['a non-http scheme', 'file:///etc/passwd'],
    ['an unparseable URL', 'https://bad host/x'],
  ])('refuses %s without making any request', async (_label, documentId) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const client = new ICClient(primaryAccount);
    await expect(client.download('anoka', documentId, join(dir, 'x.pdf'))).rejects.toThrow(
      /DocumentOriginNotAllowed/,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // BUG-1 (fleet-audit#142): a stale session (restored from disk, or idled
  // out server-side) must be invalidated, re-minted and the download replayed
  // once — the same contract request() has via withSession.
  it('re-logs in and replays the download once on a 401', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=stale' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=fresh' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response(new Uint8Array([4, 2]), {
        status: 200, headers: { 'content-type': 'application/pdf' },
      }));
    const client = new ICClient(primaryAccount);
    const dest = join(dir, 'replayed.pdf');
    const meta = await client.download('anoka', '/campus/doc', dest);
    expect(meta.bytes).toBe(2);
    const last = fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1];
    expect(((last[1] as RequestInit).headers as Record<string, string>).Cookie).toContain('JSESSIONID=fresh');
  });

  it('throws SessionExpired when the replayed download 401s again', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=a' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response('', { status: 401 }));
    const client = new ICClient(primaryAccount);
    await expect(client.download('anoka', '/campus/doc', join(dir, 'x.pdf'))).rejects.toThrow(/Session expired/);
  });

  // SEC-2 (fleet-audit#145): destinationPath is model-controlled. Writes are
  // confined to IC_DOWNLOAD_DIR and never follow a symlink, and every refusal
  // happens before any request (so nothing is fetched, let alone written).
  describe('destination confinement', () => {
    let fetchSpy: MockInstance<typeof fetch>;
    beforeEach(() => {
      process.env.IC_DOWNLOAD_DIR = dir;
      fetchSpy = vi.spyOn(globalThis, 'fetch');
    });

    function okFetches() {
      fetchSpy
        .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
        .mockResolvedValueOnce(noLinkedAccounts())
        .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), {
          status: 200, headers: { 'content-type': 'application/pdf' },
        }));
    }

    it.each([
      ['an absolute path elsewhere', () => join(tmpdir(), `ic-outside-${process.pid}.pdf`)],
      ['a ../ escape', () => join(dir, '..', 'escaped.pdf')],
      ['the download dir\'s parent itself', () => '..'],
      ['a relative ../ escape', () => '../escaped.pdf'],
    ])('refuses %s without making any request', async (_label, dest) => {
      const client = new ICClient(primaryAccount);
      await expect(client.download('anoka', '/x', dest())).rejects.toThrow(/PathOutsideDownloadDir/);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('refuses the download directory itself as the destination, without any request', async () => {
      const client = new ICClient(primaryAccount);
      await expect(client.download('anoka', '/x', dir)).rejects.toThrow(/PathOutsideDownloadDir|InvalidPath/);
      await expect(client.download('anoka', '/x', '.')).rejects.toThrow(/PathOutsideDownloadDir|InvalidPath/);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('refuses a symlinked parent directory that points outside', async () => {
      const outside = await mkdtemp(join(tmpdir(), 'ic-outside-'));
      try {
        await symlink(outside, join(dir, 'link'));
        const client = new ICClient(primaryAccount);
        await expect(client.download('anoka', '/x', join(dir, 'link', 'a.pdf'))).rejects.toThrow(
          /PathOutsideDownloadDir/,
        );
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    it('refuses to write through a symlink, even with overwrite', async () => {
      const outside = await mkdtemp(join(tmpdir(), 'ic-outside-'));
      try {
        await fsWriteFile(join(outside, 'victim'), 'keep');
        await symlink(join(outside, 'victim'), join(dir, 'a.pdf'));
        const client = new ICClient(primaryAccount);
        await expect(
          client.download('anoka', '/x', join(dir, 'a.pdf'), { overwrite: true }),
        ).rejects.toThrow(/InvalidPath.*symlink/);
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(await readFile(join(outside, 'victim'), 'utf8')).toBe('keep');
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    it.each([
      ['with overwrite', { overwrite: true }],
      ['without overwrite', {}],
    ])('refuses a symlink planted after the pre-flight check (%s)', async (_label, opts) => {
      // The pre-flight lstat and the write are separated by a network fetch;
      // a link that appears in that window must not redirect the write.
      const outside = await mkdtemp(join(tmpdir(), 'ic-outside-'));
      try {
        await fsWriteFile(join(outside, 'victim'), 'keep');
        fetchSpy
          .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
          .mockResolvedValueOnce(noLinkedAccounts())
          .mockImplementationOnce(async () => {
            await symlink(join(outside, 'victim'), join(dir, 'race.pdf'));
            return new Response(new Uint8Array([1, 2, 3]), {
              status: 200, headers: { 'content-type': 'application/pdf' },
            });
          });
        const client = new ICClient(primaryAccount);
        await expect(
          client.download('anoka', '/x', join(dir, 'race.pdf'), opts),
        // Named for what it is in both modes: O_EXCL reports EEXIST for a
        // planted link, which writeFileSafe identifies as a symlink.
        ).rejects.toThrow(/InvalidPath.*symlink/);
        expect(await readFile(join(outside, 'victim'), 'utf8')).toBe('keep');
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    it('refuses a regular file that appeared during the fetch, without overwrite', async () => {
      fetchSpy
        .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
        .mockResolvedValueOnce(noLinkedAccounts())
        .mockImplementationOnce(async () => {
          await fsWriteFile(join(dir, 'late.pdf'), 'keep');
          return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
        });
      const client = new ICClient(primaryAccount);
      await expect(client.download('anoka', '/x', join(dir, 'late.pdf'))).rejects.toThrow(/FileExists/);
      expect(await readFile(join(dir, 'late.pdf'), 'utf8')).toBe('keep');
    });

    it('surfaces other write errors as-is (parent removed mid-fetch)', async () => {
      await mkdir(join(dir, 'gone'));
      fetchSpy
        .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
        .mockResolvedValueOnce(noLinkedAccounts())
        .mockImplementationOnce(async () => {
          await rm(join(dir, 'gone'), { recursive: true });
          return new Response(new Uint8Array([1]), { status: 200 });
        });
      const client = new ICClient(primaryAccount);
      await expect(client.download('anoka', '/x', join(dir, 'gone', 'a.pdf'))).rejects.toThrow(/ENOENT/);
    });

    it('refuses when the download directory does not exist', async () => {
      process.env.IC_DOWNLOAD_DIR = join(dir, 'missing');
      const client = new ICClient(primaryAccount);
      await expect(client.download('anoka', '/x', join(dir, 'missing', 'a.pdf'))).rejects.toThrow(
        /DownloadDirMissing/,
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('resolves a relative destinationPath against the download dir', async () => {
      okFetches();
      await mkdir(join(dir, 'kid'));
      const client = new ICClient(primaryAccount);
      const meta = await client.download('anoka', '/x', 'kid/report.pdf');
      expect(meta.path).toBe(join(dir, 'kid', 'report.pdf'));
      expect((await readFile(join(dir, 'kid', 'report.pdf'))).length).toBe(3);
    });

    it('accepts a download dir that is itself reached through a symlink', async () => {
      okFetches();
      const alias = join(dir, 'alias');
      await mkdir(join(dir, 'real'));
      await symlink(join(dir, 'real'), alias);
      process.env.IC_DOWNLOAD_DIR = alias;
      const client = new ICClient(primaryAccount);
      const meta = await client.download('anoka', '/x', join(alias, 'r.pdf'));
      expect(meta.bytes).toBe(3);
      expect(basename(meta.path)).toBe('r.pdf');
      expect((await readFile(join(dir, 'real', 'r.pdf'))).length).toBe(3);
    });
  });

  it('throws InvalidPath when destination is a directory', async () => {
    const client = new ICClient(primaryAccount);
    await expect(client.download('anoka', '/x', dir)).rejects.toThrow(/InvalidPath|destinationPath/);
  });

  it('throws ParentDirectoryMissing when parent dir does not exist', async () => {
    const client = new ICClient(primaryAccount);
    await expect(client.download('anoka', '/x', join(dir, 'nope', 'x.pdf'))).rejects.toThrow(/ParentDirectoryMissing/);
  });

  it('throws FileExists when file is present and overwrite not set', async () => {
    const dest = join(dir, 'r.pdf');
    await fsWriteFile(dest, 'hi');
    const client = new ICClient(primaryAccount);
    await expect(client.download('anoka', '/x', dest)).rejects.toThrow(/FileExists/);
  });

  it('sends X-XSRF-TOKEN header on download when login returns XSRF-TOKEN cookie', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const loginRes = new Response('', {
      status: 200,
      headers: { 'set-cookie': 'JSESSIONID=b; Path=/' },
    });
    // Force fallback path to inject XSRF-TOKEN via comma-separated header
    (loginRes.headers as any).getSetCookie = undefined;
    Object.defineProperty(loginRes.headers, 'get', {
      value: (name: string) => {
        if (name === 'set-cookie') return 'JSESSIONID=b; Path=/, XSRF-TOKEN=tok123; Path=/';
        return null;
      },
    });
    fetchSpy
      .mockResolvedValueOnce(loginRes)
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response(new Uint8Array([7, 8]), {
        status: 200, headers: { 'content-type': 'application/pdf' },
      }));
    const dest = join(dir, 'xsrf.pdf');
    const client = new ICClient(primaryAccount);
    const meta = await client.download('anoka', '/x', dest);
    expect(meta.bytes).toBe(2);
    // Verify the download fetch included X-XSRF-TOKEN
    const dlCall = fetchSpy.mock.calls[2];
    const dlHeaders = (dlCall[1] as RequestInit).headers as Record<string, string>;
    expect(dlHeaders['X-XSRF-TOKEN']).toBe('tok123');
  });

  it('overwrites when overwrite:true', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response(new Uint8Array([9,9,9]), {
        status: 200, headers: { 'content-type': 'application/pdf' },
      }));
    const dest = join(dir, 'r.pdf');
    await fsWriteFile(dest, 'old');
    const client = new ICClient(primaryAccount);
    const meta = await client.download('anoka', '/x', dest, { overwrite: true });
    expect(meta.bytes).toBe(3);
  });

  // PRIV-1 (fleet-audit#1027): a child's report card must not land
  // world-readable (0644 under the default umask) — owner-only, like the
  // 0600 session cache that protects it.
  describe.skipIf(process.platform === 'win32')('file mode', () => {
    const mockDownload = () => {
      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
        .mockResolvedValueOnce(noLinkedAccounts())
        .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), {
          status: 200, headers: { 'content-type': 'application/pdf' },
        }));
    };

    it('creates the downloaded file owner-only (0600)', async () => {
      mockDownload();
      const dest = join(dir, 'card.pdf');
      await new ICClient(primaryAccount).download('anoka', '/x', dest);
      expect((await stat(dest)).mode & 0o777).toBe(0o600);
    });

    it('tightens an existing world-readable file to 0600 when overwriting', async () => {
      mockDownload();
      const dest = join(dir, 'card.pdf');
      await fsWriteFile(dest, 'old', { mode: 0o644 });
      await new ICClient(primaryAccount).download('anoka', '/x', dest, { overwrite: true });
      expect((await stat(dest)).mode & 0o777).toBe(0o600);
    });
  });
});

describe('ICClient — CUPS linked district discovery', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  beforeEach(() => { fetchSpy = vi.spyOn(globalThis, 'fetch'); });
  afterEach(() => vi.restoreAllMocks());

  const linkedAccount = {
    districtName: 'district2',
    clientId: 'client2',
    districtLoginUrl: 'https://d2.infinitecampus.org/campus/verify.jsp',
    appName: 'district2app',
    userId: 42,
    state: 'ACTIVE',
  };

  /** Build a mockImplementation handler for the full CUPS happy path. */
  function cupsHappyPathHandler(opts?: { tokenFail?: boolean; verifyBody?: string; verifyCookies?: boolean }) {
    return async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);

      // Primary login
      if (u.includes('anoka.infinitecampus.org/campus/verify.jsp')) {
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=primary; Path=/, XSRF-TOKEN=xsrf1; Path=/' } });
      }
      // CUPS linkedAccounts
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [linkedAccount] }), { status: 200 });
      }
      // CUPS loginToken
      if (u.includes('/cups/loginToken')) {
        if (opts?.tokenFail) return new Response('', { status: 403 });
        return new Response(JSON.stringify({ token: { token: 'jwt123' } }), { status: 200 });
      }
      // originalDistrict
      if (u.includes('/userAccountSwitch/originalDistrict')) {
        return new Response(JSON.stringify({ clientID: 'orig123' }), { status: 200 });
      }
      // districts/current
      if (u.includes('/districts/current')) {
        return new Response(JSON.stringify({ name: 'Anoka District' }), { status: 200 });
      }
      // D2 verify (linked district login)
      if (u.includes('d2.infinitecampus.org/campus/verify.jsp')) {
        const body = opts?.verifyBody ?? '<AUTHENTICATION>success</AUTHENTICATION>';
        const headers: Record<string, string> = {};
        if (opts?.verifyCookies !== false) {
          headers['set-cookie'] = 'JSESSIONID=linked-sess; Path=/, XSRF-TOKEN=xsrf-linked; Path=/';
        }
        return new Response(body, { status: 200, headers });
      }
      // Data requests
      return new Response(JSON.stringify({ data: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
  }

  // BUG-1 (fleet-audit#142): download() must resolve a linked district the
  // same way request() does, or a cold-start document download for it fails.
  it('download discovers a linked district on a cold start', async () => {
    fetchSpy.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url) === 'https://d2.infinitecampus.org/campus/doc.pdf') {
        return new Response(new Uint8Array([1, 2]), { status: 200, headers: { 'content-type': 'application/pdf' } });
      }
      return cupsHappyPathHandler()(url, init);
    });
    const dir = await mkdtemp(join(tmpdir(), 'ic-linked-dl-'));
    try {
      const client = new ICClient(primaryAccount);
      const meta = await client.download('district2', '/campus/doc.pdf', join(dir, 'd.pdf'));
      expect(meta.bytes).toBe(2);
      const dl = fetchSpy.mock.calls.find((c) => String(c[0]) === 'https://d2.infinitecampus.org/campus/doc.pdf')!;
      expect(((dl[1] as RequestInit).headers as Record<string, string>).Cookie).toContain('JSESSIONID=linked-sess');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('discovers and authenticates a linked district on login', async () => {
    fetchSpy.mockImplementation(cupsHappyPathHandler());

    const client = new ICClient(primaryAccount);
    const result = await client.request<{ data: string }>('anoka', '/campus/api/test');
    expect(result).toEqual({ data: 'ok' });

    // Linked district should appear in listDistricts
    const districts = client.listDistricts();
    expect(districts).toHaveLength(2);
    // The primary is never `linked` (it is what the others are linked THROUGH),
    // so `primary` is what says it is the account's own district — not a
    // broken one.
    expect(districts).toContainEqual({ name: 'anoka', baseUrl: 'https://anoka.infinitecampus.org', primary: true, linked: false });
    expect(districts).toContainEqual({ name: 'district2', baseUrl: 'https://d2.infinitecampus.org', primary: false, linked: true });

    // Data request on linked district should work
    const linked = await client.request<{ data: string }>('district2', '/campus/api/test');
    expect(linked).toEqual({ data: 'ok' });
  });

  // SEC-1 (fleet-audit#1030): loadAccount refuses a non-https IC_BASE_URL, and
  // a linked district discovered through CUPS must meet the same bar — its
  // login URL comes from the primary's JSON, and both the CUPS token and every
  // later request carrying the linked session cookies would go over cleartext.
  it('skips a linked district whose districtLoginUrl is not https, before minting a CUPS token', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const insecure = { ...linkedAccount, districtName: 'plain', districtLoginUrl: 'http://plain.example.org/campus/verify.jsp' };
    fetchSpy.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [insecure, linkedAccount] }), { status: 200 });
      }
      return cupsHappyPathHandler()(url, init);
    });

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');

    const names = client.listDistricts().map((d) => d.name);
    expect(names).toEqual(['anoka', 'district2']);
    const urls = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.startsWith('http://'))).toBe(false);
    // One token for the https district, none for the cleartext one.
    expect(urls.filter((u) => u.includes('/cups/loginToken'))).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('not https'));
    errorSpy.mockRestore();
  });

  it('skips a linked district whose districtLoginUrl is not a URL at all', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = { ...linkedAccount, districtName: 'broken', districtLoginUrl: 'not a url' };
    fetchSpy.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [broken] }), { status: 200 });
      }
      return cupsHappyPathHandler()(url, init);
    });

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');

    expect(client.listDistricts().map((d) => d.name)).toEqual(['anoka']);
    expect(fetchSpy.mock.calls.some((c) => String(c[0]).includes('/cups/loginToken'))).toBe(false);
    errorSpy.mockRestore();
  });

  it('handles no linked accounts gracefully', async () => {
    fetchSpy.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/campus/verify.jsp')) {
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=s; Path=/' } });
      }
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');
    expect(client.listDistricts()).toHaveLength(1);
  });

  it('gracefully degrades when CUPS loginToken fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchSpy.mockImplementation(cupsHappyPathHandler({ tokenFail: true }));

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');

    // Primary district works, linked not discovered
    expect(client.listDistricts()).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('CUPS loginToken failed'));
    errorSpy.mockRestore();
  });

  it('gracefully degrades when linked district verify fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchSpy.mockImplementation(cupsHappyPathHandler({ verifyBody: '<AUTHENTICATION>type-mismatch</AUTHENTICATION>' }));

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');

    expect(client.listDistricts()).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('CUPS switch to district2 failed'));
    errorSpy.mockRestore();
  });

  it('gracefully degrades when linked district verify returns no cookies', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchSpy.mockImplementation(cupsHappyPathHandler({ verifyBody: '<AUTHENTICATION>success</AUTHENTICATION>', verifyCookies: false }));

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');

    expect(client.listDistricts()).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('no cookies'));
    errorSpy.mockRestore();
  });

  it('re-authenticates linked district through primary on 401', async () => {
    let callCount = 0;
    let linkedDataCallCount = 0;

    fetchSpy.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      callCount++;

      // Primary login
      if (u.includes('anoka.infinitecampus.org/campus/verify.jsp')) {
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=primary; Path=/, XSRF-TOKEN=xsrf1; Path=/' } });
      }
      // CUPS linkedAccounts
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [linkedAccount] }), { status: 200 });
      }
      // CUPS loginToken
      if (u.includes('/cups/loginToken')) {
        return new Response(JSON.stringify({ token: { token: 'jwt123' } }), { status: 200 });
      }
      // originalDistrict
      if (u.includes('/userAccountSwitch/originalDistrict')) {
        return new Response(JSON.stringify({ clientID: 'orig123' }), { status: 200 });
      }
      // districts/current
      if (u.includes('/districts/current')) {
        return new Response(JSON.stringify({ name: 'Anoka District' }), { status: 200 });
      }
      // D2 verify (linked district login)
      if (u.includes('d2.infinitecampus.org/campus/verify.jsp')) {
        return new Response('<AUTHENTICATION>success</AUTHENTICATION>', {
          status: 200,
          headers: { 'set-cookie': 'JSESSIONID=linked-sess; Path=/, XSRF-TOKEN=xsrf-linked; Path=/' },
        });
      }
      // Data request on linked district
      if (u.includes('d2.infinitecampus.org')) {
        linkedDataCallCount++;
        // First data request on linked district returns 401, second succeeds
        if (linkedDataCallCount === 1) {
          return new Response('', { status: 401 });
        }
        return new Response(JSON.stringify({ data: 'refreshed' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      // Data request on primary
      return new Response(JSON.stringify({ data: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ICClient(primaryAccount);
    // First request on primary triggers login + CUPS discovery
    await client.request('anoka', '/campus/api/test');
    expect(client.listDistricts()).toHaveLength(2);

    // Request on linked district — first attempt returns 401, triggers primary re-login + re-discovery, then retry succeeds
    const result = await client.request<{ data: string }>('district2', '/campus/api/test');
    expect(result).toEqual({ data: 'refreshed' });
  });

  it('re-authenticates an expired linked-district session via the primary, not a placeholder POST', async () => {
    // Reproduces the bug where a linked-district session that expires by TTL
    // (not a 401) routes through login(), which POSTed the synthetic
    // '(linked)'/'(linked)' creds to the linked district's verify.jsp →
    // password-error → misleading "Check IC_USERNAME and IC_PASSWORD".
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let linkedVerifyCalls = 0;

    fetchSpy.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('anoka.infinitecampus.org/campus/verify.jsp')) {
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=primary; Path=/, XSRF-TOKEN=xsrf1; Path=/' } });
      }
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [linkedAccount] }), { status: 200 });
      }
      if (u.includes('/cups/loginToken')) {
        return new Response(JSON.stringify({ token: { token: 'jwt123' } }), { status: 200 });
      }
      if (u.includes('/userAccountSwitch/originalDistrict')) {
        return new Response(JSON.stringify({ clientID: 'orig123' }), { status: 200 });
      }
      if (u.includes('/districts/current')) {
        return new Response(JSON.stringify({ name: 'Anoka District' }), { status: 200 });
      }
      if (u.includes('d2.infinitecampus.org/campus/verify.jsp')) {
        linkedVerifyCalls++;
        const body = init?.body != null ? String(init.body) : '';
        // The CUPS switch carries a cupsToken in the form body. A buggy direct
        // re-login would POST the placeholder creds in the URL query string
        // (?username=(linked)&password=(linked)) and IC returns password-error.
        if (u.includes('username=') || body.includes('(linked)') || !body.includes('cupsToken')) {
          return new Response('<AUTHENTICATION>password-error</AUTHENTICATION>', { status: 200 });
        }
        return new Response('<AUTHENTICATION>success</AUTHENTICATION>', {
          status: 200,
          headers: { 'set-cookie': 'JSESSIONID=linked-sess2; Path=/, XSRF-TOKEN=xsrf-linked2; Path=/' },
        });
      }
      return new Response(JSON.stringify({ data: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ICClient(primaryAccount);
    // Prime: primary login + CUPS discovery establishes the linked session.
    await client.request('anoka', '/campus/api/test');
    expect(client.listDistricts()).toHaveLength(2);
    const verifyCallsAfterDiscovery = linkedVerifyCalls;

    // Force TTL expiry on ALL sessions (linked + primary).
    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 6 * 60 * 60 * 1000);

    // Request the linked district after its session expired. This must NOT
    // throw AuthFailedError and must re-auth through the primary's CUPS flow.
    const result = await client.request<{ data: string }>('district2', '/campus/api/test');
    expect(result).toEqual({ data: 'ok' });

    // The linked district must only ever be reached via the CUPS switch POST
    // (form body with cupsToken) — never a placeholder verify.jsp re-login.
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('password-error'));
    // No misleading bad-credentials surfaced.
    expect(linkedVerifyCalls).toBeGreaterThan(verifyCallsAfterDiscovery); // re-auth happened via CUPS

    errorSpy.mockRestore();
  });

  it('surfaces a clear error when a TTL-expired linked session cannot be re-established', async () => {
    // If the primary re-login succeeds but re-discovery no longer restores the
    // linked district (e.g. CUPS loginToken now fails), login() must throw an
    // AuthFailedError naming the linked district rather than leaving a null
    // session for callers.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let loginTokenCalls = 0;

    fetchSpy.mockImplementation(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (u.includes('anoka.infinitecampus.org/campus/verify.jsp')) {
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=p; Path=/' } });
      }
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [linkedAccount] }), { status: 200 });
      }
      if (u.includes('/cups/loginToken')) {
        loginTokenCalls++;
        // First discovery succeeds; the re-discovery after TTL expiry fails,
        // so the linked session is not restored.
        if (loginTokenCalls === 1) {
          return new Response(JSON.stringify({ token: { token: 'jwt' } }), { status: 200 });
        }
        return new Response('', { status: 403 });
      }
      if (u.includes('/userAccountSwitch/originalDistrict')) {
        return new Response(JSON.stringify({ clientID: 'c' }), { status: 200 });
      }
      if (u.includes('/districts/current')) {
        return new Response(JSON.stringify({ name: 'P' }), { status: 200 });
      }
      if (u.includes('d2.infinitecampus.org/campus/verify.jsp')) {
        return new Response('<AUTHENTICATION>success</AUTHENTICATION>', {
          status: 200,
          headers: { 'set-cookie': 'JSESSIONID=l; Path=/' },
        });
      }
      return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');
    expect(client.listDistricts()).toHaveLength(2);

    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 6 * 60 * 60 * 1000);

    await expect(client.request('district2', '/campus/api/test')).rejects.toThrow(
      /could not be re-established via the primary district/,
    );
    // The creds are known-good here (SSO re-discovery failed), so the message
    // must NOT point the user at IC_USERNAME/IC_PASSWORD.
    await expect(client.request('district2', '/campus/api/test')).rejects.toThrow(
      /Sign in again at the IC portal/,
    );
    errorSpy.mockRestore();
  });

  it('does not re-discover linked districts when logging in a linked district', async () => {
    // Set up happy path, then force TTL expiry on linked district only.
    // The re-login of primary (triggered by 401 on linked) should re-discover,
    // but the linked district itself should NOT call discoverLinkedDistricts.
    let linkedAccountsFetchCount = 0;

    fetchSpy.mockImplementation(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (u.includes('anoka.infinitecampus.org/campus/verify.jsp')) {
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=p; Path=/' } });
      }
      if (u.includes('/cups/linkedAccounts')) {
        linkedAccountsFetchCount++;
        return new Response(JSON.stringify({ accounts: [linkedAccount] }), { status: 200 });
      }
      if (u.includes('/cups/loginToken')) {
        return new Response(JSON.stringify({ token: { token: 'jwt' } }), { status: 200 });
      }
      if (u.includes('/userAccountSwitch/originalDistrict')) {
        return new Response(JSON.stringify({ clientID: 'c' }), { status: 200 });
      }
      if (u.includes('/districts/current')) {
        return new Response(JSON.stringify({ name: 'P' }), { status: 200 });
      }
      if (u.includes('d2.infinitecampus.org/campus/verify.jsp')) {
        return new Response('<AUTHENTICATION>success</AUTHENTICATION>', {
          status: 200,
          headers: { 'set-cookie': 'JSESSIONID=l; Path=/' },
        });
      }
      return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');
    expect(linkedAccountsFetchCount).toBe(1); // initial discovery

    // linkedAccounts is only called once per primary login, not for linked district logins
    await client.request('district2', '/campus/api/test');
    expect(linkedAccountsFetchCount).toBe(1);
  });

  it('silently skips when linkedAccounts endpoint returns non-ok', async () => {
    fetchSpy.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/campus/verify.jsp')) {
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=s; Path=/' } });
      }
      if (u.includes('/cups/linkedAccounts')) {
        return new Response('', { status: 404 });
      }
      return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');
    expect(client.listDistricts()).toHaveLength(1);
  });

  it('silently skips when originalDistrict or districts/current returns non-ok', async () => {
    fetchSpy.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/campus/verify.jsp')) {
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=s; Path=/' } });
      }
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [linkedAccount] }), { status: 200 });
      }
      if (u.includes('/userAccountSwitch/originalDistrict')) {
        return new Response('', { status: 500 });
      }
      if (u.includes('/districts/current')) {
        return new Response(JSON.stringify({ name: 'P' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');
    expect(client.listDistricts()).toHaveLength(1);
  });

  it('logs and continues when CUPS flow throws an exception for one linked account', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let tokenCallCount = 0;

    fetchSpy.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/campus/verify.jsp') && u.includes('anoka')) {
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=s; Path=/' } });
      }
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [linkedAccount] }), { status: 200 });
      }
      if (u.includes('/cups/loginToken')) {
        tokenCallCount++;
        throw new Error('network down');
      }
      if (u.includes('/userAccountSwitch/originalDistrict')) {
        return new Response(JSON.stringify({ clientID: 'c' }), { status: 200 });
      }
      if (u.includes('/districts/current')) {
        return new Response(JSON.stringify({ name: 'P' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ICClient(primaryAccount);
    // Should not throw despite network error in CUPS flow
    await client.request('anoka', '/campus/api/test');
    expect(client.listDistricts()).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('CUPS flow failed for district2'));
    errorSpy.mockRestore();
  });

  it('re-authenticates a TTL-expired linked district through the primary (no placeholder verify.jsp)', async () => {
    // When a linked-district session expires by TTL, login() routes through the
    // primary's CUPS re-discovery instead of POSTing the synthetic '(linked)'
    // creds to the linked district's own verify.jsp. The primary re-login runs
    // discoverLinkedDistricts exactly once; the linked district never POSTs a
    // direct placeholder login.
    let linkedAccountsFetchCount = 0;
    let linkedVerifyCount = 0;

    fetchSpy.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('anoka.infinitecampus.org/campus/verify.jsp')) {
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=p; Path=/' } });
      }
      if (u.includes('/cups/linkedAccounts')) {
        linkedAccountsFetchCount++;
        return new Response(JSON.stringify({ accounts: [linkedAccount] }), { status: 200 });
      }
      if (u.includes('/cups/loginToken')) {
        return new Response(JSON.stringify({ token: { token: 'jwt' } }), { status: 200 });
      }
      if (u.includes('/userAccountSwitch/originalDistrict')) {
        return new Response(JSON.stringify({ clientID: 'c' }), { status: 200 });
      }
      if (u.includes('/districts/current')) {
        return new Response(JSON.stringify({ name: 'P' }), { status: 200 });
      }
      if (u.includes('d2.infinitecampus.org/campus/verify.jsp')) {
        linkedVerifyCount++;
        // Only the CUPS switch (form body with cupsToken) is legitimate.
        const body = init?.body != null ? String(init.body) : '';
        expect(u).not.toContain('username=');
        expect(body).toContain('cupsToken');
        return new Response('<AUTHENTICATION>success</AUTHENTICATION>', {
          status: 200,
          headers: { 'set-cookie': 'JSESSIONID=l; Path=/' },
        });
      }
      return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');
    expect(linkedAccountsFetchCount).toBe(1);
    expect(linkedVerifyCount).toBe(1); // initial CUPS switch during discovery
    expect(client.listDistricts()).toHaveLength(2);

    // Force TTL expiry on every session to trigger login() on the synthetic account
    const sixHoursMs = 6 * 60 * 60 * 1000;
    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + sixHoursMs);

    // ensureSession → login on the linked district routes through the primary,
    // which re-runs discovery (one more linkedAccounts call + one more CUPS switch).
    await client.request('district2', '/campus/api/test');
    expect(linkedAccountsFetchCount).toBe(2); // primary re-login re-discovered
    expect(linkedVerifyCount).toBe(2);        // re-established via CUPS switch, not placeholder
  });

  it('handles non-Error throw in per-account CUPS catch block', async () => {
    // Covers line 187: e instanceof Error false branch
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    fetchSpy.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/campus/verify.jsp') && u.includes('anoka')) {
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=s; Path=/' } });
      }
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [linkedAccount] }), { status: 200 });
      }
      if (u.includes('/cups/loginToken')) {
        throw 'string-error'; // non-Error throw
      }
      if (u.includes('/userAccountSwitch/originalDistrict')) {
        return new Response(JSON.stringify({ clientID: 'c' }), { status: 200 });
      }
      if (u.includes('/districts/current')) {
        return new Response(JSON.stringify({ name: 'P' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('string-error'));
    errorSpy.mockRestore();
  });

  it('handles non-Error throw in top-level discovery catch block', async () => {
    // Covers line 192: e instanceof Error false branch in outer catch
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    fetchSpy.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/campus/verify.jsp')) {
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=s; Path=/' } });
      }
      if (u.includes('/cups/linkedAccounts')) {
        throw 42; // non-Error throw
      }
      return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('42'));
    errorSpy.mockRestore();
  });

  it('invalidates all linked sessions from same primary on 401 (multi-linked)', async () => {
    // Covers line 255: loop that invalidates all linked districts from a primary.
    // Two linked districts from same primary; 401 on one should invalidate both.
    const linkedAccount2 = {
      ...linkedAccount,
      districtName: 'district3',
      clientId: 'client3',
      districtLoginUrl: 'https://d3.infinitecampus.org/campus/verify.jsp',
      appName: 'district3app',
      userId: 43,
    };
    let d2DataCalls = 0;

    fetchSpy.mockImplementation(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (u.includes('anoka.infinitecampus.org/campus/verify.jsp')) {
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=p; Path=/' } });
      }
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [linkedAccount, linkedAccount2] }), { status: 200 });
      }
      if (u.includes('/cups/loginToken')) {
        return new Response(JSON.stringify({ token: { token: 'jwt' } }), { status: 200 });
      }
      if (u.includes('/userAccountSwitch/originalDistrict')) {
        return new Response(JSON.stringify({ clientID: 'c' }), { status: 200 });
      }
      if (u.includes('/districts/current')) {
        return new Response(JSON.stringify({ name: 'P' }), { status: 200 });
      }
      if (u.includes('d2.infinitecampus.org/campus/verify.jsp') || u.includes('d3.infinitecampus.org/campus/verify.jsp')) {
        return new Response('<AUTHENTICATION>success</AUTHENTICATION>', {
          status: 200,
          headers: { 'set-cookie': 'JSESSIONID=l; Path=/' },
        });
      }
      if (u.includes('d2.infinitecampus.org')) {
        d2DataCalls++;
        if (d2DataCalls === 1) return new Response('', { status: 401 });
        return new Response(JSON.stringify({ data: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');
    expect(client.listDistricts()).toHaveLength(3);

    // 401 on district2 should invalidate primary + all linked, then re-login primary which re-discovers all
    const result = await client.request<{ data: string }>('district2', '/campus/api/test');
    expect(result).toEqual({ data: 'ok' });
    expect(client.listDistricts()).toHaveLength(3);
  });

  it('keeps the primary and sibling sessions when a linked 401 is a CDN/WAF refusal page', async () => {
    // A refusal page from an edge in front of IC judged no session
    // (chrischall/mcp-host#1015): dropping the primary + every linked session
    // would force a full primary re-login + rediscovery for nothing.
    const linkedAccount2 = {
      ...linkedAccount,
      districtName: 'district3',
      clientId: 'client3',
      districtLoginUrl: 'https://d3.infinitecampus.org/campus/verify.jsp',
      appName: 'district3app',
      userId: 43,
    };
    let primaryLogins = 0;
    let siblingLogins = 0;
    fetchSpy.mockImplementation(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (u.includes('anoka.infinitecampus.org/campus/verify.jsp')) {
        primaryLogins++;
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=p; Path=/' } });
      }
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [linkedAccount, linkedAccount2] }), { status: 200 });
      }
      if (u.includes('/cups/loginToken')) {
        return new Response(JSON.stringify({ token: { token: 'jwt' } }), { status: 200 });
      }
      if (u.includes('/userAccountSwitch/originalDistrict')) {
        return new Response(JSON.stringify({ clientID: 'c' }), { status: 200 });
      }
      if (u.includes('/districts/current')) {
        return new Response(JSON.stringify({ name: 'P' }), { status: 200 });
      }
      if (u.includes('d3.infinitecampus.org/campus/verify.jsp')) {
        siblingLogins++;
        return new Response('<AUTHENTICATION>success</AUTHENTICATION>', {
          status: 200,
          headers: { 'set-cookie': 'JSESSIONID=l3; Path=/' },
        });
      }
      if (u.includes('d2.infinitecampus.org/campus/verify.jsp')) {
        return new Response('<AUTHENTICATION>success</AUTHENTICATION>', {
          status: 200,
          headers: { 'set-cookie': 'JSESSIONID=l; Path=/' },
        });
      }
      if (u.includes('d2.infinitecampus.org')) {
        return new Response(
          '<HTML><HEAD><TITLE>ERROR: The request could not be satisfied</TITLE></HEAD><BODY>' +
            '<H1>401 ERROR</H1><H2>The request could not be satisfied.</H2>Request blocked.' +
            '<PRE>Generated by cloudfront (CloudFront)</PRE></BODY></HTML>',
          { status: 401, headers: { 'content-type': 'text/html', server: 'CloudFront' } },
        );
      }
      return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/test');
    await client.request('district3', '/campus/api/test');
    const before = { primaryLogins, siblingLogins };

    await expect(client.request('district2', '/campus/api/test')).rejects.toThrow();

    // Neither the primary nor the sibling linked session was dropped.
    await client.request('anoka', '/campus/api/test');
    await client.request('district3', '/campus/api/test');
    expect({ primaryLogins, siblingLogins }).toEqual(before);
  });

  it('logs top-level discoverLinkedDistricts exception without failing login', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    fetchSpy.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/campus/verify.jsp')) {
        return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=s; Path=/' } });
      }
      if (u.includes('/cups/linkedAccounts')) {
        throw new Error('unexpected crash');
      }
      return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ICClient(primaryAccount);
    // Should not throw
    await client.request('anoka', '/campus/api/test');
    expect(client.listDistricts()).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Linked district discovery failed'));
    errorSpy.mockRestore();
  });
});

describe('ICClient — fetchproxy mode (preloaded session)', () => {
  // In fetchproxy mode the client receives cookies pre-loaded from a
  // signed-in browser tab and skips the verify.jsp POST entirely. The
  // account.username / account.password are empty strings (the resolver
  // synthesizes them that way). On the very first request we still need to
  // run CUPS linked-district discovery, and on a 401 (or TTL expiry) we
  // refuse to attempt verify.jsp because there are no creds to send — the
  // user must re-sign-in in the browser.
  const fpAccount: Account = {
    ...primaryAccount,
    username: '',
    password: '',
  };
  const preloaded = {
    cookieHeader: 'JSESSIONID=fp-sess; XSRF-TOKEN=fp-xsrf',
    xsrfToken: 'fp-xsrf',
  };
  let fetchSpy: MockInstance<typeof fetch>;
  beforeEach(() => { fetchSpy = vi.spyOn(globalThis, 'fetch'); });
  afterEach(() => vi.restoreAllMocks());

  it('uses the preloaded cookies on the very first request (no verify.jsp POST)', async () => {
    fetchSpy
      // CUPS linkedAccounts (no linked accounts)
      .mockResolvedValueOnce(noLinkedAccounts())
      // GET data
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }));

    const client = new ICClient(fpAccount, { refreshSession: async () => preloaded });
    const result = await client.request<{ ok: boolean }>('anoka', '/campus/api/test');
    expect(result).toEqual({ ok: true });

    // No verify.jsp call should have happened.
    const verifyCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).includes('/campus/verify.jsp'));
    expect(verifyCalls).toHaveLength(0);

    // The data request should carry the preloaded cookie + XSRF header.
    const dataCall = fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1];
    const headers = (dataCall[1] as RequestInit).headers as Record<string, string>;
    expect(headers.Cookie).toBe(preloaded.cookieHeader);
    expect(headers['X-XSRF-TOKEN']).toBe('fp-xsrf');
  });

  it('runs CUPS discovery lazily on the first primary-district request', async () => {
    const linkedAccount = {
      districtName: 'd2',
      clientId: 'c2',
      districtLoginUrl: 'https://d2.infinitecampus.org/campus/verify.jsp',
      appName: 'd2',
      userId: 1,
      state: 'NC',
    };
    fetchSpy.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [linkedAccount] }), { status: 200 });
      }
      if (u.includes('/userAccountSwitch/originalDistrict')) {
        return new Response(JSON.stringify({ clientID: 'o' }), { status: 200 });
      }
      if (u.includes('/districts/current')) {
        return new Response(JSON.stringify({ name: 'P' }), { status: 200 });
      }
      if (u.includes('/cups/loginToken')) {
        return new Response(JSON.stringify({ token: { token: 'jwt' } }), { status: 200 });
      }
      if (u.includes('d2.infinitecampus.org/campus/verify.jsp')) {
        return new Response('<AUTHENTICATION>success</AUTHENTICATION>', {
          status: 200, headers: { 'set-cookie': 'JSESSIONID=linked; Path=/' },
        });
      }
      return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ICClient(fpAccount, { refreshSession: async () => preloaded });
    await client.request('anoka', '/campus/api/test');
    // Linked district should have been discovered after the primary call.
    expect(client.listDistricts()).toHaveLength(2);
    expect(client.listDistricts().find((d) => d.name === 'd2')?.linked).toBe(true);
  });

  it('does NOT re-run discovery on subsequent primary-district calls', async () => {
    let linkedAccountsCalls = 0;
    fetchSpy.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/cups/linkedAccounts')) {
        linkedAccountsCalls++;
        return new Response(JSON.stringify({ accounts: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: 1 }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    });

    const client = new ICClient(fpAccount, { refreshSession: async () => preloaded });
    await client.request('anoka', '/x');
    await client.request('anoka', '/y');
    await client.request('anoka', '/z');
    expect(linkedAccountsCalls).toBe(1);
  });

  it('ensureDiscovery() runs CUPS discovery in fetchproxy mode', async () => {
    fetchSpy.mockResolvedValueOnce(noLinkedAccounts());
    const client = new ICClient(fpAccount, { refreshSession: async () => preloaded });
    await client.ensureDiscovery();
    expect(client.listDistricts()).toHaveLength(1);
    const cupsCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).includes('/cups/linkedAccounts'));
    expect(cupsCalls).toHaveLength(1);
  });

  it('ensureDiscovery() in fetchproxy mode is idempotent', async () => {
    fetchSpy.mockResolvedValueOnce(noLinkedAccounts());
    const client = new ICClient(fpAccount, { refreshSession: async () => preloaded });
    await client.ensureDiscovery();
    await client.ensureDiscovery();
    const cupsCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).includes('/cups/linkedAccounts'));
    expect(cupsCalls).toHaveLength(1);
  });

  it('renews via the lift on TTL expiry, never POSTing empty creds to verify.jsp', async () => {
    // Force TTL expiry on the lifted session, then request again. The client
    // must re-lift rather than POST verify.jsp with the synthesized empty
    // credentials — that POST would yield a misleading password error.
    fetchSpy
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: 1 }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }));

    fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ ok: 1 }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const lift = vi.fn(async () => preloaded);
    const client = new ICClient(fpAccount, { refreshSession: lift });
    await client.request('anoka', '/x');
    expect(lift).toHaveBeenCalledTimes(1);

    // Force TTL expiry
    const sixHoursMs = 6 * 60 * 60 * 1000;
    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + sixHoursMs);

    // With a lift available this now RENEWS rather than dead-ending: the
    // browser still holds a live session, so re-read it.
    await client.request('anoka', '/x');
    expect(lift).toHaveBeenCalledTimes(2);
    // Still never posts empty creds to verify.jsp.
    const verifyCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).includes('/campus/verify.jsp'));
    expect(verifyCalls).toHaveLength(0);
  });

  it('caches the permanent no-creds error when there is no lift either', async () => {
    // With neither credentials NOR a browser lift, this process genuinely
    // cannot log in. That error is permanent: CookieSessionManager caches it
    // so repeat tool calls fail fast with the same actionable message rather
    // than re-running a login that can never succeed.
    const client = new ICClient(fpAccount);
    await expect(client.request('anoka', '/x')).rejects.toThrow(/sign back into your IC portal/);
    const callsAfterFirstFailure = fetchSpy.mock.calls.length;

    // Second failing request: cached error rethrown, zero new fetches.
    await expect(client.request('anoka', '/x')).rejects.toThrow(/sign back into your IC portal/);
    expect(fetchSpy.mock.calls.length).toBe(callsAfterFirstFailure);
  });

  it('never posts empty creds to verify.jsp, even across a renewal', async () => {
    // The original guarantee, preserved through the renewal change: a 401 in
    // fetchproxy mode must never fall through to a verify.jsp POST with the
    // synthesized empty credentials. It re-lifts instead, and if the browser
    // session is genuinely dead the error surfaces.
    fetchSpy.mockImplementation(async (url) =>
      String(url).includes('/cups/linkedAccounts')
        ? noLinkedAccounts()
        : new Response('', { status: 401 }),
    );
    const client = new ICClient(fpAccount, { refreshSession: async () => preloaded });
    await expect(client.request('anoka', '/x')).rejects.toThrow();
    const verifyCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).includes('/campus/verify.jsp'));
    expect(verifyCalls).toHaveLength(0);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// fetchproxy session RENEWAL
// ────────────────────────────────────────────────────────────────────────────
//
// The browser session used to be captured once, at process start, and handed
// to the client as a value. JSESSIONID is a Java servlet session with a short
// idle timeout, so the fetchproxy path died the first time it lapsed — the
// account has empty creds, so verify.jsp was not an option, and the client
// raised a `permanent` AuthFailedError telling the user to "restart the MCP".
// Restarting was in fact the only cure, which is exactly the bug: the browser
// still had a live session the whole time; nothing ever re-read it.
describe('ICClient — fetchproxy session renewal', () => {
  const fpAccount: Account = { ...primaryAccount, username: '', password: '' };
  let fetchSpy: MockInstance<typeof fetch>;
  beforeEach(() => { fetchSpy = vi.spyOn(globalThis, 'fetch'); });
  afterEach(() => vi.restoreAllMocks());

  it('re-lifts the browser session when the primary session expires', async () => {
    const refreshSession = vi
      .fn<() => Promise<{ cookieHeader: string; xsrfToken: string }>>()
      .mockResolvedValueOnce({ cookieHeader: 'JSESSIONID=stale', xsrfToken: 'x1' })
      .mockResolvedValueOnce({ cookieHeader: 'JSESSIONID=fresh', xsrfToken: 'x2' });

    // NB: count data calls explicitly — IC's CUPS endpoint also lives under
    // /campus/api/, so filtering on that prefix silently counts discovery.
    let dataCalls = 0;
    fetchSpy.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [] }), { status: 200 });
      }
      dataCalls++;
      // First data call 401s (session lapsed), the replay succeeds.
      if (dataCalls === 1) return new Response('', { status: 401 });
      return new Response(JSON.stringify({ ok: 1 }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    });

    const client = new ICClient(fpAccount, { refreshSession });
    await client.request('anoka', '/campus/api/test');

    // The lift ran twice: once for the initial login, once to renew.
    expect(refreshSession).toHaveBeenCalledTimes(2);
    const sent = fetchSpy.mock.calls.filter(
      (c) => String(c[0]).includes('/campus/api/') && !String(c[0]).includes('/cups/'),
    );
    const retryHeaders = (sent.at(-1)![1] as RequestInit).headers as Record<string, string>;
    expect(retryHeaders.Cookie).toBe('JSESSIONID=fresh');
  });

  // Regression for the FAIL finding on #113: in fetchproxy mode the primary's
  // login short-circuited to the lift and never ran discoverLinkedDistricts,
  // while `fetchproxyDiscoveryRan` latched true after the first request. A
  // linked district that lost its session therefore re-authed "through the
  // primary" into a primary that never re-seeded it — permanently broken until
  // an MCP restart. Env mode never had this: mintSessionCookie() ends with
  // discovery, so every primary re-mint re-seeds.
  it('re-seeds a linked district when its session dies (fetchproxy mode)', async () => {
    const linkedAccount = {
      districtName: 'district2',
      clientId: 'client2',
      districtLoginUrl: 'https://d2.infinitecampus.org/campus/verify.jsp',
      appName: 'district2app',
      userId: 42,
      state: 'ACTIVE',
    };
    const refreshSession = vi.fn(async () => ({
      cookieHeader: 'JSESSIONID=primary',
      xsrfToken: 'xsrf1',
    }));
    let linkedDataCalls = 0;

    fetchSpy.mockImplementation(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (u.includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [linkedAccount] }), { status: 200 });
      }
      if (u.includes('/cups/loginToken')) {
        return new Response(JSON.stringify({ token: { token: 'jwt123' } }), { status: 200 });
      }
      if (u.includes('/userAccountSwitch/originalDistrict')) {
        return new Response(JSON.stringify({ clientID: 'orig123' }), { status: 200 });
      }
      if (u.includes('/districts/current')) {
        return new Response(JSON.stringify({ name: 'Anoka District' }), { status: 200 });
      }
      if (u.includes('d2.infinitecampus.org/campus/verify.jsp')) {
        return new Response('<AUTHENTICATION>success</AUTHENTICATION>', {
          status: 200,
          headers: { 'set-cookie': 'JSESSIONID=linked-sess; Path=/, XSRF-TOKEN=xsrf-linked; Path=/' },
        });
      }
      if (u.includes('d2.infinitecampus.org')) {
        linkedDataCalls++;
        // First linked call 401s; the replay must succeed off a re-seeded session.
        if (linkedDataCalls === 1) return new Response('', { status: 401 });
        return new Response(JSON.stringify({ data: 'refreshed' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ data: 'ok' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    });

    const client = new ICClient(fpAccount, { refreshSession });
    await client.request('anoka', '/campus/api/test');
    expect(client.listDistricts()).toHaveLength(2);

    const result = await client.request<{ data: string }>('district2', '/campus/api/test');
    expect(result).toEqual({ data: 'refreshed' });
  });

  it('surfaces a lift failure during renewal instead of a generic 401', async () => {
    // The user signed out of the browser between the initial lift and the
    // renewal. The replay login throws; `onReplayLoginError` rethrows it so
    // the caller sees the actionable "sign into your IC portal" copy rather
    // than a bare SessionExpiredError from the stale 401.
    const refreshSession = vi
      .fn<() => Promise<{ cookieHeader: string; xsrfToken: string }>>()
      .mockResolvedValueOnce({ cookieHeader: 'JSESSIONID=ok', xsrfToken: 'x' })
      .mockRejectedValueOnce(new Error('JSESSIONID cookie not found on anoka.infinitecampus.org.'));

    let dataCalls = 0;
    fetchSpy.mockImplementation(async (url) => {
      if (String(url).includes('/cups/linkedAccounts')) {
        return new Response(JSON.stringify({ accounts: [] }), { status: 200 });
      }
      dataCalls++;
      return new Response('', { status: 401 });
    });

    const client = new ICClient(fpAccount, { refreshSession });
    await expect(client.request('anoka', '/campus/api/test')).rejects.toThrow(
      /JSESSIONID cookie not found/,
    );
    expect(refreshSession).toHaveBeenCalledTimes(2);
    expect(dataCalls).toBe(1);
  });

  it('does not tell the user to restart when a lift is available', async () => {
    // A lift that keeps returning a dead session must still surface an error —
    // but not the old "restart the MCP" copy, which is no longer true.
    const refreshSession = vi
      .fn<() => Promise<{ cookieHeader: string; xsrfToken: string }>>()
      .mockResolvedValue({ cookieHeader: 'JSESSIONID=dead', xsrfToken: 'x' });
    fetchSpy.mockImplementation(async (url) =>
      String(url).includes('/cups/linkedAccounts')
        ? new Response(JSON.stringify({ accounts: [] }), { status: 200 })
        : new Response('', { status: 401 }),
    );
    const client = new ICClient(fpAccount, { refreshSession });
    const err = await client.request('anoka', '/campus/api/test').then(
      () => null,
      (e: Error) => e,
    );
    expect(err).not.toBeNull();
    expect(err!.message).not.toMatch(/restart the MCP/i);
  });

  it('still refuses cleanly when there is neither a lift nor credentials', async () => {
    fetchSpy.mockImplementation(async (url) =>
      String(url).includes('/cups/linkedAccounts')
        ? new Response(JSON.stringify({ accounts: [] }), { status: 200 })
        : new Response('', { status: 401 }),
    );
    const client = new ICClient(fpAccount);
    await expect(client.request('anoka', '/campus/api/test')).rejects.toThrow();
  });
});

describe('ICClient.ensureDiscovery with a restored session', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  afterEach(() => {
    fetchSpy?.mockRestore();
    vi.unstubAllEnvs();
  });

  it('runs discovery when the session came from the cache, not from a login', async () => {
    // THE reason this repo could not take the cache as a template. ensureDiscovery
    // used to be a no-op resting on "a cached primary session means discovery
    // already ran for it" — true while the only cache was in memory, false for a
    // session restored from disk. Without the explicit flag, linked districts
    // would silently not exist after a restart.
    const dir = await mkdtemp(join(tmpdir(), 'ic-restore-'));
    try {
      const file = join(dir, 'session.json');
      vi.stubEnv('IC_SESSION_CACHE', 'true');
      vi.stubEnv('IC_SESSION_FILE', file);

      // Seed the cache the way the client itself would, then confirm a fresh
      // client restores it WITHOUT logging in.
      const seeded = new ICClient(primaryAccount);
      const logins: string[] = [];
      fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (url: string) => {
        const u = String(url);
        if (u.includes('verify.jsp')) {
          logins.push(u);
          return new Response('', {
            status: 200,
            headers: { 'set-cookie': 'JSESSIONID=seeded; Path=/' },
          });
        }
        return noLinkedAccounts();
      }) as unknown as typeof fetch);
      await seeded.ensureDiscovery();
      expect(logins.length).toBeGreaterThan(0);

      // A second client is a second process for these purposes.
      logins.length = 0;
      const cupsCalls: string[] = [];
      fetchSpy.mockImplementation((async (url: string) => {
        const u = String(url);
        if (u.includes('verify.jsp')) {
          logins.push(u);
          return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=x' } });
        }
        if (u.includes('cups/linkedAccounts')) cupsCalls.push(u);
        return noLinkedAccounts();
      }) as unknown as typeof fetch);

      const restored = new ICClient(primaryAccount);
      await restored.ensureDiscovery();

      expect(logins).toHaveLength(0); // the session came from disk
      expect(cupsCalls.length).toBeGreaterThan(0); // and discovery STILL ran
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not repeat discovery once it has run in this process', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ic-once-'));
    try {
      vi.stubEnv('IC_SESSION_CACHE', 'false');
      const cupsCalls: string[] = [];
      fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (url: string) => {
        const u = String(url);
        if (u.includes('verify.jsp')) {
          return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=x' } });
        }
        if (u.includes('cups/linkedAccounts')) cupsCalls.push(u);
        return noLinkedAccounts();
      }) as unknown as typeof fetch);

      const client = new ICClient(primaryAccount);
      await client.ensureDiscovery();
      const after = cupsCalls.length;
      await client.ensureDiscovery();
      // Discovery swallows its own errors, so retrying a silent no-op would
      // spend three requests on every call for nothing.
      expect(cupsCalls.length).toBe(after);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('ICClient discovery latch', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  afterEach(() => {
    fetchSpy?.mockRestore();
    vi.unstubAllEnvs();
  });

  it('recovers when login\'s own discovery probe is rejected', async () => {
    // The LOGIN path, with no cache involved (IC_SESSION_CACHE=false): the
    // session login just minted is rejected by the CUPS probe. A 401 there means
    // the session is dead, not that CUPS is absent — so it is invalidated, a
    // fresh one is minted, and the probe is retried within the SAME call.
    //
    // The restored-session variant is covered separately below; that one is the
    // scenario the original bug report described, and it exercises a different
    // branch because a restored session was never probed by login().
    vi.stubEnv('IC_SESSION_CACHE', 'false');
    let cupsAttempts = 0;
    let firstProbe = true;
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (url: string) => {
      const u = String(url);
      if (u.includes('verify.jsp')) {
        return new Response('', {
          status: 200,
          headers: { 'set-cookie': `JSESSIONID=s${cupsAttempts}` },
        });
      }
      if (u.includes('cups/linkedAccounts')) {
        cupsAttempts += 1;
        if (firstProbe) {
          firstProbe = false;
          return new Response('', { status: 401 });
        }
        return noLinkedAccounts();
      }
      return noLinkedAccounts();
    }) as unknown as typeof fetch);

    const client = new ICClient(primaryAccount);
    await client.ensureDiscovery();
    expect(cupsAttempts).toBe(2); // failed, re-minted, retried — all in one call

    // The retry answered, so it latched and stops re-probing.
    await client.ensureDiscovery();
    expect(cupsAttempts).toBe(2);
  });

  it('coalesces concurrent callers onto one discovery', async () => {
    // Only reachable on a RESTORED session: after a fresh login, discovery has
    // already run inside login() and latched, so ensureDiscovery returns at the
    // first line. The race the nit describes needs a session that came from
    // disk — no login, so nothing has populated `accounts` yet.
    const dir = await mkdtemp(join(tmpdir(), 'ic-race-'));
    try {
      vi.stubEnv('IC_SESSION_CACHE', 'true');
      vi.stubEnv('IC_SESSION_FILE', join(dir, 'session.json'));

      let cupsAttempts = 0;
      fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (url: string) => {
        const u = String(url);
        if (u.includes('verify.jsp')) {
          return new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=x' } });
        }
        if (u.includes('cups/linkedAccounts')) {
          cupsAttempts += 1;
          // Slow on purpose: without a real in-flight window the later callers
          // arrive after the first finished and the coalescing path is never
          // exercised — the test would pass while proving nothing.
          await new Promise((r) => setTimeout(r, 20));
          return noLinkedAccounts();
        }
        return noLinkedAccounts();
      }) as unknown as typeof fetch);

      // Seed the cache, then a fresh client restores it.
      await new ICClient(primaryAccount).ensureDiscovery();
      const seeded = cupsAttempts;

      const restored = new ICClient(primaryAccount);
      await Promise.all([
        restored.ensureDiscovery(),
        restored.ensureDiscovery(),
        restored.ensureDiscovery(),
      ]);
      // Exactly one more probe across three concurrent callers.
      expect(cupsAttempts).toBe(seeded + 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});


describe('ICClient wiring the cache (not just the module)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  afterEach(() => {
    fetchSpy?.mockRestore();
    vi.unstubAllEnvs();
  });

  it('fetchproxy mode writes no cache — the constructor must know the mode first', async () => {
    // The ordering fix is still load-bearing, in the opposite direction. The
    // original bug (fetchproxyMode set AFTER makeManager) meant browserBacked
    // was always false — accidentally safe, since empty credentials produced a
    // null binding anyway. With the ordering fixed the flag is honest, and the
    // cache declines deliberately rather than by accident.
    const dir = await mkdtemp(join(tmpdir(), 'ic-fp-'));
    try {
      const file = join(dir, 'session.json');
      vi.stubEnv('IC_SESSION_CACHE', 'true');
      vi.stubEnv('IC_SESSION_FILE', file);

      fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async () =>
        noLinkedAccounts()) as unknown as typeof fetch);

      const bridged: Account = { ...primaryAccount, username: '', password: '' };
      const client = new ICClient(bridged, {
        refreshSession: async () => ({ cookieHeader: 'JSESSIONID=lift', xsrfToken: 'x' }),
      });
      await client.ensureDiscovery();

      // No file at all: a browser-derived session must not be restorable for
      // whichever account happens to be signed in next.
      const raw = await readFile(file, 'utf8').catch(() => '');
      expect(raw).toBe('');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('ICClient restored-session recovery, in one call', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  afterEach(() => {
    fetchSpy?.mockRestore();
    vi.unstubAllEnvs();
  });

  it('recovers a dead restored session without a second ensureDiscovery', async () => {
    // The reviewer's scenario end to end, and the path the login-based tests
    // never reach: a session restored from disk was never probed by login(), so
    // `lastDiscoverySession` is null and the FIRST probe is the one that 401s.
    // Before this fix the call returned empty-handed and ic_list_districts
    // silently under-reported until something else re-minted the session.
    const dir = await mkdtemp(join(tmpdir(), 'ic-restore-dead-'));
    try {
      vi.stubEnv('IC_SESSION_CACHE', 'true');
      vi.stubEnv('IC_SESSION_FILE', join(dir, 'session.json'));

      let cups = 0;
      let restoredIsDead = false;
      fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (url: string) => {
        const u = String(url);
        if (u.includes('verify.jsp')) {
          return new Response('', { status: 200, headers: { 'set-cookie': `JSESSIONID=live${cups}` } });
        }
        if (u.includes('cups/linkedAccounts')) {
          cups += 1;
          if (restoredIsDead) {
            restoredIsDead = false; // only the restored session is stale
            return new Response('', { status: 401 });
          }
          return noLinkedAccounts();
        }
        return noLinkedAccounts();
      }) as unknown as typeof fetch);

      // Seed a cache entry with a healthy login.
      await new ICClient(primaryAccount).ensureDiscovery();
      const seeded = cups;

      // New process: restores that session, which has since gone stale.
      restoredIsDead = true;
      const restored = new ICClient(primaryAccount);
      await restored.ensureDiscovery();

      // Two probes inside ONE call: the dead restored session, then the freshly
      // minted one. The caller did not have to ask twice.
      expect(cups).toBe(seeded + 2);

      // And it latched, so asking again costs nothing.
      await restored.ensureDiscovery();
      expect(cups).toBe(seeded + 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// BUG-1 (fleet-audit#1026): no IC request carried a timeout or the caller's
// cancel signal, and download() buffered the whole body with no size cap.
describe('ICClient — timeouts, cancellation and download cap', () => {
  afterEach(() => vi.restoreAllMocks());

  function loginThen(final: () => Response) {
    return vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockImplementationOnce(async () => final());
  }

  it('gives every fetch (login, discovery, request) an AbortSignal', async () => {
    const fetchSpy = loginThen(() => new Response('{}', { status: 200 }));
    const client = new ICClient(primaryAccount);
    await client.request('anoka', '/campus/api/x');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    for (const call of fetchSpy.mock.calls) {
      expect((call[1] as RequestInit).signal, String(call[0])).toBeInstanceOf(AbortSignal);
    }
  });

  it("aborts the in-flight request when the caller cancels the tool call", async () => {
    let seen: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockImplementationOnce(async (_u, init) => {
        seen = (init as RequestInit).signal ?? undefined;
        return new Response('{}', { status: 200 });
      });
    const ac = new AbortController();
    const client = new ICClient(primaryAccount);
    await withCallSignal(ac.signal, () => client.request('anoka', '/campus/api/x'));
    expect(seen!.aborted).toBe(false);
    ac.abort();
    expect(seen!.aborted).toBe(true);
  });

  describe('download size cap', () => {
    let dir: string;
    beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'ic-cap-')); });
    afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

    it('refuses a body whose content-length exceeds the cap, writing nothing', async () => {
      loginThen(() => new Response(new Uint8Array([1]), {
        status: 200, headers: { 'content-length': String(MAX_DOWNLOAD_BYTES + 1) },
      }));
      const dest = join(dir, 'big.pdf');
      await expect(new ICClient(primaryAccount).download('anoka', '/campus/doc', dest))
        .rejects.toBeInstanceOf(DownloadTooLargeError);
      await expect(stat(dest)).rejects.toThrow();
    });

    it('stops reading a streamed body once it passes the cap, writing nothing', async () => {
      const chunk = new Uint8Array(1024 * 1024);
      let pulled = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(c) { pulled++; c.enqueue(chunk); },
      });
      loginThen(() => new Response(stream, { status: 200 }));
      const dest = join(dir, 'stream.pdf');
      await expect(new ICClient(primaryAccount).download('anoka', '/campus/doc', dest))
        .rejects.toThrow(/exceeds/);
      await expect(stat(dest)).rejects.toThrow();
      expect(pulled).toBeLessThanOrEqual(MAX_DOWNLOAD_BYTES / chunk.byteLength + 3);
    });

    it('fetchDocument applies the same cap without touching disk', async () => {
      loginThen(() => new Response(new Uint8Array([1]), {
        status: 200, headers: { 'content-length': String(MAX_DOWNLOAD_BYTES + 1) },
      }));
      await expect(new ICClient(primaryAccount).fetchDocument('anoka', '/campus/doc'))
        .rejects.toBeInstanceOf(DownloadTooLargeError);
    });

    it('writes an empty file for a body-less 200', async () => {
      loginThen(() => new Response(null, { status: 200 }));
      const dest = join(dir, 'empty.pdf');
      const meta = await new ICClient(primaryAccount).download('anoka', '/campus/doc', dest);
      expect(meta.bytes).toBe(0);
      expect((await readFile(dest)).length).toBe(0);
    });
  });
});

describe('parseCampusVersion', () => {
  it('reads the version out of the login-page footer', () => {
    expect(parseCampusVersion('<p>&copy; 2003-2026 Infinite Campus, Inc. | Version:Campus-2635.16</p>')).toBe('2635.16');
  });
  it('tolerates a space after the colon', () => {
    expect(parseCampusVersion('Version: Campus-2701.3</p>')).toBe('2701.3');
  });
  it('is null when the page carries no version', () => {
    expect(parseCampusVersion('<html>Sign in</html>')).toBeNull();
  });
});

describe('ICClient.campusVersion', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  beforeEach(() => { fetchSpy = vi.spyOn(globalThis, 'fetch'); });
  afterEach(() => vi.restoreAllMocks());

  it("fetches the district's parent login page without a session and caches the answer", async () => {
    fetchSpy.mockResolvedValue(new Response('<p>Version:Campus-2635.16</p>', { status: 200 }));
    const client = new ICClient(primaryAccount);
    expect(await client.campusVersion('anoka')).toBe('2635.16');
    expect(await client.campusVersion('anoka')).toBe('2635.16');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit | undefined];
    expect(url).toBe('https://anoka.infinitecampus.org/campus/portal/parents/anoka.jsp');
    expect(JSON.stringify(init?.headers ?? {})).not.toMatch(/cookie/i);
  });

  // A failed read is remembered for VERSION_RETRY_MS: request() reads the
  // version on every 5xx, and re-fetching an unreadable page each time would
  // add a round trip to every call that has already failed (#256).
  it('is null on a non-ok page, and does not ask again until the retry window passes', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('Version:Campus-2635.16', { status: 200 }));
    const realNow = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(realNow);
    const client = new ICClient(primaryAccount);
    expect(await client.campusVersion('anoka')).toBeNull();
    now.mockReturnValue(realNow + VERSION_RETRY_MS - 1);
    expect(await client.campusVersion('anoka')).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    now.mockReturnValue(realNow + VERSION_RETRY_MS);
    expect(await client.campusVersion('anoka')).toBe('2635.16');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('reads the page on a short timeout, not the 30s request timeout', async () => {
    fetchSpy.mockResolvedValue(new Response('Version:Campus-2635.16', { status: 200 }));
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const client = new ICClient(primaryAccount);
    await client.campusVersion('anoka');
    expect(timeout).toHaveBeenCalledWith(VERSION_TIMEOUT_MS);
    expect(VERSION_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
  });

  it('a 5xx after a failed version read does not read the page again', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=b' } }))
      .mockResolvedValueOnce(noLinkedAccounts())
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockResolvedValueOnce(new Response('', { status: 503 })) // version page
      .mockResolvedValueOnce(new Response('', { status: 500 }));
    const client = new ICClient(primaryAccount);
    await expect(client.request('anoka', '/x')).rejects.toBeInstanceOf(PortalUnreachableError);
    await expect(client.request('anoka', '/x')).rejects.toBeInstanceOf(PortalUnreachableError);
    expect(fetchSpy).toHaveBeenCalledTimes(5);
  });

  it('is null when the fetch throws', async () => {
    fetchSpy.mockRejectedValueOnce(new Error('ECONNRESET'));
    const client = new ICClient(primaryAccount);
    expect(await client.campusVersion('anoka')).toBeNull();
  });

  it('is null for a district this client does not know, without a request', async () => {
    const client = new ICClient(primaryAccount);
    expect(await client.campusVersion('nowhere')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('concurrent callers share one fetch', async () => {
    fetchSpy.mockResolvedValue(new Response('Version:Campus-2635.16', { status: 200 }));
    const client = new ICClient(primaryAccount);
    const [a, b] = await Promise.all([client.campusVersion('anoka'), client.campusVersion('anoka')]);
    expect([a, b]).toEqual(['2635.16', '2635.16']);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
