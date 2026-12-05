import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { defineServerBootSuite, listBundleTools } from '@chrischall/mcp-utils/test';

// The tool surface must not follow the environment.
//
// This server is hosted with `perUserChild` + `authFields`, so mcp-host spawns
// a PRINCIPAL-LESS child — for prewarm, auto-update, restart and every
// admin-portal tool listing — with none of the per-user config set. That
// child's list is what the portal publishes as the connector's surface, and it
// advertised ONE tool for a connector that has twenty.
//
// Only a spawn of the real bundle can catch this: index.ts is a top-level-await
// script whose branch is taken before anything is importable.

const ROOT = join(import.meta.dirname, '..');
const CREDENTIALS = ['IC_BASE_URL', 'IC_DISTRICT', 'IC_USERNAME', 'IC_PASSWORD'] as const;

// Both the npm bin and the standalone bundle (no node_modules) boot with no
// credentials and still serve the healthcheck.
defineServerBootSuite({
  root: ROOT,
  minTools: 15,
  mustInclude: ['ic_healthcheck'],
  blankEnv: CREDENTIALS,
});

/** Enough to satisfy config.ts; no network is touched by a tools/list. */
const CONFIGURED = {
  IC_BASE_URL: 'https://example.infinitecampus.org',
  IC_DISTRICT: 'demo',
  IC_USERNAME: 'u',
  IC_PASSWORD: 'p',
};

const names = async (opts: { env?: Record<string, string>; blankEnv?: readonly string[] }): Promise<string[]> =>
  (await listBundleTools({ root: ROOT, timeoutMs: 30_000, ...opts })).map((t) => t.name).sort();

describe('tool surface', () => {
  it('is identical configured and unconfigured', async () => {
    const [configured, unconfigured] = await Promise.all([
      names({ env: CONFIGURED }),
      names({ blankEnv: CREDENTIALS }),
    ]);
    expect(configured.length).toBeGreaterThan(10);
    expect(unconfigured).toEqual(configured);
  }, 90_000);
});
