import { defineFleetConfig } from '@chrischall/mcp-utils/test/vitest';

// tests/_setup.ts isolates the state dir and fails the suite if anything
// reached the real ~/.infinitecampus-mcp.
export default defineFleetConfig({
  setupFiles: ['./tests/_setup.ts'],
  coverage100: true,
});
