/**
 * 目录模型与预读缓存。
 *
 * 终端本身只知道「远端 Shell 现在在哪」，而 SFTP 通道可以按绝对路径列目录。
 * 这里负责把提示符 / OSC 7 / `cd` 命令里的路径统一成绝对路径，并缓存目录项，
 * 让命令预判里的路径补全在 SFTP 往返完成前就能出结果。
 */

export type DirectoryEntryType = 'file' | 'directory' | 'symlink' | 'other';

export interface DirectoryEntry {
  name: string;
  type: DirectoryEntryType;
}

export interface DirectoryListingProvider {
  list(path: string): Promise<DirectoryEntry[]>;
}

export interface PathCompletionQuery {
  /** 需要列出的绝对目录。 */
  directory: string;
  /** 目录项名称需要匹配的前缀。 */
  prefix: string;
  /** 命令里位于补全名称之前的原始文本（含 `~/`、`/var/`）。 */
  pathPrefix: string;
  /** 原始单词使用的引号，没有则为空。 */
  quote: string;
}

export interface DirectoryChange {
  cwd: string | null;
  previousCwd: string | null;
  /** true 表示无法确定新目录，调用方应暂停相对路径补全。 */
  uncertain: boolean;
}

/** 规范化 POSIX 路径；无效输入返回 null。 */
export function normalizePosixPath(input: string): string | null {
  if (!input || input.includes('\0')) return null;
  const hasLeadingSlash = input.startsWith('/');
  const segments: string[] = [];
  for (const part of input.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') segments.pop();
      else if (!hasLeadingSlash) segments.push('..');
      continue;
    }
    segments.push(part);
  }
  if (hasLeadingSlash) return `/${segments.join('/')}`.replace(/\/+$/, '') || '/';
  return segments.join('/') || '.';
}

export function joinPosixPath(base: string, relative: string): string | null {
  const joined = `${base.replace(/\/+$/, '')}/${relative.replace(/^\/+/, '')}`;
  return normalizePosixPath(joined);
}

export function directoryOf(path: string): string {
  if (!path.startsWith('/')) return '.';
  const index = path.lastIndexOf('/');
  return index <= 0 ? '/' : path.slice(0, index);
}

function stripQuotes(value: string): string {
  let result = value;
  if (result.startsWith('"') || result.startsWith("'")) result = result.slice(1);
  if (result.endsWith('"') || result.endsWith("'")) result = result.slice(0, -1);
  return result;
}

/** 去掉 Shell 转义（`my\ dir` → `my dir`）。 */
function decodeEscapes(value: string): string {
  let result = '';
  let escaped = false;
  for (const char of value) {
    if (escaped) {
      result += char;
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    result += char;
  }
  return escaped ? `${result}\\` : result;
}

/**
 * 把一个路径 token 解析成绝对路径。`~` 只有在已知 home 时才能解析。
 */
export function resolvePathToken(token: string, cwd: string | null, home: string | null): string | null {
  const value = decodeEscapes(stripQuotes(token.trim()));
  if (!value) return cwd;
  if (value === '~') return home;
  if (value.startsWith('~/')) {
    if (!home) return null;
    return joinPosixPath(home, value.slice(2));
  }
  if (value.startsWith('/')) return normalizePosixPath(value);
  if (!cwd) return null;
  return joinPosixPath(cwd, value);
}

/**
 * 根据当前单词推导出「列哪个目录、匹配什么前缀」。
 * 返回的 `pathPrefix` 保留用户已经键入的原始片段，补全时直接拼接。
 */
export function resolvePathCompletionQuery(
  currentWord: string,
  cwd: string | null,
  home: string | null,
): PathCompletionQuery | null {
  const quote = currentWord.startsWith('"') || currentWord.startsWith("'") ? currentWord[0] : '';
  const unquoted = stripQuotes(currentWord);
  const slashIndex = unquoted.lastIndexOf('/');

  if (slashIndex < 0) {
    if (!cwd) return null;
    return { directory: cwd, prefix: decodeEscapes(unquoted), pathPrefix: quote, quote };
  }

  const directoryPart = unquoted.slice(0, slashIndex + 1);
  const prefix = decodeEscapes(unquoted.slice(slashIndex + 1));
  const directory = resolvePathToken(directoryPart, cwd, home);
  if (!directory) return null;
  return { directory, prefix, pathPrefix: quote + directoryPart, quote };
}

function splitShellWords(line: string): string[] {
  const words: string[] = [];
  let current = '';
  let quote = '';
  let escaped = false;
  for (const char of line) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = '';
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        words.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (current) words.push(current);
  return words;
}

/** 无法在单行内安全推断目录的复合命令。 */
const COMPOUND_COMMAND = /(?:&&|\|\||;|\||&>|>|<)/;

/**
 * 从一条已执行的命令推断 Shell 的新目录。
 * 只处理 `cd` / `pushd`；其它命令返回 null，表示目录不变。
 * 复合命令、`popd`、`cd ~other` 这类无法可靠推断的情况标记为 uncertain。
 */
export function parseDirectoryCommand(
  line: string,
  options: { cwd: string | null; home: string | null; previousCwd?: string | null },
): DirectoryChange | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const words = splitShellWords(trimmed);
  if (words.length === 0) return null;
  const command = words[0];
  if (command !== 'cd' && command !== 'pushd' && command !== 'popd') return null;

  const uncertainChange: DirectoryChange = { cwd: null, previousCwd: options.cwd, uncertain: true };
  if (COMPOUND_COMMAND.test(trimmed)) return uncertainChange;
  if (command === 'popd') return uncertainChange;

  const args = words.slice(1).filter((word) => word !== '--');
  const { cwd, home, previousCwd = null } = options;

  if (args.length === 1 && args[0] === '-') {
    return previousCwd
      ? { cwd: previousCwd, previousCwd: cwd, uncertain: false }
      : uncertainChange;
  }
  const target = args.find((word) => !word.startsWith('-'));
  if (command === 'pushd' && !target) return uncertainChange;
  if (!target) {
    return home
      ? { cwd: home, previousCwd: cwd, uncertain: false }
      : uncertainChange;
  }
  if (target === '-') {
    return previousCwd
      ? { cwd: previousCwd, previousCwd: cwd, uncertain: false }
      : uncertainChange;
  }
  if (target.startsWith('~') && target !== '~' && !target.startsWith('~/')) return uncertainChange;

  const resolved = resolvePathToken(target, cwd, home);
  return resolved
    ? { cwd: resolved, previousCwd: cwd, uncertain: false }
    : uncertainChange;
}

/** 解析 OSC 7 的 `file://host/path` 负载。 */
export function cwdFromOsc7(payload: string): string | null {
  const trimmed = payload.trim();
  if (!trimmed) return null;
  let path = trimmed;
  if (trimmed.startsWith('file://')) {
    const rest = trimmed.slice('file://'.length);
    const slash = rest.indexOf('/');
    if (slash < 0) return null;
    path = rest.slice(slash);
  }
  if (!path.startsWith('/')) return null;
  try {
    path = decodeURIComponent(path);
  } catch {
    // 保留原始编码，交给 SFTP 去报错。
  }
  return normalizePosixPath(path);
}

/**
 * 从常见 PS1 里提取当前目录，例如：
 * `root@host:/var/www#`、`user@host:~/proj$`、`[root@host ~]#`、`~/proj $`
 * 找不到可信路径时返回 null。
 */
export function cwdFromPrompt(promptText: string, home: string | null): string | null {
  const body = promptText
    .trimEnd()
    .replace(/[$#%>❯❮➜➤⟩»›]+$/, '')
    .replace(/[\])}\s]+$/, '');
  const match = /(?:^|[\s:(\[])(~(?:\/[^\s:()[\]]*)?|\/(?:[^\s:()[\]]+))$/.exec(body);
  if (!match) return null;
  const token = match[1];
  if (token === '~') return home;
  if (token.startsWith('~/')) {
    if (!home) return null;
    return joinPosixPath(home, token.slice(2));
  }
  return normalizePosixPath(token);
}

interface CacheEntry {
  entries: DirectoryEntry[];
  timestamp: number;
}

export interface DirectoryCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

/**
 * 目录预读缓存：同一目录在 TTL 内只请求一次，并发请求共享同一个 Promise。
 * 预读失败不缓存空结果，避免远端目录暂时不可读时把补全永久锁死。
 */
export class DirectoryCache {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<DirectoryEntry[]>>();
  private readonly provider: DirectoryListingProvider;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(provider: DirectoryListingProvider, options: DirectoryCacheOptions = {}) {
    this.provider = provider;
    this.ttlMs = options.ttlMs ?? 10_000;
    this.maxEntries = options.maxEntries ?? 60;
    this.now = options.now ?? Date.now;
  }

  /** 只返回仍然新鲜的缓存；用于同步渲染首屏补全。 */
  get(path: string): DirectoryEntry[] | null {
    const entry = this.cache.get(path);
    if (!entry) return null;
    if (this.now() - entry.timestamp > this.ttlMs) {
      this.cache.delete(path);
      return null;
    }
    return entry.entries;
  }

  /** 已有缓存（即使过期）也返回，供 UI 先渲染再刷新。 */
  peek(path: string): DirectoryEntry[] | null {
    return this.cache.get(path)?.entries ?? null;
  }

  has(path: string): boolean {
    return this.get(path) !== null;
  }

  prefetch(path: string, force = false): Promise<DirectoryEntry[]> {
    const cached = force ? null : this.get(path);
    if (cached) return Promise.resolve(cached);
    const pending = this.inFlight.get(path);
    if (pending) return pending;

    const request = (async () => {
      try {
        const entries = await this.provider.list(path);
        this.cache.set(path, { entries, timestamp: this.now() });
        this.evict();
        return entries;
      } catch {
        return [];
      } finally {
        this.inFlight.delete(path);
      }
    })();
    this.inFlight.set(path, request);
    return request;
  }

  /** 预读一组目录，忽略单个失败。 */
  prefetchAll(paths: readonly string[]): void {
    for (const path of new Set(paths)) void this.prefetch(path);
  }

  invalidate(path?: string): void {
    if (path === undefined) this.cache.clear();
    else this.cache.delete(path);
  }

  clear(): void {
    this.cache.clear();
    this.inFlight.clear();
  }

  private evict(): void {
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}
