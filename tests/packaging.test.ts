// Publish-time invariants that only fail once a tag exists (mcp-utils
// checkPackaging / checkManifestRoster / checkReleaseFiles): plugin.json's
// `mcpServers` (never the ignored `mcp` key), `.mcp.json` launching the npm
// package rather than dist/, server.json's 100-char description and schema
// date, the mcpb manifest schema, the manifest's tool roster, and every
// version-bearing file registered with release-please.
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { checkManifestRoster, checkPackaging, checkReleaseFiles } from '@chrischall/mcp-utils/test';
import { advertisedTools } from './_tools.js';

const ROOT = join(import.meta.dirname, '..');

describe('packaging', () => {
  it('package.json, plugin.json, .mcp.json, server.json and manifest.json are publishable', () => {
    expect(checkPackaging({ root: ROOT })).toEqual([]);
  });

  it('manifest.json names exactly the served tools', async () => {
    expect(checkManifestRoster({ root: ROOT, registered: await advertisedTools() })).toEqual([]);
  });

  it('every version-bearing file is registered with release-please', () => {
    expect(checkReleaseFiles({ root: ROOT, versionFiles: ['src/index.ts'] })).toEqual([]);
  });
});
