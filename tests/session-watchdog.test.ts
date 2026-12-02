import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// 复用真实会话代码；私有字段在运行时仍可访问，用来直接驱动看门狗而不必完成整段 SSH 握手。
const result = await build({
  stdin: {
    contents: "export * from './src/backend/session.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { SSHSession } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
);

type WatchdogLimits = { clientTimeoutMs?: number; idleTimeoutMs?: number };

function fixture(config: Record<string, unknown> = {}, watchdog: WatchdogLimits = {}) {
  const messages: any[] = [];
  const closes: number[] = [];
  let tcpClosed = false;
  const ws = {
    readyState: 1,
    send: (raw: string) => messages.push(JSON.parse(raw)),
    close: (code: number) => closes.push(code),
  };
  const socket = { readable: new ReadableStream<Uint8Array>(), close() { tcpClosed = true; } };
  const session = new SSHSession(ws, socket, {
    host: '192.0.2.10', port: 22, username: 'root', authMethod: 'password',
    password: 'test-only', cols: 80, rows: 24, term: 'xterm-256color', ...config,
  }, watchdog);
  return { session, messages, closes, tcpClosed: () => tcpClosed };
}

test('idle interactive sessions close normally so the client does not reconnect', () => {
  const f = fixture({}, { idleTimeoutMs: 1000 });
  f.session.lastActivityAt = Date.now() - 2000;
  assert.equal(f.session.enforceWatchdog(), true);
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].type, 'error');
  assert.equal(f.messages[0].event, 'idle_timeout');
  assert.equal(f.messages[0].retryable, false);
  // 1000 而不是 1011：客户端把它当作正常结束，不会立刻重建会话、重新计费。
  assert.deepEqual(f.closes, [1000]);
  assert.equal(f.tcpClosed(), true);
});

test('terminal traffic resets the idle deadline', () => {
  const f = fixture({}, { idleTimeoutMs: 1000 });
  f.session.lastActivityAt = Date.now() - 500;
  assert.equal(f.session.enforceWatchdog(), false);
  assert.deepEqual(f.closes, []);
});

test('bounded CLI and forwarding sessions are exempt from idle reclamation', () => {
  for (const config of [{ timeoutMs: 60_000 }, { mode: 'forward' }]) {
    const f = fixture(config, { idleTimeoutMs: 1000 });
    f.session.lastActivityAt = Date.now() - 2000;
    assert.equal(f.session.enforceWatchdog(), false);
  }
});

test('clients that never send an application heartbeat are not treated as disconnected', () => {
  // CLI 走 WebSocket 协议层 ping，永远不会进入 webSocketMessage，因此不能按应用层心跳判断。
  const f = fixture({}, { clientTimeoutMs: 1000 });
  f.session.lastClientMessageAt = Date.now() - 2000;
  assert.equal(f.session.heartbeatSeen, false);
  assert.equal(f.session.enforceWatchdog(), false);
  f.session.heartbeatSeen = true;
  assert.equal(f.session.enforceWatchdog(), true);
  assert.equal(f.messages[0].event, 'client_timeout');
});

test('application pings prove the browser is alive but do not count as terminal activity', async () => {
  const f = fixture({}, { idleTimeoutMs: 1000, clientTimeoutMs: 1000 });
  f.session.lastActivityAt = Date.now() - 2000;
  f.session.lastClientMessageAt = Date.now() - 2000;
  await f.session.handleClientMessage(JSON.stringify({ type: 'ping' }));
  assert.equal(f.session.heartbeatSeen, true);
  assert.ok(Date.now() - f.session.lastClientMessageAt < 1000);
  assert.equal(f.messages[0].type, 'pong');
  // 心跳只延续「浏览器还在」的判断，空闲回收仍然生效。
  assert.equal(f.session.enforceWatchdog(), true);
  assert.equal(f.messages[1].event, 'idle_timeout');
});

test('zero thresholds disable both checks', () => {
  const f = fixture({}, {});
  f.session.heartbeatSeen = true;
  f.session.lastClientMessageAt = 0;
  f.session.lastActivityAt = 0;
  assert.equal(f.session.enforceWatchdog(), false);
});
