import { mintMeta } from '@chrischall/mcp-utils/mint';

/**
 * The `_meta.mint` context-group hint every tool in this server carries:
 * `schoolMeta(intent, extra?)` → `{ mint: { domain: 'school', intent, … } }`.
 * The vocabulary and its limits live in `@chrischall/mcp-utils/mint`;
 * `tests/mint-hints.test.ts` holds this server's intent table.
 */
export const schoolMeta = mintMeta('school');
