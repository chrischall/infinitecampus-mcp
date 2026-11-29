import { describe, it, expect, vi } from 'vitest';
import { createTestHarness, parseToolResult } from '@chrischall/mcp-utils/test';
import { registerHealthcheckTools } from '../src/tools/healthcheck.js';
import type { ICClient } from '../src/client.js';

interface Result {
  ok: boolean;
  credential: { source: string | null; resolved: boolean; detail?: Record<string, unknown> };
  error?: { kind: string; message: string };
  hint?: string;
}

const ACCOUNT = { baseUrl: 'https://600.ncsis.gov', district: 'psu600cms', name: 'psu600cms' };

async function call(state: Parameters<typeof registerHealthcheckTools>[1]) {
  const h = await createTestHarness((server) => registerHealthcheckTools(server, state));
  const names = (await h.listTools()).map((t) => t.name);
  const res = await h.client.callTool({ name: 'ic_healthcheck', arguments: {} });
  await h.close?.();
  return { result: parseToolResult<Result>(res as never), names };
}

describe('ic_healthcheck', () => {
  it('exists and explains itself when IC is unconfigured', async () => {
    const { result, names } = await call({
      account: null,
      source: undefined,
      configError: new Error('Missing required env var(s): IC_BASE_URL, IC_DISTRICT.'),
      client: null,
    });
    expect(names).toContain('ic_healthcheck');
    expect(result.error?.kind).toBe('no_credential');
    expect(result.error?.message).toMatch(/IC_BASE_URL/);
  });

  // #152 read `linked: false` on the primary as "the account is not linked to
  // its configured district". The primary is the district the credentials sign
  // INTO; `linked` only marks districts reached through it, so it is false on
  // every healthy primary. The detail names the primary instead of flagging it.
  it('names the primary district, and does not report it as unlinked', async () => {
    const client = {
      ensureDiscovery: vi.fn(async () => {}),
      campusVersion: vi.fn(async () => '2635.16'),
      listDistricts: () => [
        { name: 'psu600cms', baseUrl: 'https://600.ncsis.gov', primary: true, linked: false },
        { name: 'Metrolina Regional Scholars Academy', baseUrl: 'https://60f.ncsis.gov', primary: false, linked: true },
      ],
      request: vi.fn(async () => [{ personID: 1 }]),
    } as unknown as ICClient;

    const { result } = await call({ account: ACCOUNT as never, source: 'env', configError: null, client });
    expect(result.ok).toBe(true);
    expect(result.credential.detail).toMatchObject({
      configured_district: 'psu600cms',
      primary_district: 'psu600cms',
      linked_districts: ['Metrolina Regional Scholars Academy'],
    });
    expect(result.credential.detail).not.toHaveProperty('configured_district_is_linked');
  });

  // The credentials authenticate the primary; a linked district is reached only
  // through the primary's session plus a CUPS hop. Probing a linked district
  // tests CUPS as well as the credentials, so a CUPS hiccup would read as a
  // credential failure. Probe the primary.
  it('probes the PRIMARY district even when linked districts exist', async () => {
    const request = vi.fn(async () => [{ personID: 1 }]);
    const client = {
      ensureDiscovery: vi.fn(async () => {}),
      campusVersion: vi.fn(async () => '2635.16'),
      listDistricts: () => [
        { name: 'psu600cms', baseUrl: 'https://600.ncsis.gov', primary: true, linked: false },
        { name: 'Metrolina Regional Scholars Academy', baseUrl: 'https://60f.ncsis.gov', primary: false, linked: true },
      ],
      request,
    } as unknown as ICClient;

    await call({ account: ACCOUNT as never, source: 'env', configError: null, client });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('psu600cms', '/campus/api/portal/students');
  });

  // ICClient keys districts by account NAME (IC_NAME ?? IC_DISTRICT), not by
  // the appName. With IC_NAME set, probing the appName threw UnknownDistrict —
  // a healthcheck failure unrelated to the credentials.
  it('probes by account name, not appName, when IC_NAME is set', async () => {
    const request = vi.fn(async () => []);
    const client = {
      ensureDiscovery: vi.fn(async () => {}),
      campusVersion: vi.fn(async () => '2635.16'),
      listDistricts: () => [{ name: 'CMS', baseUrl: 'https://600.ncsis.gov', primary: true, linked: false }],
      request,
    } as unknown as ICClient;
    const account = { ...ACCOUNT, name: 'CMS' };
    const { result } = await call({ account: account as never, source: 'env', configError: null, client });
    expect(request).toHaveBeenCalledWith('CMS', '/campus/api/portal/students');
    expect(result.credential.detail).toMatchObject({ configured_district: 'psu600cms', primary_district: 'CMS' });
  });

  // The `??` fallbacks: index.ts always sets configError when config fails and
  // always sets source when it succeeds, so these are defensive — but a
  // healthcheck that threw `undefined`, or named its source as `undefined`,
  // would fail at the one job it exists to do.
  it('answers when unconfigured with no stored error', async () => {
    const { result } = await call({ account: null, source: undefined, configError: null, client: null });
    expect(result.error?.kind).toBe('no_credential');
    expect(result.error?.message).toMatch(/not configured/i);
  });

  it('falls back to a named source when none was recorded', async () => {
    const client = {
      ensureDiscovery: vi.fn(async () => {}),
      campusVersion: vi.fn(async () => '2635.16'),
      listDistricts: () => [{ name: 'psu600cms', baseUrl: 'https://600.ncsis.gov', linked: true }],
      request: vi.fn(async () => []),
    } as unknown as ICClient;
    const { result } = await call({ account: ACCOUNT as never, source: undefined, configError: null, client });
    expect(result.credential.source).toBe('env');
    expect(result.credential.detail).toMatchObject({ auth_source: 'unknown' });
  });

  // No linked district at all: `linked_districts` must be omitted rather than
  // reported as an empty list.
  it('omits linked_districts when nothing is linked, and probes the primary district', async () => {
    const request = vi.fn(async () => []);
    const client = {
      ensureDiscovery: vi.fn(async () => {}),
      campusVersion: vi.fn(async () => '2635.16'),
      listDistricts: () => [{ name: 'psu600cms', baseUrl: 'https://600.ncsis.gov', linked: false }],
      request,
    } as unknown as ICClient;
    const { result } = await call({ account: ACCOUNT as never, source: 'env', configError: null, client });
    expect(result.credential.detail).not.toHaveProperty('linked_districts');
    expect(request).toHaveBeenCalledWith('psu600cms', '/campus/api/portal/students');
  });

  it('still answers when discovery cannot run', async () => {
    const client = {
      ensureDiscovery: vi.fn(async () => {
        throw new Error('no live session');
      }),
      campusVersion: vi.fn(async () => '2635.16'),
      listDistricts: () => [],
      request: vi.fn(async () => []),
    } as unknown as ICClient;
    const { result } = await call({ account: ACCOUNT as never, source: 'fetchproxy', configError: null, client });
    expect(result.credential.detail).toMatchObject({ districts: 'unavailable (discovery needs a live session)' });
  });

  // The fallback was renamed to ContextMint Bridge everywhere else (auth.ts,
  // config.ts); a rejected-credential hint that still says "fetchproxy" names
  // something the user never installed.
  it('names ContextMint Bridge in the credential_rejected hint', async () => {
    const client = {
      ensureDiscovery: vi.fn(async () => {}),
      campusVersion: vi.fn(async () => '2635.16'),
      listDistricts: () => [{ name: 'psu600cms', baseUrl: 'https://600.ncsis.gov', linked: true }],
      request: vi.fn(async () => {
        throw Object.assign(new Error('HTTP 401'), { status: 401 });
      }),
    } as unknown as ICClient;
    const { result } = await call({ account: ACCOUNT as never, source: 'fetchproxy', configError: null, client });
    expect(result.error?.kind).toBe('credential_rejected');
    expect(result.hint).toMatch(/ContextMint Bridge/);
    expect(result.hint).not.toMatch(/fetchproxy/i);
  });

  // Diagnostic only: the version a district runs is what a bug report about a
  // changed endpoint needs first (#253).
  it('reports each district Campus version, and the configured one', async () => {
    const versions: Record<string, string | null> = { psu600cms: '2635.16', 'Metrolina Regional Scholars Academy': null };
    const client = {
      ensureDiscovery: vi.fn(async () => {}),
      campusVersion: vi.fn(async (d: string) => versions[d]),
      listDistricts: () => [
        { name: 'psu600cms', baseUrl: 'https://600.ncsis.gov', primary: true, linked: false },
        { name: 'Metrolina Regional Scholars Academy', baseUrl: 'https://60f.ncsis.gov', primary: false, linked: true },
      ],
      request: vi.fn(async () => []),
    } as unknown as ICClient;
    const { result } = await call({ account: ACCOUNT as never, source: 'env', configError: null, client });
    expect(result.credential.detail).toMatchObject({
      campus_version: '2635.16',
      districts: [
        { name: 'psu600cms', primary: true, linked: false, campus_version: '2635.16' },
        { name: 'Metrolina Regional Scholars Academy', primary: false, linked: true, campus_version: null },
      ],
    });
  });

  it('reports the configured district version even when discovery cannot run', async () => {
    const client = {
      ensureDiscovery: vi.fn(async () => { throw new Error('no live session'); }),
      campusVersion: vi.fn(async () => '2635.16'),
      listDistricts: () => [],
      request: vi.fn(async () => []),
    } as unknown as ICClient;
    const { result } = await call({ account: ACCOUNT as never, source: 'fetchproxy', configError: null, client });
    expect(result.credential.detail).toMatchObject({ campus_version: '2635.16' });
  });
});
