import { describe, it, expect, vi, afterEach, type MockInstance } from 'vitest';
import { RateLimitedError, withCallSignal } from '@chrischall/mcp-utils';
import {
  ICClient, SessionExpiredError, DEFAULT_MIN_INTERVAL_MS, MAX_RATE_LIMIT_RETRIES, MAX_RATE_LIMIT_WAIT_MS,
} from '../src/client.js';
import type { Account } from '../src/config.js';

const account: Account = {
  name: 'anoka', baseUrl: 'https://anoka.infinitecampus.org', district: 'anoka', username: 'u', password: 'p',
};

const login = () => new Response('', { status: 200, headers: { 'set-cookie': 'JSESSIONID=abc; Path=/' } });
const noLinked = () => new Response(JSON.stringify({ accounts: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** Fetch spy that answers login + discovery, then hands API calls to `api`. */
function stub(api: (url: string) => Response | Promise<Response>): MockInstance<typeof fetch> {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes('/campus/verify.jsp')) return login();
    if (url.includes('linkedAccounts')) return noLinked();
    return api(url);
  });
}

const apiCalls = (spy: MockInstance<typeof fetch>) =>
  spy.mock.calls.map(([u]) => String(u)).filter((u) => u.includes('/campus/api/portal/students'));

function client() {
  const sleeps: number[] = [];
  const c = new ICClient(account, { minIntervalMs: 0, sleep: async (ms: number) => { sleeps.push(ms); } });
  return { c, sleeps };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('ICClient.request — rate limits', () => {
  it('honours Retry-After on a 429 and retries', async () => {
    let n = 0;
    const spy = stub(() => (n++ === 0 ? new Response('', { status: 429, headers: { 'retry-after': '3' } }) : json([{ personID: 1 }])));
    const { c, sleeps } = client();
    await expect(c.request('anoka', '/campus/api/portal/students')).resolves.toEqual([{ personID: 1 }]);
    expect(apiCalls(spy)).toHaveLength(2);
    expect(sleeps).toEqual([3000]);
  });

  it('backs off on a 429 with no Retry-After', async () => {
    let n = 0;
    stub(() => (n++ === 0 ? new Response('', { status: 429 }) : json([])));
    const { c, sleeps } = client();
    await c.request('anoka', '/campus/api/portal/students');
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThan(0);
    expect(sleeps[0]).toBeLessThanOrEqual(MAX_RATE_LIMIT_WAIT_MS);
  });

  it('caps a long Retry-After', async () => {
    let n = 0;
    stub(() => (n++ === 0 ? new Response('', { status: 429, headers: { 'retry-after': '900' } }) : json([])));
    const { c, sleeps } = client();
    await c.request('anoka', '/campus/api/portal/students');
    expect(sleeps[0]).toBeLessThanOrEqual(MAX_RATE_LIMIT_WAIT_MS);
  });

  it('gives up after a bounded number of retries with a rate-limit error', async () => {
    const spy = stub(() => new Response('', { status: 429, headers: { 'retry-after': '1' } }));
    const { c, sleeps } = client();
    const err = (await c.request('anoka', '/campus/api/portal/students').catch((e: unknown) => e)) as RateLimitedError;
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.retryAfterMs).toBe(1000);
    expect(MAX_RATE_LIMIT_RETRIES).toBeLessThanOrEqual(2);
    expect(apiCalls(spy)).toHaveLength(MAX_RATE_LIMIT_RETRIES + 1);
    expect(sleeps).toHaveLength(MAX_RATE_LIMIT_RETRIES);
  });

  it('reports no wait when the final 429 names none', async () => {
    stub(() => new Response('', { status: 429 }));
    const { c } = client();
    const err = (await c.request('anoka', '/campus/api/portal/students').catch((e: unknown) => e)) as RateLimitedError;
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.retryAfterMs).toBeUndefined();
  });

  it('never retries a 403', async () => {
    const spy = stub(() => new Response('forbidden', { status: 403, statusText: 'Forbidden' }));
    const { c, sleeps } = client();
    await expect(c.request('anoka', '/campus/api/portal/students')).rejects.toThrow(/IC 403/);
    expect(apiCalls(spy)).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('never backs off on a 401 (the session path owns it)', async () => {
    const spy = stub(() => new Response('', { status: 401 }));
    const { c, sleeps } = client();
    await expect(c.request('anoka', '/campus/api/portal/students')).rejects.toBeInstanceOf(SessionExpiredError);
    expect(sleeps).toEqual([]);
    // the one re-login replay, never a rate-limit retry
    expect(apiCalls(spy)).toHaveLength(2);
  });

  it('waits for real when no sleep is injected (Retry-After: 0)', async () => {
    let n = 0;
    stub(() => (n++ === 0 ? new Response(null, { status: 429, headers: { 'retry-after': '0' } }) : json([])));
    const c = new ICClient(account, { minIntervalMs: 0 });
    await expect(c.request('anoka', '/campus/api/portal/students')).resolves.toEqual([]);
  });

  it('stops waiting when the tool call is cancelled mid-wait', async () => {
    const call = new AbortController();
    const spy = stub(() => {
      setTimeout(() => call.abort(new Error('cancelled')), 10);
      return new Response('', { status: 429, headers: { 'retry-after': '5' } });
    });
    const c = new ICClient(account, { minIntervalMs: 0 });
    await expect(withCallSignal(call.signal, () => c.request('anoka', '/campus/api/portal/students'))).rejects.toThrow('cancelled');
    expect(apiCalls(spy)).toHaveLength(1);
  });

  it('does not wait when the tool call was already cancelled', async () => {
    const call = new AbortController();
    const spy = stub(() => {
      call.abort(new Error('cancelled'));
      return new Response('', { status: 429 });
    });
    const c = new ICClient(account, { minIntervalMs: 0 });
    await expect(withCallSignal(call.signal, () => c.request('anoka', '/campus/api/portal/students'))).rejects.toThrow('cancelled');
    expect(apiCalls(spy)).toHaveLength(1);
  });
});

describe('ICClient.request — pacing', () => {
  it('uses a light default spacing', () => {
    expect(DEFAULT_MIN_INTERVAL_MS).toBeGreaterThanOrEqual(200);
    expect(DEFAULT_MIN_INTERVAL_MS).toBeLessThanOrEqual(300);
  });

  it('spaces concurrent API requests by the interval', async () => {
    const starts: number[] = [];
    stub(() => { starts.push(Date.now()); return json([]); });
    const c = new ICClient(account, { minIntervalMs: 40 });
    await Promise.all([1, 2, 3].map(() => c.request('anoka', '/campus/api/portal/students')));
    expect(starts).toHaveLength(3);
    for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(35);
  });
});
