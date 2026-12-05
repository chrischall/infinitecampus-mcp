// Suite-wide guard: no test may touch the developer's real session cache.
//
// `createSessionCache` resolves its path from MCP_DATA_DIR/HOME, so any test
// with IC_USERNAME + IC_PASSWORD set would read and write
// ~/.infinitecampus-mcp/session.json — non-hermetic, order-dependent, and able
// to leave a real file behind.
//
// Three guards (mcp-utils isolateStateDir / installHomeLeakGuard), and the
// third is the one that actually holds:
//   1. The cache is OFF by default, so the ordinary suite never constructs one.
//   2. Its path is pinned into a temp dir, so a test that turns the cache ON to
//      exercise it still cannot reach $HOME.
//   3. A tripwire that FAILS the suite if the real ~/.infinitecampus-mcp was
//      created or written — a client reading an INJECTED env bypasses 1 and 2
//      and falls back to os.homedir(). It removes only a dir the suite created,
//      never a pre-existing one.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installHomeLeakGuard, isolateStateDir } from '@chrischall/mcp-utils/test';

const { realHome } = isolateStateDir({
  prefix: 'ic-test-cache-',
  env: {
    IC_SESSION_CACHE: 'false',
    IC_SESSION_FILE: (dir) => join(dir, 'session.json'),
    // ic_download_document writes only inside IC_DOWNLOAD_DIR (default
    // ~/Downloads). Pin it to the temp root the download tests mkdtemp under,
    // so no test can default into the developer's real Downloads folder.
    IC_DOWNLOAD_DIR: tmpdir(),
  },
});

installHomeLeakGuard({ home: realHome, stateDirs: ['.infinitecampus-mcp'], removeCreated: true });
