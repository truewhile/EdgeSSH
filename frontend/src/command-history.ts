/**
 * 每个主机独立的命令历史，供终端命令预判和「命令记录」侧栏共用。
 *
 * 排序规则与 Netcatty 一致：命中次数 × 时间衰减。衰减按 24 小时半衰期计算，
 * 因此最近常用但只敲过一两次的命令也能排在很早以前的高频命令前面。
 */

export interface CommandHistoryEntry {
  command: string;
  /** user@host:port，与连接表单使用的历史键一致。 */
  hostKey: string;
  frequency: number;
  lastUsedAt: number;
  createdAt: number;
}

export interface CommandHistoryQueryOptions {
  hostKey?: string;
  limit?: number;
}

export interface CommandHistoryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const COMMAND_HISTORY_STORAGE_KEY = 'workers-webssh.command-history.v1';

const STORE_VERSION = 1;
const MAX_COMMAND_LENGTH = 1000;
const MAX_GLOBAL_ENTRIES = 8000;
const MAX_HOST_ENTRIES = 2000;
const SAVE_DEBOUNCE_MS = 300;
/** 24 小时半衰期。 */
const RECENCY_HALF_LIFE_HOURS = 24;

interface SerializedStore {
  version: number;
  entries: CommandHistoryEntry[];
}

export function defaultCommandHistoryStorage(): CommandHistoryStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** 去掉首尾空白并拒绝多行 / 超长内容；多行命令不属于提示符输入。 */
export function normalizeCommand(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > MAX_COMMAND_LENGTH) return null;
  if (/[\r\n]/.test(trimmed)) return null;
  return trimmed;
}

/**
 * 单条历史的排序分值。`now` 由调用方在查询开始时取一次，避免排序过程中
 * 反复读取时钟导致同一批结果的分值不一致。
 */
export function scoreCommandEntry(entry: CommandHistoryEntry, now: number): number {
  const ageHours = Math.max(0, now - entry.lastUsedAt) / 3_600_000;
  const recency = Math.pow(0.5, ageHours / RECENCY_HALF_LIFE_HOURS);
  return entry.frequency * recency;
}

function isEntry(value: unknown): value is CommandHistoryEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<CommandHistoryEntry>;
  return typeof entry.command === 'string'
    && typeof entry.hostKey === 'string'
    && typeof entry.frequency === 'number'
    && Number.isFinite(entry.frequency)
    && typeof entry.lastUsedAt === 'number'
    && Number.isFinite(entry.lastUsedAt)
    && typeof entry.createdAt === 'number'
    && Number.isFinite(entry.createdAt);
}

/**
 * 模糊匹配分值：按顺序命中即可，连续命中和词首命中加分。
 * 返回 0 表示没有匹配。
 */
export function fuzzyMatchScore(query: string, target: string): number {
  if (!query) return 0;
  if (query.length > target.length) return 0;
  const lowerQuery = query.toLowerCase();
  const lowerTarget = target.toLowerCase();

  let score = 0;
  let searchFrom = 0;
  let previousIndex = -2;
  for (let index = 0; index < lowerQuery.length; index += 1) {
    const found = lowerTarget.indexOf(lowerQuery[index], searchFrom);
    if (found < 0) return 0;
    if (found === 0) score += 10;
    if (found === previousIndex + 1) score += 5;
    if (found === 0 || ' /-_'.includes(lowerTarget[found - 1] ?? '')) score += 3;
    score += 1;
    previousIndex = found;
    searchFrom = found + 1;
  }
  return score;
}

function hostEntries(entries: CommandHistoryEntry[], hostKey: string): CommandHistoryEntry[] {
  return entries.filter((entry) => entry.hostKey === hostKey);
}

/** 按分值淘汰，而不是按写入顺序，避免时间久但常用的命令被误删。 */
function trimTo(entries: CommandHistoryEntry[], limit: number, now: number): CommandHistoryEntry[] {
  if (entries.length <= limit) return entries;
  return [...entries]
    .sort((left, right) => scoreCommandEntry(right, now) - scoreCommandEntry(left, now))
    .slice(0, limit);
}

export class CommandHistoryStore {
  private entries: CommandHistoryEntry[] = [];
  private loaded = false;
  private listeners = new Set<() => void>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly storage: CommandHistoryStorage | null;
  private readonly now: () => number;

  constructor(
    storage: CommandHistoryStorage | null = defaultCommandHistoryStorage(),
    now: () => number = Date.now,
  ) {
    this.storage = storage;
    this.now = now;
  }

  get size(): number {
    this.load();
    return this.entries.length;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** 当前内存快照（只读用途），用于侧栏一次渲染。 */
  snapshot(hostKey?: string): CommandHistoryEntry[] {
    this.load();
    const now = this.now();
    const entries = hostKey ? hostEntries(this.entries, hostKey) : this.entries;
    return [...entries].sort((left, right) => scoreCommandEntry(right, now) - scoreCommandEntry(left, now));
  }

  record(command: string, hostKey: string): CommandHistoryEntry | null {
    const normalized = normalizeCommand(command);
    if (!normalized || !hostKey) return null;
    this.load();

    const now = this.now();
    const existing = this.entries.find((entry) => entry.command === normalized && entry.hostKey === hostKey);
    let entry: CommandHistoryEntry;
    if (existing) {
      existing.frequency += 1;
      existing.lastUsedAt = now;
      entry = existing;
    } else {
      entry = { command: normalized, hostKey, frequency: 1, lastUsedAt: now, createdAt: now };
      this.entries.push(entry);
    }

    this.entries = trimTo(this.entries, MAX_GLOBAL_ENTRIES, now);
    const sameHost = hostEntries(this.entries, hostKey);
    if (sameHost.length > MAX_HOST_ENTRIES) {
      const keep = new Set(trimTo(sameHost, MAX_HOST_ENTRIES, now));
      this.entries = this.entries.filter((item) => item.hostKey !== hostKey || keep.has(item));
    }

    this.scheduleSave();
    this.notify();
    return entry;
  }

  /** 前缀查询，按分值降序；不会返回与输入完全相同的命令。 */
  query(prefix: string, options: CommandHistoryQueryOptions = {}): CommandHistoryEntry[] {
    const { hostKey, limit = 20 } = options;
    if (limit <= 0) return [];
    this.load();
    const now = this.now();
    const lowerPrefix = prefix.toLowerCase();
    const matches: { entry: CommandHistoryEntry; score: number }[] = [];
    for (const entry of this.entries) {
      if (hostKey && entry.hostKey !== hostKey) continue;
      if (entry.command === prefix) continue;
      if (!entry.command.toLowerCase().startsWith(lowerPrefix)) continue;
      matches.push({ entry, score: scoreCommandEntry(entry, now) });
    }
    return matches
      .sort((left, right) => right.score - left.score)
      .slice(0, limit)
      .map(({ entry }) => entry);
  }

  /** 顺序模糊查询，作为前缀匹配结果不足时的兜底。 */
  fuzzy(queryText: string, options: CommandHistoryQueryOptions = {}): CommandHistoryEntry[] {
    const { hostKey, limit = 10 } = options;
    if (limit <= 0 || !queryText) return [];
    this.load();
    const now = this.now();
    const matches: { entry: CommandHistoryEntry; score: number }[] = [];
    for (const entry of this.entries) {
      if (hostKey && entry.hostKey !== hostKey) continue;
      if (entry.command === queryText) continue;
      const fuzzyScore = fuzzyMatchScore(queryText, entry.command);
      if (fuzzyScore <= 0) continue;
      matches.push({ entry, score: fuzzyScore * scoreCommandEntry(entry, now) });
    }
    return matches
      .sort((left, right) => right.score - left.score)
      .slice(0, limit)
      .map(({ entry }) => entry);
  }

  recent(hostKey: string, limit = 20): CommandHistoryEntry[] {
    this.load();
    return hostEntries(this.entries, hostKey)
      .sort((left, right) => right.lastUsedAt - left.lastUsedAt)
      .slice(0, Math.max(0, limit));
  }

  remove(command: string, hostKey: string): boolean {
    this.load();
    const normalized = normalizeCommand(command);
    if (!normalized) return false;
    const next = this.entries.filter((entry) => entry.command !== normalized || entry.hostKey !== hostKey);
    if (next.length === this.entries.length) return false;
    this.entries = next;
    this.flush();
    this.notify();
    return true;
  }

  clear(hostKey?: string): void {
    this.load();
    this.entries = hostKey ? this.entries.filter((entry) => entry.hostKey !== hostKey) : [];
    this.flush();
    this.notify();
  }

  /** 立即落盘；测试与页面卸载前使用。 */
  flush(): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.storage) return;
    const payload: SerializedStore = { version: STORE_VERSION, entries: this.entries };
    try {
      this.storage.setItem(COMMAND_HISTORY_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // 配额不足：按分值保留一半后重试一次；仍失败则本次会话内继续可用。
      const now = this.now();
      this.entries = trimTo(this.entries, Math.floor(MAX_GLOBAL_ENTRIES / 2), now);
      try {
        this.storage.setItem(COMMAND_HISTORY_STORAGE_KEY, JSON.stringify({ version: STORE_VERSION, entries: this.entries }));
      } catch {
        // 忽略：无法写入存储时内存中的历史仍然工作。
      }
    }
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.storage) return;
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(COMMAND_HISTORY_STORAGE_KEY);
    } catch {
      return;
    }
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Partial<SerializedStore> | null;
      if (!parsed || !Array.isArray(parsed.entries)) return;
      const seen = new Set<string>();
      const entries: CommandHistoryEntry[] = [];
      for (const value of parsed.entries) {
        if (!isEntry(value)) continue;
        const normalized = normalizeCommand(value.command);
        if (!normalized || !value.hostKey) continue;
        const dedupeKey = `${value.hostKey}\u0000${normalized}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        entries.push({ ...value, command: normalized });
      }
      const now = this.now();
      this.entries = trimTo(entries, MAX_GLOBAL_ENTRIES, now);
    } catch {
      // 损坏的条目按空历史处理，避免页面启动即报错。
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer !== null) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, SAVE_DEBOUNCE_MS);
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

/** 页面级单例；多个面板共享同一份内存与持久化。 */
export const commandHistory = new CommandHistoryStore();
