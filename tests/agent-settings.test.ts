import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  endpointFor,
  isPrivateProviderHost,
  parseAgentSettings,
} from '../src/accounts/agent.ts';

test('only public HTTPS provider hosts are accepted', () => {
  for (const host of ['localhost', 'api.local', '10.0.0.1', '127.0.0.1', '192.168.1.10', '172.20.1.1', '169.254.1.1', '::1', 'fd00::1']) {
    assert.equal(isPrivateProviderHost(host), true, host);
  }
  assert.equal(isPrivateProviderHost('api.openai.com'), false);
  assert.equal(isPrivateProviderHost('api.deepseek.com'), false);
  assert.throws(() => parseAgentSettings({ baseUrl: 'http://api.openai.com/v1', model: 'gpt-4o-mini' }));
  assert.throws(() => parseAgentSettings({ baseUrl: 'https://localhost/v1', model: 'gpt-4o-mini' }));
  assert.throws(() => parseAgentSettings({ baseUrl: 'https://api.openai.com/v1?x=1', model: 'gpt-4o-mini' }));
  assert.equal(parseAgentSettings({ baseUrl: 'https://api.openai.com/v1/', model: 'gpt-4o-mini' }).baseUrl, 'https://api.openai.com/v1');
});

test('endpoints work for base URLs and full chat URLs', () => {
  assert.equal(endpointFor('https://api.openai.com/v1', 'chat/completions'), 'https://api.openai.com/v1/chat/completions');
  assert.equal(endpointFor('https://api.openai.com/v1/', 'chat/completions'), 'https://api.openai.com/v1/chat/completions');
  assert.equal(endpointFor('https://gateway.example.com/v1/chat/completions', 'chat/completions'), 'https://gateway.example.com/v1/chat/completions');
  assert.equal(endpointFor('https://gateway.example.com/v1/chat/completions', 'models'), 'https://gateway.example.com/v1/models');
});

test('settings default to confirm mode and keep an existing key when omitted', () => {
  const previous = parseAgentSettings({
    baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-existing', model: 'gpt-4o-mini',
  });
  assert.equal(previous.permissionMode, 'confirm');
  assert.equal(previous.maxSteps, 8);
  const updated = parseAgentSettings({
    baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini', permissionMode: 'auto', maxSteps: 4,
  }, previous);
  assert.equal(updated.apiKey, 'sk-existing');
  assert.equal(updated.permissionMode, 'auto');
  assert.equal(updated.maxSteps, 4);
  const cleared = parseAgentSettings({
    baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini', clearApiKey: true,
  }, previous);
  assert.equal(cleared.apiKey, '');
  assert.throws(() => parseAgentSettings({ baseUrl: 'https://api.openai.com/v1', model: '' }));
  assert.throws(() => parseAgentSettings({ baseUrl: 'https://api.openai.com/v1', model: 'x', maxSteps: 0 }));
  assert.throws(() => parseAgentSettings({ baseUrl: 'https://api.openai.com/v1', model: 'x', permissionMode: 'always' }));
});
