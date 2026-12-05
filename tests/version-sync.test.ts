// Invariant: every `// x-release-please-version` annotation in src/ holds the
// version in package.json (mcp-utils versionSyncTest: a release-please
// extra-files entry without the marker silently stops bumping a constant).
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { versionSyncTest } from '@chrischall/mcp-utils/test';

const ROOT = join(import.meta.dirname, '..');

describe('version sync', () => {
  it('every `x-release-please-version` annotation matches package.json', () => {
    expect(versionSyncTest({ srcDir: join(ROOT, 'src'), pkgPath: join(ROOT, 'package.json') })).toEqual([]);
  });
});
