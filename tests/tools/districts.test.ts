import { describe, it, expect, vi, afterEach } from 'vitest';
import { McpServer } from '@modelcontextprotocol/server';
import { ICClient } from '../../src/client.js';
import { registerDistrictTools } from '../../src/tools/districts.js';

type ToolHandler = (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>;

const account = { name: 'anoka', baseUrl: 'https://anoka.infinitecampus.org', district: 'anoka', username: 'u', password: 'p' };

let handlers: Map<string, ToolHandler>;
let configs: Map<string, { description?: string }>;

function setup() {
  const client = new ICClient(account);
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  handlers = new Map();
  configs = new Map();
  vi.spyOn(server, 'registerTool').mockImplementation((name: string, config: unknown, cb: unknown) => {
    handlers.set(name, cb as ToolHandler);
    configs.set(name, config as { description?: string });
    return undefined as never;
  });
  vi.spyOn(client, 'ensureDiscovery').mockResolvedValue(undefined);
  registerDistrictTools(server, client);
  return client;
}

afterEach(() => vi.restoreAllMocks());

describe('ic_list_districts', () => {
  it('calls ensureDiscovery then returns configured district (no creds)', async () => {
    const client = setup();
    const result = await handlers.get('ic_list_districts')!({});
    expect(client.ensureDiscovery).toHaveBeenCalledOnce();
    const data = JSON.parse(result.content[0].text);
    expect(data).toEqual([
      { name: 'anoka', baseUrl: 'https://anoka.infinitecampus.org', primary: true, linked: false },
    ]);
  });

  // `linked: false` on the primary was read as "this district lost its link"
  // and sent someone debugging a healthy session. The description has to say
  // what both flags mean, and that neither is a session-health signal.
  it('describes primary and linked, and says neither is session health', () => {
    setup();
    const description = configs.get('ic_list_districts')!.description!;
    expect(description).toMatch(/primary/);
    expect(description).toMatch(/linked/);
    expect(description).toMatch(/CUPS|SSO/);
    expect(description).toMatch(/(neither|not) .*(health|session)/i);
  });
});
