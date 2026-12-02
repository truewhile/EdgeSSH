import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CommandHistoryStore, type CommandHistoryStorage } from '../frontend/src/command-history.ts';
import {
  cwdFromOsc7,
  cwdFromPrompt,
  DirectoryCache,
  joinPosixPath,
  normalizePosixPath,
  parseDirectoryCommand,
  resolvePathCompletionQuery,
  resolvePathToken,
  type DirectoryEntry,
} from '../frontend/src/terminal-directory.ts';
import {
  getCompletions,
  parseCommandLine,
  shouldCompletePath,
  splitCommandLine,
} from '../frontend/src/terminal-completion.ts';

class MemoryStorage implements CommandHistoryStorage {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

function historyStore(): CommandHistoryStore {
  return new CommandHistoryStore(new MemoryStorage(), () => 1_000_000);
}

function provider(directories: Record<string, DirectoryEntry[]>) {
  const calls: string[] = [];
  return {
    calls,
    provider: {
      list: async (path: string) => {
        calls.push(path);
        return directories[path] ?? [];
      },
    },
  };
}

test('命令行切分保留单词区间并处理引号与转义', () => {
  assert.deepEqual(splitCommandLine('cd my\\ dir'), [{ value: 'cd', start: 0, end: 2 }, { value: 'my dir', start: 3, end: 10 }]);
  assert.deepEqual(splitCommandLine('ls "a b"'), [{ value: 'ls', start: 0, end: 2 }, { value: 'a b', start: 3, end: 8 }]);
  assert.deepEqual(splitCommandLine(''), []);
});

test('末尾空格表示正在输入新的参数', () => {
  const withSpace = parseCommandLine('cd /root/');
  assert.equal(withSpace.wordIndex, 1);
  assert.equal(withSpace.currentWord, '/root/');

  const freshArgument = parseCommandLine('cd ');
  assert.equal(freshArgument.wordIndex, 1);
  assert.equal(freshArgument.currentWord, '');

  const firstWord = parseCommandLine('git');
  assert.equal(firstWord.wordIndex, 0);
  assert.equal(firstWord.currentWord, 'git');
});

test('路径补全只在路径参数或路径前缀时启用', () => {
  assert.equal(shouldCompletePath(parseCommandLine('cd /va')), true);
  assert.equal(shouldCompletePath(parseCommandLine('cd ')), true);
  assert.equal(shouldCompletePath(parseCommandLine('cat ../file')), true);
  assert.equal(shouldCompletePath(parseCommandLine('docker ps')), false);
  assert.equal(shouldCompletePath(parseCommandLine('ls -la')), false);
  assert.equal(shouldCompletePath(parseCommandLine('/us')), true);
});

test('路径补全解析出目录、前缀和已键入片段', () => {
  assert.deepEqual(resolvePathCompletionQuery('/var/we', '/root', '/home/me'), {
    directory: '/var', prefix: 'we', pathPrefix: '/var/', quote: '',
  });
  assert.deepEqual(resolvePathCompletionQuery('~/pro', '/root', '/home/me'), {
    directory: '/home/me', prefix: 'pro', pathPrefix: '~/', quote: '',
  });
  assert.deepEqual(resolvePathCompletionQuery('de', '/root/deploy', '/root'), {
    directory: '/root/deploy', prefix: 'de', pathPrefix: '', quote: '',
  });
  assert.deepEqual(resolvePathCompletionQuery('"my fi', '/root', '/root'), {
    directory: '/root', prefix: 'my fi', pathPrefix: '"', quote: '"',
  });
  assert.equal(resolvePathCompletionQuery('~/x', '/root', null), null);
});

test('目录预读命中缓存后同步给出路径候选', async () => {
  const { provider: list, calls } = provider({
    '/root': [
      { name: 'deploy', type: 'directory' },
      { name: 'README.md', type: 'file' },
      { name: 'dev', type: 'directory' },
    ],
  });
  const cache = new DirectoryCache(list);
  const history = historyStore();

  const cold = getCompletions({
    input: 'cd /root/de', hostKey: 'a@host:22', history, cwd: '/root', home: '/root',
    directories: cache, language: 'zh-CN',
  });
  assert.equal(cold.pathReady, false);
  assert.equal(cold.pathQuery?.directory, '/root');

  await cache.prefetch('/root');
  assert.deepEqual(calls, ['/root']);

  const warm = getCompletions({
    input: 'cd /root/de', hostKey: 'a@host:22', history, cwd: '/root', home: '/root',
    directories: cache, language: 'zh-CN',
  });
  assert.equal(warm.pathReady, true);
  assert.deepEqual(warm.suggestions.map((suggestion) => suggestion.text), [
    'cd /root/deploy/',
    'cd /root/dev/',
  ]);
});

test('cd 只补全目录，其它命令同时补全文件', async () => {
  const { provider: list } = provider({
    '/root': [{ name: 'notes.txt', type: 'file' }, { name: 'deploy', type: 'directory' }],
  });
  const cache = new DirectoryCache(list);
  await cache.prefetch('/root');
  const history = historyStore();
  const request = {
    hostKey: 'a@host:22', history, cwd: '/root', home: '/root', directories: cache,
    language: 'en' as const,
  };
  assert.deepEqual(getCompletions({ ...request, input: 'cd /root/' }).suggestions.map((item) => item.text), ['cd /root/deploy/']);
  assert.deepEqual(getCompletions({ ...request, input: 'cat /root/' }).suggestions.map((item) => item.text), [
    'cat /root/deploy/', 'cat /root/notes.txt',
  ]);
});

test('含空格的目录名会加引号，已有引号时保持引号闭合', async () => {
  const { provider: list } = provider({
    '/root': [{ name: 'Program Files', type: 'directory' }, { name: 'a b.txt', type: 'file' }],
  });
  const cache = new DirectoryCache(list);
  await cache.prefetch('/root');
  const request = {
    hostKey: 'a@host:22', history: historyStore(), cwd: '/root', home: '/root',
    directories: cache, language: 'en' as const,
  };
  assert.deepEqual(getCompletions({ ...request, input: 'cd /root/Pro' }).suggestions.map((item) => item.text), [
    "cd /root/'Program Files'/",
  ]);
  assert.deepEqual(getCompletions({ ...request, input: 'cd "/root/Pro' }).suggestions.map((item) => item.text), [
    'cd "/root/Program Files/"',
  ]);
});

test('历史与常用命令共同参与首个单词的预判', () => {
  const history = historyStore();
  history.record('git status', 'a@host:22');
  history.record('git stash', 'a@host:22');

  const result = getCompletions({
    input: 'git st', hostKey: 'a@host:22', history, cwd: null, home: null,
    directories: new DirectoryCache({ list: async () => [] }), language: 'zh-CN',
  });
  assert.deepEqual(result.suggestions.map((item) => item.text), ['git status', 'git stash']);
  assert.deepEqual(result.suggestions.map((item) => item.source), ['history', 'history']);

  const commands = getCompletions({
    input: 'doc', hostKey: 'a@host:22', history, cwd: null, home: null,
    directories: new DirectoryCache({ list: async () => [] }), language: 'zh-CN',
  });
  assert.equal(commands.suggestions[0]?.text, 'docker');
  assert.equal(commands.suggestions[0]?.source, 'command');
});

test('多条数据源合并后按命令去重', () => {
  const history = historyStore();
  history.record('ls -la', 'a@host:22');
  const result = getCompletions({
    input: 'l', hostKey: 'a@host:22', history, cwd: null, home: null,
    directories: new DirectoryCache({ list: async () => [] }), language: 'en',
  });
  const texts = result.suggestions.map((item) => item.text);
  assert.equal(new Set(texts).size, texts.length);
  assert.ok(texts.every((text) => text.startsWith('l')));
});

test('二级子命令给出名称与作用说明', () => {
  const result = getCompletions({
    input: 'docker r', hostKey: 'a@host:22', history: historyStore(), cwd: null, home: null,
    directories: new DirectoryCache({ list: async () => [] }), language: 'zh-CN',
  });
  assert.deepEqual(
    result.suggestions.map((item) => [item.text, item.displayText, item.description, item.source]),
    [
      ['docker rename', 'rename', '重命名容器', 'subcommand'],
      ['docker restart', 'restart', '重启一个或多个容器', 'subcommand'],
      ['docker rm', 'rm', '移除一个或多个容器', 'subcommand'],
      ['docker rmi', 'rmi', '移除一个或多个镜像', 'subcommand'],
      ['docker run', 'run', '在新容器中运行命令', 'subcommand'],
    ],
  );
});

test('子命令支持多级路径、sudo 前缀与英文说明', () => {
  const base = {
    hostKey: 'a@host:22', history: historyStore(), cwd: null, home: null,
    directories: new DirectoryCache({ list: async () => [] }),
  };
  const remote = getCompletions({ ...base, input: 'git remote a', language: 'zh-CN' });
  assert.deepEqual(remote.suggestions.map((item) => item.text), ['git remote add']);
  assert.equal(remote.suggestions[0]?.description, '添加远程仓库');

  const pods = getCompletions({ ...base, input: 'kubectl get po', language: 'en' });
  assert.deepEqual(pods.suggestions.map((item) => item.text), ['kubectl get pods']);
  assert.equal(pods.suggestions[0]?.description, 'List pods');

  const sudo = getCompletions({ ...base, input: 'sudo docker r', language: 'zh-CN' });
  assert.deepEqual(sudo.suggestions.map((item) => item.text), [
    'sudo docker rename', 'sudo docker restart', 'sudo docker rm', 'sudo docker rmi', 'sudo docker run',
  ]);

  const third = getCompletions({ ...base, input: 'docker container l', language: 'zh-CN' });
  assert.ok(third.suggestions.some((item) => item.text === 'docker container ls'));
  assert.ok(third.suggestions.some((item) => item.text === 'docker container logs'));

  const co = getCompletions({ ...base, input: 'docker co', language: 'zh-CN' });
  assert.deepEqual(co.suggestions.map((item) => item.displayText), ['commit', 'compose', 'container']);

  const unknown = getCompletions({ ...base, input: 'dockerx r', language: 'zh-CN' });
  assert.deepEqual(unknown.suggestions, []);
});

test('已经完成或没有下一级的子命令不再提示', () => {
  const base = {
    hostKey: 'a@host:22', history: historyStore(), cwd: null, home: null,
    directories: new DirectoryCache({ list: async () => [] }), language: 'zh-CN' as const,
  };
  assert.deepEqual(getCompletions({ ...base, input: 'docker rename' }).suggestions, []);
  assert.deepEqual(getCompletions({ ...base, input: 'docker run nginx' }).suggestions, []);
});

test('cd 命令推断目录，复合命令与 popd 标记为不确定', () => {
  assert.deepEqual(parseDirectoryCommand('cd /var/log', { cwd: '/root', home: '/home/me' }), {
    cwd: '/var/log', previousCwd: '/root', uncertain: false,
  });
  assert.deepEqual(parseDirectoryCommand('cd ..', { cwd: '/var/log', home: '/home/me' }), {
    cwd: '/var', previousCwd: '/var/log', uncertain: false,
  });
  assert.deepEqual(parseDirectoryCommand('cd', { cwd: '/var/log', home: '/home/me' }), {
    cwd: '/home/me', previousCwd: '/var/log', uncertain: false,
  });
  assert.deepEqual(parseDirectoryCommand('cd -', { cwd: '/a', previousCwd: '/b', home: '/home/me' }), {
    cwd: '/b', previousCwd: '/a', uncertain: false,
  });
  assert.deepEqual(parseDirectoryCommand('cd -', { cwd: '/a', previousCwd: null, home: '/home/me' }), {
    cwd: null, previousCwd: '/a', uncertain: true,
  });
  assert.equal(parseDirectoryCommand('cd /tmp && ls', { cwd: '/a', home: '/home/me' })?.uncertain, true);
  assert.equal(parseDirectoryCommand('popd', { cwd: '/a', home: '/home/me' })?.uncertain, true);
  assert.equal(parseDirectoryCommand('ls -la', { cwd: '/a', home: '/home/me' }), null);
});

test('OSC 7 与常见提示符都能给出当前目录', () => {
  assert.equal(cwdFromOsc7('file://hostname/var/www/html'), '/var/www/html');
  assert.equal(cwdFromOsc7('file:///root/'), '/root');
  assert.equal(cwdFromOsc7('file://hostname'), null);
  assert.equal(cwdFromOsc7('/srv/app'), '/srv/app');

  assert.equal(cwdFromPrompt('root@host:/var/www# ', '/root'), '/var/www');
  assert.equal(cwdFromPrompt('user@host:~/proj$ ', '/home/user'), '/home/user/proj');
  assert.equal(cwdFromPrompt('[root@host ~]# ', '/root'), '/root');
  assert.equal(cwdFromPrompt('~/proj $ ', '/home/user'), '/home/user/proj');
  assert.equal(cwdFromPrompt('admin@host:~ % ', '/home/admin'), '/home/admin');
  assert.equal(cwdFromPrompt('➜  repo git:(main) ✗ ', '/home/user'), null);
});

test('路径规范化与拼接', () => {
  assert.equal(normalizePosixPath('/var//www/./html/'), '/var/www/html');
  assert.equal(normalizePosixPath('/var/../etc'), '/etc');
  assert.equal(normalizePosixPath('/..'), '/');
  assert.equal(joinPosixPath('/root', 'a/b'), '/root/a/b');
  assert.equal(resolvePathToken('~', '/root', '/home/me'), '/home/me');
  assert.equal(resolvePathToken('~/p', '/root', '/home/me'), '/home/me/p');
  assert.equal(resolvePathToken('a b', '/root', '/home/me'), '/root/a b');
  assert.equal(resolvePathToken('a', null, null), null);
});

test('目录缓存在 TTL 内复用，并发请求只发一次', async () => {
  let now = 1_000;
  const { provider: list, calls } = provider({ '/root': [{ name: 'a', type: 'file' }] });
  const cache = new DirectoryCache(list, { ttlMs: 1_000, now: () => now });
  await Promise.all([cache.prefetch('/root'), cache.prefetch('/root')]);
  await cache.prefetch('/root');
  assert.deepEqual(calls, ['/root']);
  now += 1_500;
  assert.equal(cache.get('/root'), null);
  await cache.prefetch('/root');
  assert.deepEqual(calls, ['/root', '/root']);
});

test('预读失败不会污染缓存', async () => {
  const cache = new DirectoryCache({ list: async () => { throw new Error('offline'); } });
  assert.deepEqual(await cache.prefetch('/root'), []);
  assert.equal(cache.get('/root'), null);
});
