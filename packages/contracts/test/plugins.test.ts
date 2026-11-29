import { expect, test } from 'vitest';

import { isValid, PLUGIN_EVENTS, PluginAfterProposal, PluginBeforeProposal, PluginEventProposal, PLUGINS_SECTION } from '../src/index.ts';

test('the proposal unions are closed', () => {
  expect(isValid(PluginEventProposal, { kind: 'none' })).toBe(true);
  expect(isValid(PluginEventProposal, { kind: 'artifact', name: 'a.md', content: 'x' })).toBe(true);
  expect(isValid(PluginEventProposal, { kind: 'output', name: 'a.md', content: 'x', media_type: 'text/markdown' })).toBe(false);
  expect(isValid(PluginEventProposal, { kind: 'delete', name: 'a' })).toBe(false);
  expect(isValid(PluginBeforeProposal, { kind: 'short_circuit', output: { a: 1 } })).toBe(true);
  expect(isValid(PluginBeforeProposal, { kind: 'patch', fields: { prompt: 'x' } })).toBe(true);
  expect(isValid(PluginAfterProposal, { kind: 'short_circuit', output: {} })).toBe(false);
  expect(isValid(PluginAfterProposal, { kind: 'continue' })).toBe(true);
});

test('the plugins section accepts any entry value', () => {
  expect(PLUGINS_SECTION).toMatchObject({ key: 'plugins', merge: 'deep', freeze: 'per_entry' });
  expect(isValid(PLUGINS_SECTION.schema, { a: null, b: 5, c: { x: 1 } })).toBe(true);
});

test('an agent call record validates with or without input_path', () => {
  const base = { plugin: 'demo', invocation_id: 'inv', proposed: [], results: [] };
  const call = { index: 1, client: 'fake', model: 'm', outcome: 'succeeded', output_path: 'plugins/demo/calls/inv-1.txt' };
  const event = (agentCall: object) => ({ v: 2, seq: 1, timestamp: '2026-01-01T00:00:00.000Z', event: 'plugin.decision', data: { ...base, agent_calls: [agentCall] } });
  const schema = PLUGIN_EVENTS['plugin.decision'];
  expect(isValid(schema, event(call))).toBe(true);
  expect(isValid(schema, event({ ...call, input_path: 'plugins/demo/calls/inv-1.prompt.txt' }))).toBe(true);
  expect(isValid(schema, event({ ...call, input_path: null }))).toBe(true);
});
