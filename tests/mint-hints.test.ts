// Context-group hints (`_meta.mint`), read off the ADVERTISED tool list — the
// same wire mcp-host's gateway projects them from. The shared contract (keys,
// vocabulary, alias limits, dangling argument names, one canonical per read
// intent) is mcp-utils' expectMintHintContract; this file holds the decisions.
import { describe, it, expect } from 'vitest';
import { expectMintHintContract, mintHintReport, type ListedTool } from '@chrischall/mcp-utils/test';
import { advertisedTools } from './_tools.js';

const mintOf = (t: ListedTool | undefined): Record<string, unknown> | undefined =>
  (t?._meta as { mint?: Record<string, unknown> } | undefined)?.mint;

const byName = async (): Promise<Record<string, ListedTool>> =>
  Object.fromEntries((await advertisedTools()).map((t) => [t.name, t]));

describe('_meta.mint context-group hints', () => {
  it('covers the full surface', async () => {
    expect(await advertisedTools()).toHaveLength(20);
  });

  it('meets the shared contract, every tool in the school domain (the healthcheck included)', async () => {
    const tools = await advertisedTools();
    expectMintHintContract(tools, { prefix: 'ic', domain: 'school' });
    expect(tools.filter((t) => mintOf(t)?.domain !== 'school').map((t) => t.name)).toEqual([]);
  });

  it('marks ic_list_assignments as THE canonical whats-due tool, with its subject, range and aliases', async () => {
    const tools = await advertisedTools();
    expect(mintOf((await byName()).ic_list_assignments)).toEqual({
      domain: 'school',
      intent: 'whats-due',
      canonical: true,
      subject: 'student',
      when: { start: 'since', end: 'until' },
      aliases: ['homework', 'assignments', 'due', 'missing', 'kids', 'school'],
    });
    expect(mintHintReport(tools, { prefix: 'ic' }).canonical).toEqual(['ic_list_assignments']);
  });

  it('assigns intents by what each tool answers', async () => {
    const intents = Object.fromEntries((await advertisedTools()).map((t) => [t.name, mintOf(t)?.intent]));
    expect(intents).toEqual({
      ic_healthcheck: 'lookup',
      ic_list_districts: 'lookup',
      ic_list_students: 'lookup',
      ic_get_schedule: 'lookup',
      ic_list_assignments: 'whats-due',
      ic_list_grades: 'lookup',
      ic_list_attendance: 'whats-on',
      ic_list_behavior: 'lookup',
      ic_list_food_service: 'lookup',
      ic_list_messages: 'whats-new',
      ic_get_message: 'lookup',
      ic_list_documents: 'lookup',
      ic_download_document: 'other',
      ic_list_school_days: 'whats-on',
      ic_list_attendance_events: 'whats-on',
      ic_list_recent_grades: 'lookup',
      ic_list_teachers: 'lookup',
      ic_list_assessments: 'lookup',
      ic_list_fees: 'lookup',
      ic_get_features: 'lookup',
    });
  });

  it('gives every whats-on tool its date range', async () => {
    const tools = await byName();
    for (const name of ['ic_list_attendance', 'ic_list_school_days', 'ic_list_attendance_events']) {
      expect(mintOf(tools[name])?.when, name).toEqual({ start: 'since', end: 'until' });
    }
  });

  it('advertises the student argument without an enum when no labels were built', async () => {
    const student = (await byName()).ic_list_assignments?.inputSchema?.properties?.student as
      | Record<string, unknown>
      | undefined;
    expect(student).toBeDefined();
    expect(student!.type).toBe('string');
    expect('enum' in student!).toBe(false);
  });
});
