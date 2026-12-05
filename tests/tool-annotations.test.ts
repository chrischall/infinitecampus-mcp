// The fleet annotation meta-test (mcp-utils annotationProblems), read off the
// ADVERTISED tool list, plus this server's own decisions.
//
// `destructiveHint` defaults to TRUE in the spec whenever readOnlyHint is not
// true, and `openWorldHint` defaults to true too — so a forgotten hint and a
// considered one publish identically. Pinning that every tool CHOOSES is the
// only way the choice stays a decision rather than a default.
import { describe, it, expect } from 'vitest';
import { annotationProblems } from '@chrischall/mcp-utils/test';
import { advertisedTools } from './_tools.js';

describe('tool annotations', () => {
  it('covers the full surface (a meta-test that stops covering tools is worse than none)', async () => {
    expect(await advertisedTools()).toHaveLength(20);
  });

  it('meets the fleet annotation rules on every tool', async () => {
    expect(annotationProblems(await advertisedTools())).toEqual([]);
  });

  it('declares openWorldHint true on every tool: each one reaches the Infinite Campus portal', async () => {
    // ic_download_document writes to local disk, but only after fetching the
    // PDF from the portal; ic_list_districts reads the CUPS-discovered district
    // list, which needs a live portal session. None is local-only.
    const notOpen = (await advertisedTools()).filter((t) => t.annotations?.openWorldHint !== true).map((t) => t.name);
    expect(notOpen).toEqual([]);
  });

  it('keeps ic_download_document as the only destructive write, and ic_get_message not read-only', async () => {
    // Inverse test: with overwrite:true ic_download_document replaces an
    // existing file on disk, and nothing in this tool set restores it.
    // ic_get_message may mark the message read on the portal (unconfirmed),
    // so a client must not run it unprompted as a pure read — but marking
    // read loses nothing, so it is not destructive.
    const writes = (await advertisedTools())
      .filter((t) => t.annotations?.readOnlyHint !== true)
      .map((t) => [t.name, t.annotations?.destructiveHint])
      .sort(([x], [y]) => String(x).localeCompare(String(y)));
    expect(writes).toEqual([['ic_download_document', true], ['ic_get_message', false]]);
  });
});
