import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CommandHistoryStore,
  COMMAND_HISTORY_STORAGE_KEY,
  fuzzyMatchScore,
  normalizeCommand,
  scoreCommandEntry,
  type CommandHistoryStorage,
} from '../frontend/src/command-history.ts';

class MemoryStorage implements CommandHistoryStorage {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

function createStore(now: { value: number }) {
  const storage = new MemoryStorage();
  const store = new CommandHistoryStore(storage, () => now.value);
  return { storage, store };
}

test('命令历史按主机隔离，并按频率排序', () => {
  const now = { value: 1_000_000 };
  const { store } = createStore(now);

  store.record('ls', 'a@host:22');
  store.record('ls -la', 'a@host:22');
  store.record('ls -la', 'a@host:22');
  store.record('ls', 'b@host:22');

  const matches = store.query('l', { hostKey: 'a@host:22' });
  assert.deepEqual(matches.map((entry) => entry.command), ['ls -la', 'ls']);
  assert.equal(matches[0].frequency, 2);
  assert.deepEqual(store.query('l', { hostKey: 'b@host:22' }).map((entry) => entry.command), ['ls']);
});

test('时间衰减让最近执行的命令排在旧的高频命令之前', () => {
  const now = { value: 1_000_000 };
  const { store } = createStore(now);

  for (let index = 0; index < 5; index += 1) {
    store.record('old-command', 'a@host:22');
    now.value += 60_000;
  }
  now.value += 3 * 24 * 60 * 60 * 1000; // 三天后
  store.record('new-command', 'a@host:22');

  assert.deepEqual(store.query('', { hostKey: 'a@host:22' }).map((entry) => entry.command), ['new-command', 'old-command']);
  const oldEntry = store.query('old', { hostKey: 'a@host:22' })[0];
  assert.ok(scoreCommandEntry(oldEntry, now.value) < scoreCommandEntry(store.query('new', { hostKey: 'a@host:22' })[0], now.value));
});

test('模糊查询按顺序命中并忽略完全相同的输入', () => {
  assert.ok(fuzzyMatchScore('gs', 'git status') > 0);
  assert.ok(fuzzyMatchScore('gs', 'git status') > fuzzyMatchScore('gs', 'logs'));
  assert.equal(fuzzyMatchScore('xyz', 'git status'), 0);

  const now = { value: 1_000_000 };
  const { store } = createStore(now);
  store.record('git status', 'a@host:22');
  store.record('git stash', 'a@host:22');
  assert.deepEqual(store.fuzzy('git status', { hostKey: 'a@host:22' }), []);
  assert.ok(store.fuzzy('git st', { hostKey: 'a@host:22' }).length >= 1);
});

test('重复记录会累加频率并刷新时间戳', () => {
  const now = { value: 1_000_000 };
  const { store } = createStore(now);
  const first = store.record('pwd', 'a@host:22');
  now.value += 5_000;
  const second = store.record('pwd', 'a@host:22');
  assert.equal(first, second);
  assert.equal(second?.frequency, 2);
  assert.equal(second?.lastUsedAt, now.value);
});

test('拒绝空命令、多行命令和超长命令', () => {
  assert.equal(normalizeCommand('   '), null);
  assert.equal(normalizeCommand('echo a\necho b'), null);
  assert.equal(normalizeCommand('x'.repeat(1001)), null);
  assert.equal(normalizeCommand('  ls -al  '), 'ls -al');
});

test('删除、按主机清空和全部清空都会持久化', () => {
  const now = { value: 1_000_000 };
  const { storage, store } = createStore(now);
  store.record('ls', 'a@host:22');
  store.record('pwd', 'a@host:22');
  store.record('ls', 'b@host:22');

  assert.equal(store.remove('ls', 'a@host:22'), true);
  assert.deepEqual(store.snapshot('a@host:22').map((entry) => entry.command), ['pwd']);

  store.clear('a@host:22');
  assert.equal(store.snapshot('a@host:22').length, 0);
  assert.equal(store.snapshot('b@host:22').length, 1);

  store.clear();
  assert.equal(store.snapshot().length, 0);
  const persisted = JSON.parse(storage.getItem(COMMAND_HISTORY_STORAGE_KEY) ?? '{}') as { entries?: unknown[] };
  assert.deepEqual(persisted.entries, []);
});

test('新实例会从存储恢复历史，并忽略损坏条目', () => {
  const now = { value: 1_000_000 };
  const { storage } = createStore(now);
  storage.setItem(COMMAND_HISTORY_STORAGE_KEY, JSON.stringify({
    version: 1,
    entries: [
      { command: 'ls', hostKey: 'a@host:22', frequency: 2, lastUsedAt: 1, createdAt: 1 },
      { command: '', hostKey: 'a@host:22', frequency: 1, lastUsedAt: 1, createdAt: 1 },
      { command: 'ok', hostKey: 42, frequency: 1, lastUsedAt: 1, createdAt: 1 },
    ],
  }));
  const store = new CommandHistoryStore(storage, () => now.value);
  assert.deepEqual(store.query('l', { hostKey: 'a@host:22' }).map((entry) => entry.command), ['ls']);
});

test('记录会通知订阅者', () => {
  const now = { value: 1_000_000 };
  const { store } = createStore(now);
  let calls = 0;
  const unsubscribe = store.subscribe(() => { calls += 1; });
  store.record('ls', 'a@host:22');
  unsubscribe();
  store.record('pwd', 'a@host:22');
  assert.equal(calls, 1);
});
