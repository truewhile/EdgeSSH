import { CommandHistoryStore, type CommandHistoryEntry } from './command-history';
import './command-history.css';

export interface CommandHistoryPanelOptions {
  container: HTMLElement;
  history: CommandHistoryStore;
  getHostKey(): string;
  localize(zh: string, en: string): string;
  /** 点击命令时填入 / 直接执行。 */
  onUse(command: string, execute: boolean): void;
  /** 命令预判开关（窄屏没有工具栏按钮时仍可切换）。 */
  isPredictionEnabled?(): boolean;
  setPredictionEnabled?(enabled: boolean): void;
  confirm?(message: string): boolean;
  formatHost?(hostKey: string): string;
}

const MAX_ROWS = 200;

function relativeTime(timestamp: number, now: number, language: 'zh-CN' | 'en'): string {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 45) return language === 'zh-CN' ? '刚刚' : 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return language === 'zh-CN' ? `${minutes} 分钟前` : `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return language === 'zh-CN' ? `${hours} 小时前` : `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return language === 'zh-CN' ? `${days} 天前` : `${days} d ago`;
  return new Date(timestamp).toLocaleDateString(language === 'zh-CN' ? 'zh-CN' : 'en-US');
}

/**
 * 「命令记录」侧栏：搜索、按主机过滤、单条删除 / 清空，点击填入或直接执行。
 * 所有命令文本都用 textContent 渲染，远端输出里的尖括号不会被当成 HTML。
 */
export class CommandHistoryPanel {
  private readonly root = document.createElement('div');
  private readonly search = document.createElement('input');
  private readonly searchLabel = document.createElement('span');
  private readonly scopeOnlyCurrentHost = document.createElement('input');
  private readonly predictionToggle = document.createElement('input');
  private readonly predictionLabel = document.createElement('span');
  private readonly list = document.createElement('div');
  private readonly status = document.createElement('div');
  private readonly clearButton = document.createElement('button');
  private readonly scopeLabel = document.createElement('span');
  private readonly unsubscribe: () => void;
  private readonly options: CommandHistoryPanelOptions;
  private visible = false;

  constructor(options: CommandHistoryPanelOptions) {
    this.options = options;
    this.root.className = 'command-history';
    this.search.type = 'search';
    this.search.autocomplete = 'off';
    this.search.spellcheck = false;
    this.search.className = 'command-history-search-input';

    const header = document.createElement('header');
    header.className = 'command-history-head';

    const searchWrap = document.createElement('label');
    searchWrap.className = 'command-history-search';
    this.searchLabel.className = 'sr-only';
    searchWrap.append(this.searchLabel, this.search);

    const scope = document.createElement('label');
    scope.className = 'command-history-scope';
    this.scopeOnlyCurrentHost.type = 'checkbox';
    this.scopeOnlyCurrentHost.checked = true;
    this.scopeOnlyCurrentHost.className = 'command-history-scope-input';
    this.scopeLabel.dataset.label = 'scope';
    scope.append(this.scopeOnlyCurrentHost, this.scopeLabel);

    const prediction = document.createElement('label');
    prediction.className = 'command-history-scope';
    this.predictionToggle.type = 'checkbox';
    this.predictionToggle.checked = this.options.isPredictionEnabled?.() ?? true;
    this.predictionToggle.className = 'command-history-scope-input';
    this.predictionLabel.dataset.label = 'prediction';
    prediction.append(this.predictionToggle, this.predictionLabel);

    this.clearButton.type = 'button';
    this.clearButton.className = 'command-history-clear';
    this.clearButton.dataset.label = 'clear';

    header.append(searchWrap, scope, prediction, this.clearButton);

    this.list.className = 'command-history-list';
    this.list.setAttribute('role', 'list');
    this.status.className = 'command-history-status';
    this.status.setAttribute('role', 'status');
    this.status.setAttribute('aria-live', 'polite');

    this.root.append(header, this.list, this.status);
    this.options.container.replaceChildren(this.root);

    this.search.addEventListener('input', () => this.render());
    this.scopeOnlyCurrentHost.addEventListener('change', () => this.render());
    this.predictionToggle.addEventListener('change', () => {
      this.options.setPredictionEnabled?.(this.predictionToggle.checked);
    });
    this.clearButton.addEventListener('click', () => this.clearHistory());
    this.root.addEventListener('click', (event) => this.handleClick(event));

    this.unsubscribe = this.options.history.subscribe(() => {
      if (this.visible) this.render();
    });
    this.setLanguage();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (visible) this.render();
  }

  setLanguage(): void {
    const localize = this.options.localize;
    this.search.placeholder = localize('搜索命令…', 'Search commands…');
    this.search.setAttribute('aria-label', localize('搜索命令', 'Search commands'));
    this.searchLabel.textContent = localize('搜索命令', 'Search commands');
    this.scopeLabel.textContent = localize('仅当前主机', 'Current host only');
    this.predictionLabel.textContent = localize('命令预判', 'Predict');
    this.predictionToggle.checked = this.options.isPredictionEnabled?.() ?? true;
    this.clearButton.textContent = localize('清空', 'Clear');
    this.clearButton.title = localize('清空命令记录', 'Clear command history');
    if (this.visible) this.render();
  }

  refresh(): void {
    if (this.visible) this.render();
  }

  destroy(): void {
    this.unsubscribe();
    this.root.remove();
  }

  private language(): 'zh-CN' | 'en' {
    return document.documentElement.lang === 'en' ? 'en' : 'zh-CN';
  }

  private currentHostKey(): string {
    return this.options.getHostKey() || 'default';
  }

  private visibleEntries(): CommandHistoryEntry[] {
    const query = this.search.value.trim().toLowerCase();
    const hostKey = this.scopeOnlyCurrentHost.checked ? this.currentHostKey() : undefined;
    return this.options.history
      .snapshot(hostKey)
      .filter((entry) => !query || entry.command.toLowerCase().includes(query))
      .slice(0, MAX_ROWS);
  }

  private render(): void {
    const entries = this.visibleEntries();
    const localize = this.options.localize;
    const now = Date.now();
    const showHost = !this.scopeOnlyCurrentHost.checked;
    this.list.replaceChildren();

    if (entries.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'command-history-empty';
      empty.textContent = this.search.value.trim()
        ? localize('没有匹配的命令。', 'No matching commands.')
        : localize('还没有命令记录。连接主机后执行的命令会自动出现在这里。', 'No command history yet. Commands run on a connected host appear here.');
      this.list.append(empty);
    } else {
      for (const entry of entries) this.list.append(this.row(entry, now, showHost));
    }

    const total = this.options.history.snapshot(
      this.scopeOnlyCurrentHost.checked ? this.currentHostKey() : undefined,
    ).length;
    this.status.textContent = `${localize(`共 ${total} 条`, `${total} total`)} · ${localize('点击命令填入终端', 'Click a command to fill the prompt')}`;
  }

  private row(entry: CommandHistoryEntry, now: number, showHost: boolean): HTMLElement {
    const localize = this.options.localize;
    const row = document.createElement('div');
    row.className = 'command-history-row';
    row.setAttribute('role', 'listitem');

    const command = document.createElement('button');
    command.type = 'button';
    command.className = 'command-history-command';
    command.dataset.action = 'insert';
    command.dataset.command = entry.command;
    command.dataset.hostKey = entry.hostKey;
    command.title = localize('填入当前提示符（不执行）', 'Fill the prompt without running');
    command.textContent = entry.command;

    const meta = document.createElement('span');
    meta.className = 'command-history-meta';
    const usage = document.createElement('span');
    usage.textContent = `${entry.frequency}×`;
    const time = document.createElement('span');
    time.textContent = relativeTime(entry.lastUsedAt, now, this.language());
    meta.append(usage, time);
    if (showHost) {
      const host = document.createElement('span');
      host.className = 'command-history-host';
      host.textContent = this.options.formatHost?.(entry.hostKey) ?? entry.hostKey;
      meta.append(host);
    }

    const run = document.createElement('button');
    run.type = 'button';
    run.className = 'command-history-action';
    run.dataset.action = 'run';
    run.dataset.command = entry.command;
    run.dataset.hostKey = entry.hostKey;
    run.textContent = localize('执行', 'Run');

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'command-history-action is-danger';
    remove.dataset.action = 'remove';
    remove.dataset.command = entry.command;
    remove.dataset.hostKey = entry.hostKey;
    remove.setAttribute('aria-label', localize('删除这条记录', 'Delete this record'));
    remove.title = localize('删除这条记录', 'Delete this record');
    remove.textContent = '×';

    row.append(command, meta, run, remove);
    return row;
  }

  private handleClick(event: MouseEvent): void {
    const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    const command = target.dataset.command ?? '';
    const hostKey = target.dataset.hostKey ?? this.currentHostKey();
    if (action === 'remove') {
      this.options.history.remove(command, hostKey);
      return;
    }
    if (action === 'run') {
      this.options.onUse(command, true);
      return;
    }
    if (action === 'insert') {
      this.options.onUse(command, false);
    }
  }

  private clearHistory(): void {
    const localize = this.options.localize;
    const scope = this.scopeOnlyCurrentHost.checked
      ? localize('当前主机的命令记录', 'this host’s command history')
      : localize('全部主机的命令记录', 'command history for all hosts');
    const confirm = this.options.confirm ?? ((message: string) => window.confirm(message));
    if (!confirm(localize(`确定清空${scope}？`, `Clear ${scope}?`))) return;
    this.options.history.clear(this.scopeOnlyCurrentHost.checked ? this.currentHostKey() : undefined);
  }
}
