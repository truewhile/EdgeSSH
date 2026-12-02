import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  currentLineText,
  detectPrompt,
  findPromptBoundary,
  isNonPromptLine,
  isSensitivePromptText,
  looksLikePrompt,
  resolveTrackedInput,
  TypedLineTracker,
} from '../frontend/src/terminal-prompt.ts';

interface FakeBufferOptions {
  text: string;
  cursorX?: number;
  cursorY?: number;
  baseY?: number;
  type?: 'normal' | 'alternate';
  lines?: string[];
}

function fakeTerminal(options: FakeBufferOptions) {
  const lines = options.lines ?? [options.text];
  const buffer = {
    type: options.type ?? 'normal',
    baseY: options.baseY ?? 0,
    cursorY: options.cursorY ?? 0,
    cursorX: options.cursorX ?? options.text.length,
    getLine(row: number) {
      const text = lines[row];
      return text === undefined
        ? undefined
        : { translateToString: () => text, isWrapped: row > 0 };
    },
  };
  return { buffer: { active: buffer } } as never;
}

test('提示符识别覆盖常见 PS1 并拒绝命令正文里的符号', () => {
  assert.equal(looksLikePrompt('root@host:~#'), true);
  assert.equal(looksLikePrompt('user@host:/srv/app$ '), true);
  assert.equal(looksLikePrompt('[root@host ~]#'), true);
  assert.equal(looksLikePrompt('root $'), true);
  assert.equal(looksLikePrompt('$'), true);
  assert.equal(looksLikePrompt('echo $'), false);
  assert.equal(looksLikePrompt('ls >'), false);
  assert.equal(looksLikePrompt('>'), false);
  assert.equal(looksLikePrompt(''), false);
});

test('提示符边界取最左侧可信候选', () => {
  assert.equal(findPromptBoundary('root@host:~# '), 13);
  assert.equal(findPromptBoundary('root@host:~# ls -la'), 13);
  assert.equal(findPromptBoundary('root@host:~# echo $HOME'), 13);
  assert.equal(findPromptBoundary('root@host:~# ls > out'), 13);
  assert.equal(findPromptBoundary('$ ls'), 2);
  assert.equal(findPromptBoundary('> '), -1);
  assert.equal(findPromptBoundary('plain output'), -1);
});

test('detectPrompt 返回提示符与光标前的输入', () => {
  const prompt = detectPrompt(fakeTerminal({ text: 'root@host:~# ls -l', cursorX: 18 }));
  assert.deepEqual(prompt, { isAtPrompt: true, promptText: 'root@host:~# ', userInput: 'ls -l', sensitive: false });

  const empty = detectPrompt(fakeTerminal({ text: 'root@host:~# ', cursorX: 13 }));
  assert.equal(empty.isAtPrompt, true);
  assert.equal(empty.userInput, '');
});

test('折行的长提示符仍能识别为提示符', () => {
  const wrapped = detectPrompt(fakeTerminal({
    text: 'root# ls',
    cursorX: 8,
    cursorY: 1,
    lines: ['root@mock:/', 'root# ls'],
  }));
  assert.deepEqual(wrapped, {
    isAtPrompt: true,
    promptText: 'root@mock:/root# ',
    userInput: 'ls',
    sensitive: false,
  });
  assert.equal(currentLineText(fakeTerminal({ text: 'root# ls', cursorX: 8, cursorY: 1, lines: ['root@mock:/', 'root# ls'] })), 'root@mock:/root# ls');
});

test('分页器、编辑器与数据库提示不触发命令预判', () => {
  assert.equal(isNonPromptLine('--More--'), true);
  assert.equal(isNonPromptLine('(END)'), true);
  assert.equal(isNonPromptLine('> '), true);
  assert.equal(isNonPromptLine('mysql> '), true);
  assert.equal(isNonPromptLine('~'), true);
  assert.equal(detectPrompt(fakeTerminal({ text: '(END)' })).isAtPrompt, false);
  assert.equal(detectPrompt(fakeTerminal({ text: '~' })).isAtPrompt, false);
  assert.equal(detectPrompt(fakeTerminal({ text: 'select * from t', lines: ['select * from t'] })).isAtPrompt, false);
});

test('密码提示直接标记敏感，不返回任何补全上下文', () => {
  assert.equal(isSensitivePromptText('Password: '), true);
  assert.equal(isSensitivePromptText("[sudo] password for root: "), true);
  assert.equal(isSensitivePromptText('请输入密码：'), true);
  assert.equal(isSensitivePromptText('Verification code: '), true);

  const prompt = detectPrompt(fakeTerminal({ text: 'Password: ' }));
  assert.deepEqual(prompt, { isAtPrompt: false, promptText: '', userInput: '', sensitive: true });
  assert.equal(detectPrompt(fakeTerminal({ text: 'root@host:~# echo password:' })).sensitive, true);
});

test('备用屏幕不触发预判', () => {
  assert.equal(detectPrompt(fakeTerminal({ text: 'root@host:~# ls', type: 'alternate' })).isAtPrompt, false);
  assert.equal(currentLineText(fakeTerminal({ text: 'root@host:~# ls', type: 'alternate' })), '');
});

test('按键缓冲区准确跟踪输入、退格和整行清除', () => {
  const tracker = new TypedLineTracker();
  assert.equal(tracker.isReliable, true);
  tracker.handleData('g');
  tracker.handleData('i');
  tracker.handleData('t');
  assert.equal(tracker.value, 'git');
  tracker.handleData('\x7f');
  assert.equal(tracker.value, 'gi');
  tracker.handleData(' t');
  assert.equal(tracker.value, 'gi t');
  tracker.handleData('\x15');
  assert.equal(tracker.value, '');
  tracker.handleData('npm run build');
  tracker.handleData('\x17');
  assert.equal(tracker.value, 'npm run');

  const entered = tracker.handleData('\r');
  assert.equal(entered.entered, true);
  assert.equal(tracker.value, '');
});

test('方向键、Tab 与历史搜索会让按键缓冲区失效', () => {
  for (const data of ['\x1b[A', '\t', '\x1b[200~pasted\x1b[201~', '\x12']) {
    const tracker = new TypedLineTracker();
    tracker.handleData('ls');
    tracker.handleData(data);
    assert.equal(tracker.isReliable, false, `expected ${JSON.stringify(data)} to mark unreliable`);
  }
});

test('接受补全后缓冲区同步为完整命令行', () => {
  const tracker = new TypedLineTracker();
  tracker.handleData('git st');
  tracker.adopt('git status');
  assert.equal(tracker.value, 'git status');
  assert.equal(tracker.handleData('\r').entered, true);
});

test('Ctrl-C 会中断并重置输入', () => {
  const tracker = new TypedLineTracker();
  tracker.handleData('half typed');
  const update = tracker.handleData('\x03');
  assert.equal(update.interrupted, true);
  assert.equal(tracker.value, '');
});

test('输入来源在回显滞后和缓冲区失步之间正确取舍', () => {
  // 远端回显落后于按键时，用更完整的按键缓冲区。
  assert.equal(resolveTrackedInput('docker co', true, 'docker c', true), 'docker co');
  // 输出已经停止，缓冲区仍只是按键前缀，说明按键缓冲区多记了内容。
  assert.equal(resolveTrackedInput('docker co', true, 'docker c', false), 'docker c');
  // 行被清空（工具栏 Ctrl-U / 历史召回）后不能继续沿用旧输入。
  assert.equal(resolveTrackedInput('docker', true, '', true), '');
  assert.equal(resolveTrackedInput('dd', true, 'd', false), 'd');
  // 按键缓冲区不可信时一律以终端行作为唯一依据。
  assert.equal(resolveTrackedInput('docker co', false, 'docker', true), 'docker');
  // 两边一致时没有歧义。
  assert.equal(resolveTrackedInput('git st', true, 'git st', false), 'git st');
});
