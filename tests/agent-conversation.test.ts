import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const bundle = await build({
  stdin: { contents: "export * from './frontend/src/agent-runner.ts';", resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts' },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { normalizeConversation, trimConversation } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const call = (id: string) => ({ id, type: 'function', function: { name: 'run_command', arguments: '{}' } });

test('keeps complete assistant tool calls together with their results', () => {
  const messages = [
    { role: 'user', content: 'check disk' },
    { role: 'assistant', content: '', tool_calls: [call('a'), call('b')] },
    { role: 'tool', tool_call_id: 'a', content: '{"ok":true}' },
    { role: 'tool', tool_call_id: 'b', content: '{"ok":true}' },
  ];
  const normalized = normalizeConversation(messages);
  assert.equal(normalized.length, 4);
  assert.equal(normalized[1].tool_calls.length, 2);
});

test('drops interrupted tool calls so the provider does not reject the request', () => {
  const messages = [
    { role: 'user', content: 'check disk' },
    { role: 'assistant', content: 'running', tool_calls: [call('a'), call('b')] },
    { role: 'tool', tool_call_id: 'a', content: '{"ok":true}' },
  ];
  const normalized = normalizeConversation(messages);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[1].tool_calls, undefined);
  assert.deepEqual(normalized[1], { role: 'assistant', content: 'running' });
});

test('drops oldest turns when history exceeds the character budget', () => {
  const big = 'x'.repeat(700);
  const messages = [
    { role: 'user', content: `first ${big}` },
    { role: 'assistant', content: `first answer ${big}` },
    { role: 'user', content: `second ${big}` },
    { role: 'assistant', content: 'second answer' },
  ];
  const trimmed = trimConversation(messages as never, 30, 1600);
  assert.equal(trimmed[0].role, 'user');
  assert.ok((trimmed[0].content as string).startsWith('second'));
  assert.equal(trimmed.at(-1)?.content, 'second answer');
});

test('drops orphan tool results and starts trimmed history at a user message', () => {
  const orphan = normalizeConversation([
    { role: 'tool', tool_call_id: 'gone', content: '{"ok":true}' },
    { role: 'user', content: 'hello' },
  ]);
  assert.deepEqual(orphan, [{ role: 'user', content: 'hello' }]);

  const messages = [
    { role: 'user', content: 'one' },
    { role: 'assistant', content: 'first' },
    { role: 'user', content: 'two' },
    { role: 'assistant', content: 'second' },
  ];
  const trimmed = trimConversation(messages as never, 3);
  assert.deepEqual(trimmed, [
    { role: 'user', content: 'two' },
    { role: 'assistant', content: 'second' },
  ]);
});
