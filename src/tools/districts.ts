import { McpServer } from '@modelcontextprotocol/server';
import { viewArg, viewResponse } from '../view.js';
import { z } from 'zod';
import type { ICClient } from '../client.js';
import type { MintHint } from '../mint.js';

export function registerDistrictTools(server: McpServer, client: ICClient): void {
  server.registerTool('ic_list_districts', {
    description:
      'List the Infinite Campus districts this server can query: the configured district plus any discovered through it. ' +
      'Each entry has name (pass it as `district` to other tools), baseUrl, primary and linked (no credentials). ' +
      'primary: true is the district the configured account signs into. ' +
      'linked: true is a district reached through the primary via CUPS single sign-on, so the primary always shows linked: false. ' +
      'Neither flag says whether a session is healthy: every listed district can be queried.',
    inputSchema: z.object({
      view: viewArg(),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
    _meta: { mint: { domain: 'school', intent: 'lookup' } satisfies MintHint },
  }, async ({ view }) => {
    await client.ensureDiscovery();
    const data = client.listDistricts();
    return viewResponse(view, data);
  });
}
