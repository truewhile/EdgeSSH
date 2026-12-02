import type { CommandHistoryStore } from './command-history.ts';
import { COMMON_COMMANDS } from './shell-commands.ts';
import { findSubcommands } from './shell-subcommands.ts';
import {
  resolvePathCompletionQuery,
  type DirectoryCache,
  type DirectoryEntry,
  type PathCompletionQuery,
} from './terminal-directory.ts';

export type SuggestionSource = 'history' | 'command' | 'subcommand' | 'path' | 'snippet';

export interface CompletionSuggestion {
  /** 补全后的完整命令行；接受时只发送与当前输入不同的尾部。 */
  text: string;
  displayText: string;
  description?: string;
  source: SuggestionSource;
  score: number;
  frequency?: number;
  fileType?: DirectoryEntry['type'];
}

export interface CommandWord {
  value: string;
  start: number;
  end: number;
}

export interface CommandLineContext {
  commandLine: string;
  tokens: string[];
  words: CommandWord[];
  currentWord: string;
  wordIndex: number;
}

export interface CompletionRequest {
  input: string;
  hostKey: string;
  history: CommandHistoryStore;
  snippets?: readonly { name: string; command: string }[];
  cwd: string | null;
  home: string | null;
  directories: DirectoryCache;
  language: 'zh-CN' | 'en';
  maxSuggestions?: number;
}

export interface CompletionResult {
  suggestions: CompletionSuggestion[];
  /** 路径补全需要先预读的目录；没有缓存时为 null。 */
  pathQuery: PathCompletionQuery | null;
  /** 缓存命中情况：false 表示路径结果还在预读。 */
  pathReady: boolean;
}

/** 接受文件 / 目录参数的命令。 */
const PATH_COMMANDS: ReadonlySet<string> = new Set([
  'cd', 'pushd', 'ls', 'll', 'la', 'dir', 'tree', 'exa', 'eza', 'lsd',
  'cat', 'less', 'more', 'head', 'tail', 'bat', 'tac', 'nl', 'tee',
  'vim', 'vi', 'nvim', 'nano', 'emacs', 'code', 'subl', 'micro', 'helix', 'hx', 'joe', 'mcedit',
  'cp', 'mv', 'rm', 'mkdir', 'rmdir', 'touch', 'ln', 'install', 'shred',
  'chmod', 'chown', 'chgrp', 'stat', 'file', 'lsattr', 'chattr',
  'find', 'rg', 'grep', 'egrep', 'fgrep', 'ag', 'fd', 'locate',
  'wc', 'sort', 'uniq', 'cut', 'awk', 'sed',
  'tar', 'zip', 'unzip', 'gzip', 'gunzip', 'bzip2', 'bunzip2', 'xz', 'unxz', 'zstd',
  '7z', 'rar', 'unrar',
  'scp', 'rsync', 'diff', 'cmp', 'patch',
  'source', 'bash', 'sh', 'zsh', 'fish',
  'python', 'python3', 'node', 'ruby', 'perl', 'php', 'rustc', 'gcc', 'g++',
  'deno', 'bun', 'tsx', 'ts-node',
  'du', 'df', 'chroot',
  'realpath', 'readlink', 'basename', 'dirname', 'md5sum', 'sha256sum', 'xxd', 'hexdump',
]);

const FOLDER_ONLY_COMMANDS: ReadonlySet<string> = new Set(['cd', 'mkdir', 'rmdir', 'pushd']);
const PATH_TRIGGER = /^(?:~\/|\.\.?\/|\/)/;

/** 按空白切分命令行，同时保留每个单词在原始字符串中的区间。 */
export function splitCommandLine(line: string): CommandWord[] {
  const words: CommandWord[] = [];
  let current = '';
  let start = -1;
  let quote = '';
  let escaped = false;

  const flush = (end: number) => {
    if (start >= 0) words.push({ value: current, start, end });
    current = '';
    start = -1;
  };

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (escaped) {
      if (start < 0) start = index - 1;
      current += char;
      escaped = false;
      continue;
    }
    if (char === '\\') {
      if (start < 0) start = index;
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = '';
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      if (start < 0) start = index;
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      flush(index);
      continue;
    }
    if (start < 0) start = index;
    current += char;
  }
  flush(line.length);
  return words;
}

function commandBaseName(name: string): string {
  const slash = name.lastIndexOf('/');
  return slash >= 0 ? name.slice(slash + 1) : name;
}

export function parseCommandLine(line: string): CommandLineContext {
  const words = splitCommandLine(line);
  const trailingSpace = /\s$/.test(line);
  const wordIndex = trailingSpace ? words.length : Math.max(0, words.length - 1);
  const currentWord = trailingSpace ? '' : (words[wordIndex]?.value ?? '');
  const tokens = words.map((word) => word.value);
  if (trailingSpace) tokens.push('');
  return {
    commandLine: line,
    tokens,
    words,
    currentWord,
    wordIndex,
  };
}

/** 当前单词的原始文本（保留引号与反斜杠），路径解析需要它来闭合引号。 */
export function rawCurrentWord(context: CommandLineContext): string {
  const word = context.words[context.wordIndex];
  return word ? context.commandLine.slice(word.start, word.end) : '';
}

export function shouldCompletePath(context: CommandLineContext): boolean {
  const word = context.currentWord;
  // Windows 路径用反斜杠 / 盘符 / %ENV%，SFTP 的 POSIX 目录模型不适用。
  if (word.includes('\\') || /^[A-Za-z]:/.test(word) || word.includes('%')) return false;
  if (PATH_TRIGGER.test(word) || word === '~' || word === '.' || word === '..') return true;
  if (context.wordIndex < 1) return false;
  if (word.startsWith('-')) return false;
  return PATH_COMMANDS.has(commandBaseName(context.tokens[0] ?? ''));
}

/** 当前单词是否只能补全目录（`cd` / `mkdir` 等）。 */
export function pathCompletionTargetsDirectories(context: CommandLineContext): boolean {
  return FOLDER_ONLY_COMMANDS.has(commandBaseName(context.tokens[0] ?? ''));
}

function replaceCurrentWord(line: string, context: CommandLineContext, value: string): string {
  const word = context.words[context.wordIndex];
  if (!word || context.currentWord === '') {
    if (/\s$/.test(line) || line === '') return `${line}${value}`;
    return `${line} ${value}`;
  }
  return `${line.slice(0, word.start)}${value}${line.slice(word.end)}`;
}

function shellEscapeName(name: string): string {
  if (!/[\\$'"|!<>;#~` ()]/.test(name)) return name;
  return `'${name.replace(/'/g, "'\\''")}'`;
}

function buildPathSuggestions(
  context: CommandLineContext,
  query: PathCompletionQuery,
  entries: DirectoryEntry[],
  foldersOnly: boolean,
): CompletionSuggestion[] {
  const suggestions: CompletionSuggestion[] = [];
  const prefix = query.prefix;
  for (const entry of entries) {
    if (entry.name === '.' || entry.name === '..') continue;
    if (foldersOnly && entry.type !== 'directory') continue;
    if (!entry.name.startsWith(prefix)) continue;
    const suffix = entry.type === 'directory' ? '/' : '';
    const inserted = query.quote ? entry.name : shellEscapeName(entry.name);
    const replacement = `${query.pathPrefix}${inserted}${suffix}${query.quote}`;
    suggestions.push({
      text: replaceCurrentWord(context.commandLine, context, replacement),
      displayText: `${entry.name}${suffix}`,
      source: 'path',
      score: entry.type === 'directory' ? 880 : 860,
      fileType: entry.type,
    });
  }
  return suggestions;
}

function historySuggestions(
  request: CompletionRequest,
  context: CommandLineContext,
): CompletionSuggestion[] {
  const input = context.commandLine;
  const matches = request.history.query(input, { hostKey: request.hostKey, limit: 8 });
  const suggestions: CompletionSuggestion[] = matches.map((entry, index) => ({
    text: entry.command,
    displayText: entry.command,
    description: `${entry.frequency}×`,
    source: 'history',
    score: 940 - index * 6,
    frequency: entry.frequency,
  }));

  if (suggestions.length < 3 && input.trim().length >= 2) {
    for (const entry of request.history.fuzzy(input, { hostKey: request.hostKey, limit: 3 })) {
      if (suggestions.some((suggestion) => suggestion.text === entry.command)) continue;
      suggestions.push({
        text: entry.command,
        displayText: entry.command,
        description: `${entry.frequency}×`,
        source: 'history',
        score: 700,
        frequency: entry.frequency,
      });
    }
  }
  return suggestions;
}

/** 命令名补全只在输入第一个单词时出现。 */
function commandSuggestions(request: CompletionRequest, context: CommandLineContext): CompletionSuggestion[] {
  const word = context.currentWord;
  if (context.wordIndex !== 0 || !word || word.includes('/')) return [];
  const lowerWord = word.toLowerCase();
  const suggestions: CompletionSuggestion[] = [];
  for (const command of COMMON_COMMANDS) {
    if (!command.name.startsWith(lowerWord)) continue;
    // 完全相同的命令名交给历史记录决定，避免重复行挤占列表。
    if (command.name === word) continue;
    suggestions.push({
      text: command.name,
      displayText: command.name,
      description: request.language === 'zh-CN' ? command.zh : command.en,
      source: 'command',
      score: command.name === lowerWord ? 880 : 560,
    });
  }
  return suggestions;
}

function snippetSuggestions(
  request: CompletionRequest,
  context: CommandLineContext,
): CompletionSuggestion[] {
  if (!request.snippets?.length) return [];
  const input = context.commandLine;
  const word = context.currentWord.toLowerCase();
  const suggestions: CompletionSuggestion[] = [];
  for (const snippet of request.snippets) {
    if (!snippet.command.trim()) continue;
    const labelMatches = context.wordIndex === 0 && word && snippet.name.toLowerCase().startsWith(word);
    const commandMatches = input && snippet.command.toLowerCase().startsWith(input.toLowerCase());
    if (!labelMatches && !commandMatches) continue;
    suggestions.push({
      text: snippet.command,
      displayText: snippet.command,
      description: snippet.name,
      source: 'snippet',
      score: labelMatches ? 900 : 850,
    });
  }
  return suggestions;
}

/** `sudo` / `env` 之类的前缀不改变后面真正要执行的命令。 */
const COMMAND_PREFIXES: ReadonlySet<string> = new Set([
  'sudo', 'doas', 'command', 'exec', 'nohup', 'time', 'builtin', 'env',
]);

/** 找到真正命令所在的下标：跳过环境变量赋值和 sudo 等包装命令。 */
function resolveCommandIndex(tokens: readonly string[]): number {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] ?? '';
    if (!token) return -1;
    if (COMMAND_PREFIXES.has(token) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index += 1;
      continue;
    }
    break;
  }
  const token = tokens[index];
  if (!token || token.startsWith('-')) return -1;
  return index;
}

/** 二级 / 三级子命令：`docker r`、`git remote a`、`kubectl get po`。 */
function subcommandSuggestions(
  request: CompletionRequest,
  context: CommandLineContext,
): CompletionSuggestion[] {
  const commandIndex = resolveCommandIndex(context.tokens);
  if (commandIndex < 0 || context.wordIndex <= commandIndex) return [];
  const command = commandBaseName(context.tokens[commandIndex] ?? '');
  const word = context.currentWord;
  // 选项补全不在本目录里维护，避免把 `--help` 之类误配成子命令。
  if (word.startsWith('-')) return [];

  const path: string[] = [];
  for (let index = commandIndex + 1; index < context.wordIndex; index += 1) {
    const token = context.tokens[index] ?? '';
    if (!token || token.startsWith('-')) return [];
    path.push(token);
  }

  return findSubcommands(command, path, word, request.language).map((node) => ({
    text: replaceCurrentWord(context.commandLine, context, node.name),
    displayText: node.name,
    description: node.description,
    source: 'subcommand',
    // 让位给真实历史命中（940 起），但仍排在常用命令和路径之前。
    score: 930,
  }));
}

function dedupe(suggestions: CompletionSuggestion[], limit: number): CompletionSuggestion[] {
  const best = new Map<string, CompletionSuggestion>();
  for (const suggestion of suggestions) {
    if (!suggestion.text.trim()) continue;
    const existing = best.get(suggestion.text);
    if (!existing) {
      best.set(suggestion.text, suggestion);
      continue;
    }
    const base = suggestion.score > existing.score ? suggestion : existing;
    const extra = base === suggestion ? existing : suggestion;
    // 历史命中与子命令同名时保留历史的排序位次，但补上子命令的作用说明。
    if (base.source === 'history' && extra.source === 'subcommand' && extra.description) {
      best.set(suggestion.text, {
        ...base,
        description: base.description ? `${extra.description} · ${base.description}` : extra.description,
      });
    } else {
      best.set(suggestion.text, base);
    }
  }
  return [...best.values()]
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      const leftDirectory = left.fileType === 'directory' ? 0 : 1;
      const rightDirectory = right.fileType === 'directory' ? 0 : 1;
      if (leftDirectory !== rightDirectory) return leftDirectory - rightDirectory;
      return left.displayText.localeCompare(right.displayText);
    })
    .slice(0, limit);
}

/**
 * 汇总所有补全数据源。路径补全依赖 SFTP 目录缓存：
 * 命中缓存时同步返回结果；未命中时返回 `pathQuery`，由调用方预读后再算一次。
 */
export function getCompletions(request: CompletionRequest): CompletionResult {
  const maxSuggestions = request.maxSuggestions ?? 50;
  const context = parseCommandLine(request.input);
  const suggestions: CompletionSuggestion[] = [
    ...historySuggestions(request, context),
    ...commandSuggestions(request, context),
    ...subcommandSuggestions(request, context),
    ...snippetSuggestions(request, context),
  ];

  let pathQuery: PathCompletionQuery | null = null;
  let pathReady = true;
  if (shouldCompletePath(context)) {
    pathQuery = resolvePathCompletionQuery(rawCurrentWord(context), request.cwd, request.home);
    if (pathQuery) {
      const cached = request.directories.get(pathQuery.directory);
      if (cached) {
        suggestions.push(...buildPathSuggestions(context, pathQuery, cached, pathCompletionTargetsDirectories(context)));
      } else {
        pathReady = false;
      }
    }
  }

  return { suggestions: dedupe(suggestions, maxSuggestions), pathQuery, pathReady };
}
