import type { McpServer } from '@modelcontextprotocol/server';
import { registerCredentialHealthcheckTool } from '@chrischall/mcp-utils/healthcheck';
import type { ICClient } from '../client.js';
import type { ResolvedAuth } from '../auth.js';
import type { Account } from '../config.js';
import type { MintHint } from '../mint.js';

/**
 * Register `ic_healthcheck` — reports which auth path resolved, the primary
 * district and any districts linked through it, then makes one authenticated
 * call against the primary.
 *
 * REGISTERED UNCONDITIONALLY. When `IC_BASE_URL`/`IC_DISTRICT` are missing,
 * `index.ts` registers zero tools and reports the reason on stderr only —
 * invisible to a hosted connector, so a misconfigured server looks like a
 * broken one.
 *
 * The PRIMARY is the district the credentials sign into (`IC_NAME ??
 * IC_DISTRICT`); `linked` marks only districts reached through its session via
 * CUPS, so the primary is never `linked`. #152 read that `linked: false` as
 * "the account is not linked to its configured district" and both reported it
 * as a fault (`configured_district_is_linked`) and probed a linked district
 * instead. Neither held: a wrong IC_DISTRICT fails the sign-in itself, which a
 * probe of the primary reports as exactly that.
 */
export function registerHealthcheckTools(
  server: McpServer,
  state: { account: Account | null; source: ResolvedAuth['source'] | undefined; configError: Error | null; client: ICClient | null },
): void {
  registerCredentialHealthcheckTool({
    server: withMintHint(server, { domain: 'school', intent: 'lookup' }),
    prefix: 'ic',
    hostLabel: 'your Infinite Campus portal',
    resolveCredential: async () => {
      if (!state.account || !state.client) {
        throw state.configError ?? new Error('Infinite Campus is not configured.');
      }
      const detail: Record<string, unknown> = {
        base_url: state.account.baseUrl,
        configured_district: state.account.district,
        // The name every other tool takes as `district` for the primary — it
        // differs from the appName above whenever IC_NAME is set.
        primary_district: state.account.name,
        auth_source: state.source ?? 'unknown',
        // Read off the login page, so it needs no session and is reported
        // even when discovery cannot run. Diagnostic only (#253).
        campus_version: await state.client.campusVersion(state.account.name),
      };
      try {
        // Discovery is what knows about LINKED districts, and it needs a live
        // session — so a failure here is not a credential answer. Report what
        // is known and let the probe below decide.
        await state.client.ensureDiscovery();
        const districts = state.client.listDistricts();
        detail.districts = await Promise.all(districts.map(async (d) => ({
          name: d.name,
          primary: d.primary,
          linked: d.linked,
          campus_version: await state.client!.campusVersion(d.name),
        })));
        const linked = districts.filter((d) => d.linked).map((d) => d.name);
        if (linked.length > 0) detail.linked_districts = linked;
      } catch {
        detail.districts = 'unavailable (discovery needs a live session)';
      }
      return { source: state.source ?? 'env', detail };
    },
    // Probe the PRIMARY: it is what the credentials authenticate. A linked
    // district adds a CUPS hop, so its failure need not be a credential one.
    // Keyed by account NAME — ICClient knows no district by its appName.
    probeFn: () => state.client!.request(state.account!.name, '/campus/api/portal/students'),
    hints: {
      credential_rejected:
        'Infinite Campus rejected the credentials. Check IC_USERNAME/IC_PASSWORD, or sign into your IC portal in the browser so the ContextMint Bridge extension fallback can lift a session.',
    },
  });
}

/**
 * mcp-utils' healthcheck registrar takes no `_meta`, so its one `registerTool`
 * call gets the context-group hint here, at the seam, merged over any `_meta`
 * the registrar sets itself.
 */
function withMintHint(server: McpServer, mint: MintHint): McpServer {
  const hinted = Object.create(server) as McpServer;
  const register = server.registerTool.bind(server) as (name: string, config: Record<string, unknown>, cb: unknown) => unknown;
  (hinted as unknown as { registerTool: typeof register }).registerTool = (name, config, cb) =>
    register(name, { ...config, _meta: { ...(config._meta as Record<string, unknown> | undefined), mint } }, cb);
  return hinted;
}
