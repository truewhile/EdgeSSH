import type { IDisposable, Terminal } from '@xterm/xterm';
import type { CommandHistoryStore } from './command-history.ts';
import { getCompletions, type CompletionSuggestion, type SuggestionSource } from './terminal-completion.ts';
import { invalidateTerminalCellSize, terminalCellSize } from './terminal-cells.ts';
import {
  cwdFromPrompt,
  parseDirectoryCommand,
  type DirectoryCache,
} from './terminal-directory.ts';
import { detectPrompt, currentLineText, isNonPromptLine, resolveTrackedInput, TypedLineTracker, type PromptState } from './terminal-prompt.ts';
import './terminal-autocomplete.css';

export interface AutocompleteSnippet {
  name: string;
  command: string;
}

export interface TerminalAutocompleteOptions {
  terminal: Terminal;
  send(data: string): void;
  isConnected(): boolean;
  getLanguage(): 'zh-CN' | 'en';
  getHostKey(): string;
  history: CommandHistoryStore;
  directories: DirectoryCache;
  getHome(): string | null;
  getSnippets(): readonly AutocompleteSnippet[];
}

export interface TerminalAutocompleteController {
  setConnected(connected: boolean): void;
  setHome(home: string | null): void;
  resetSession(): void;
  getCwd(): string | null;
  setCwd(cwd: string | null): void;
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  /** 记录从命令编辑器 / 命令记录侧栏直接发送的命令。 */
  recordCommand(command: string): void;
  refreshLanguage(): void;
  dispose(): void;
}

const ENABLED_STORAGE_KEY = 'workers-webssh.terminal-autocomplete';
const MIN_INPUT_LENGTH = 1;
const QUERY_DEBOUNCE_MS = 70;
const PROMPT_CHECK_DEBOUNCE_MS = 80;
/** 远端回显停止后，再比对一次「按键缓冲区」和终端真实行。 */
const RECONCILE_DEBOUNCE_MS = 260;
const MAX_VISIBLE_ITEMS = 50;

/** 候选左侧的小徽标：区分命令、子命令、历史、路径和片段。 */
const SOURCE_BADGES: Record<SuggestionSource, string> = {
  command: 'C',
  subcommand: 'S',
  history: 'H',
  path: '/',
  snippet: '★',
};

function readEnabledPreference(): boolean {
  try {
    return localStorage.getItem(ENABLED_STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
}

/**
 * 终端命令预判：历史/常用命令/片段/路径补全，光标处的灰色内联提示 + 候选弹窗。
 *
 * 只在「确认位于 Shell 提示符、且当前行不是密码提示」时工作；接受候选时只
 * 发送尚未回显的尾部，因此不会重复输入，也不需要重写远端命令行。
 */
export function createTerminalAutocomplete(options: TerminalAutocompleteOptions): TerminalAutocompleteController {
  const { terminal } = options;
  const tracker = new TypedLineTracker();
  const disposables: IDisposable[] = [];

  let connected = false;
  let enabled = readEnabledPreference();
  let home = options.getHome();
  let cwd: string | null = null;
  /** Shell 的 OLDPWD，用于解析 `cd -`。 */
  let previousCwd: string | null = null;
  let lastPrompt: PromptState = { isAtPrompt: false, promptText: '', userInput: '', sensitive: false };
  /**
   * 当前输入是不是在 Shell 提示符上。只有「确认是提示符」才切回 shell；
   * 分页器 / REPL / 密码提示会切到 program，避免把里面的输入记进命令历史。
   * 远端回显慢时，输出行不构成 program 证据，所以保持 shell 不丢命令。
   */
  let shellMode: 'shell' | 'program' = 'program';
  let suggestions: CompletionSuggestion[] = [];
  let selectedIndex = -1;
  let ghostSuggestion: CompletionSuggestion | null = null;
  let input = '';
  /** 最近一次计算候选所用的输入；远端重绘后用来判断是否需要重算。 */
  let renderedInput = '';
  let queryTimer: ReturnType<typeof setTimeout> | null = null;
  let promptTimer: ReturnType<typeof setTimeout> | null = null;
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  let pathRequestToken = 0;
  let requestedDirectory: string | null = null;
  let disposed = false;

  const screen = terminal.element?.querySelector<HTMLElement>('.xterm-screen') ?? terminal.element;
  if (!screen) throw new Error('Open the terminal before installing autocomplete');

  const layer = document.createElement('div');
  layer.className = 'terminal-autocomplete-layer';
  const ghost = document.createElement('span');
  ghost.className = 'terminal-autocomplete-ghost';
  ghost.hidden = true;
  ghost.setAttribute('aria-hidden', 'true');
  const popup = document.createElement('div');
  popup.className = 'terminal-autocomplete-popup';
  popup.hidden = true;
  popup.setAttribute('role', 'listbox');
  popup.setAttribute('aria-label', options.getLanguage() === 'zh-CN' ? '命令补全' : 'Command completions');
  layer.append(ghost, popup);
  screen.append(layer);

  function promptInput(prompt: PromptState, optimistic: boolean): string {
    return resolveTrackedInput(tracker.value, tracker.isReliable, prompt.userInput, optimistic);
  }

  function hideSuggestions(): void {
    suggestions = [];
    selectedIndex = -1;
    ghostSuggestion = null;
    ghost.hidden = true;
    ghost.textContent = '';
    popup.hidden = true;
    popup.replaceChildren();
  }

  function positionOverlay(): void {
    if (!connected) return;
    const cell = terminalCellSize(terminal);
    const buffer = terminal.buffer.active;
    const left = buffer.cursorX * cell.width;
    const top = buffer.cursorY * cell.height;

    if (!ghost.hidden) {
      ghost.style.left = `${left}px`;
      ghost.style.top = `${top}px`;
      ghost.style.lineHeight = `${cell.height}px`;
      ghost.style.fontSize = `${terminal.options.fontSize ?? 13}px`;
      ghost.style.fontFamily = terminal.options.fontFamily || 'monospace';
    }
    if (!popup.hidden) {
      const screenWidth = screen?.clientWidth ?? 0;
      const screenHeight = screen?.clientHeight ?? 0;
      const screenHeightPx = screenHeight || terminal.rows * cell.height;
      popup.style.maxHeight = `${Math.min(Math.max(cell.height * 12, 220), Math.max(cell.height * 3, screenHeightPx - cell.height * 3))}px`;
      const width = Math.min(480, Math.max(300, (screenWidth || terminal.cols * cell.width) - 16));
      popup.style.width = `${width}px`;
      popup.style.left = `${Math.max(0, Math.min(left, (screenWidth || width) - width - 4))}px`;
      const popupHeight = popup.offsetHeight || cell.height * 6;
      const below = top + cell.height;
      const above = top - popupHeight;
      const preferred = below + popupHeight <= (screenHeight || terminal.rows * cell.height)
        ? below
        : Math.max(0, above);
      popup.style.top = `${preferred}px`;
    }
  }

  function renderPopup(): void {
    // 单个候选通常只靠灰色行内提示；但命令 / 子命令的说明本身就是信息，
    // 单独一条时也弹出来，避免用户看不到它是干什么的。
    const singleDescribed = suggestions.length === 1
      && (suggestions[0]?.source === 'command' || suggestions[0]?.source === 'subcommand');
    if (!enabled || !connected || input.length < MIN_INPUT_LENGTH
      || (!singleDescribed && suggestions.length < 2)) {
      popup.hidden = true;
      popup.replaceChildren();
      return;
    }
    popup.replaceChildren();

    // 让所有说明对齐在同一列：按最长候选名估算宽度，再交给 CSS 变量。
    let longestName = 0;
    for (const suggestion of suggestions) {
      longestName = Math.max(longestName, suggestion.displayText.length);
    }
    const nameWidth = Math.min(260, Math.max(72, longestName * 7.6 + 14));
    popup.style.setProperty('--terminal-autocomplete-name-width', `${Math.round(nameWidth)}px`);

    suggestions.forEach((suggestion, index) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'terminal-autocomplete-item';
      row.dataset.index = String(index);
      row.dataset.source = suggestion.source;
      // 完整命令行在悬停时可见：候选只显示子命令本身，避免长命令挤掉说明。
      row.title = suggestion.text;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(index === selectedIndex));
      row.classList.toggle('is-selected', index === selectedIndex);

      const badge = document.createElement('span');
      badge.className = 'terminal-autocomplete-item-badge';
      badge.dataset.source = suggestion.source;
      badge.textContent = SOURCE_BADGES[suggestion.source];
      badge.setAttribute('aria-hidden', 'true');
      row.append(badge);

      const text = document.createElement('span');
      text.className = 'terminal-autocomplete-item-text';
      text.textContent = suggestion.displayText;
      row.append(text);

      if (suggestion.description) {
        const meta = document.createElement('span');
        meta.className = 'terminal-autocomplete-item-meta';
        meta.textContent = suggestion.description;
        row.append(meta);
      }
      popup.append(row);
    });
    popup.hidden = false;
    positionOverlay();
    if (selectedIndex >= 0) {
      popup.children[selectedIndex]?.scrollIntoView({ block: 'nearest' });
    }
  }

  function renderGhost(): void {
    if (!enabled || !connected || !ghostSuggestion || !ghostSuggestion.text.startsWith(input)) {
      ghost.hidden = true;
      ghost.textContent = '';
      return;
    }
    const tail = ghostSuggestion.text.slice(input.length);
    if (!tail) {
      ghost.hidden = true;
      ghost.textContent = '';
      return;
    }
    ghost.textContent = tail;
    ghost.hidden = false;
    positionOverlay();
  }

  function computeSuggestions(allowPrefetch: boolean, optimistic = true): void {
    if (disposed) return;
    if (!enabled || !connected) {
      hideSuggestions();
      return;
    }
    if (terminal.buffer.active.type !== 'normal') {
      hideSuggestions();
      return;
    }
    lastPrompt = detectPrompt(terminal);
    if (lastPrompt.sensitive || !lastPrompt.isAtPrompt) {
      renderedInput = '';
      hideSuggestions();
      return;
    }
    const current = promptInput(lastPrompt, optimistic);
    renderedInput = current;
    if (current.length < MIN_INPUT_LENGTH || !current.trim()) {
      hideSuggestions();
      return;
    }

    const result = getCompletions({
      input: current,
      hostKey: options.getHostKey() || 'default',
      history: options.history,
      snippets: options.getSnippets(),
      cwd,
      home,
      directories: options.directories,
      language: options.getLanguage(),
      maxSuggestions: MAX_VISIBLE_ITEMS,
    });

    if (!result.pathReady && result.pathQuery && allowPrefetch) {
      const directory = result.pathQuery.directory;
      if (directory !== requestedDirectory) {
        requestedDirectory = directory;
        const token = ++pathRequestToken;
        void options.directories.prefetch(directory).then(() => {
          if (!disposed && connected && token === pathRequestToken) computeSuggestions(false);
        });
      }
    }

    input = current;
    // 完全相同的命令不必再提示；非前缀候选（模糊匹配）会整行替换后接受。
    suggestions = result.suggestions.filter((suggestion) => suggestion.text !== current);
    selectedIndex = -1;
    ghostSuggestion = suggestions.find((suggestion) => suggestion.text.startsWith(current)) ?? null;
    renderGhost();
    renderPopup();
  }

  function scheduleSuggestions(delay = QUERY_DEBOUNCE_MS): void {
    if (queryTimer !== null) clearTimeout(queryTimer);
    queryTimer = setTimeout(() => {
      queryTimer = null;
      computeSuggestions(true);
    }, delay);
  }

  /**
   * 远端输出停下后对账：以终端里的真实行为准，修正会与工具栏方向键、Tab 补全、
   * 历史召回脱节的按键缓冲区，并重算仍显示在屏上的候选。
   */
  function reconcileInput(): void {
    if (disposed || !connected) return;
    if (terminal.buffer.active.type !== 'normal') {
      hideSuggestions();
      return;
    }
    const prompt = detectPrompt(terminal);
    lastPrompt = prompt;
    if (prompt.sensitive || !prompt.isAtPrompt) {
      renderedInput = '';
      hideSuggestions();
      return;
    }
    // 输出已经停止，终端里的行就是远端真实输入；按键缓冲区只可能多记或记错。
    if (tracker.value !== prompt.userInput) tracker.adopt(prompt.userInput);
    if (prompt.userInput !== renderedInput) {
      if (queryTimer !== null) {
        clearTimeout(queryTimer);
        queryTimer = null;
      }
      computeSuggestions(false, false);
    }
  }

  function scheduleReconcile(): void {
    if (reconcileTimer !== null) clearTimeout(reconcileTimer);
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null;
      reconcileInput();
    }, RECONCILE_DEBOUNCE_MS);
  }

  function checkPromptAndDirectory(): void {
    if (disposed || !connected) return;
    if (terminal.buffer.active.type !== 'normal') {
      hideSuggestions();
      return;
    }
    lastPrompt = detectPrompt(terminal);
    refreshShellMode(lastPrompt);
    if (lastPrompt.sensitive) hideSuggestions();
    // cd 推断已经给出目录时优先等提示符刷新；提示符里能解析出路径时它就是最新事实。
    if (lastPrompt.isAtPrompt && lastPrompt.userInput === '' && tracker.value === '') {
      const derived = cwdFromPrompt(lastPrompt.promptText, home);
      if (derived && derived !== cwd) applyCwd(derived);
    }
  }

  /**
   * 只有明确的提示符才切回 shell；密码提示、分页器、REPL 切到 program。
   * 普通输出行（例如命令结果）不构成 program 证据，否则快速连续输入时会漏记命令。
   */
  function refreshShellMode(prompt: PromptState): void {
    if (terminal.buffer.active.type !== 'normal') {
      shellMode = 'program';
      return;
    }
    if (prompt.sensitive) {
      shellMode = 'program';
      return;
    }
    if (prompt.isAtPrompt) {
      shellMode = 'shell';
      return;
    }
    if (isNonPromptLine(currentLineText(terminal))) shellMode = 'program';
  }

  function schedulePromptCheck(): void {
    if (promptTimer !== null) return;
    promptTimer = setTimeout(() => {
      promptTimer = null;
      checkPromptAndDirectory();
    }, PROMPT_CHECK_DEBOUNCE_MS);
  }

  function applyCwd(next: string | null): void {
    if (next === cwd) return;
    cwd = next;
    requestedDirectory = null;
    pathRequestToken += 1;
    if (cwd) void options.directories.prefetch(cwd);
  }

  function executeDirectoryChange(command: string): void {
    const change = parseDirectoryCommand(command, { cwd, home, previousCwd });
    if (!change) return;
    if (change.uncertain) {
      applyCwd(null);
      previousCwd = null;
      return;
    }
    previousCwd = cwd;
    applyCwd(change.cwd);
  }

  function recordExecutedCommand(command: string): void {
    const trimmed = command.trim();
    if (!trimmed || shellMode !== 'shell') return;
    if (terminal.buffer.active.type !== 'normal') return;
    options.history.record(trimmed, options.getHostKey() || 'default');
  }

  function adoptSuggestion(suggestion: CompletionSuggestion): boolean {
    if (suggestion.text.startsWith(input)) {
      const tail = suggestion.text.slice(input.length);
      if (!tail) return false;
      tracker.adopt(suggestion.text);
      input = suggestion.text;
      // 接受后远端回显会重绘整行；同步记录，避免对账时又弹出新一轮候选。
      renderedInput = suggestion.text;
      options.send(tail);
      return true;
    }
    // 模糊候选不支持追加尾部：用 Ctrl-U 清掉当前行再写入整条命令。
    if (!input) return false;
    tracker.adopt(suggestion.text);
    input = suggestion.text;
    renderedInput = suggestion.text;
    options.send(`\x15${suggestion.text}`);
    return true;
  }

  function acceptGhost(): boolean {
    if (!ghostSuggestion) return false;
    const accepted = adoptSuggestion(ghostSuggestion);
    hideSuggestions();
    return accepted;
  }

  function selectSuggestion(step: number): void {
    if (suggestions.length === 0) return;
    const count = suggestions.length;
    const next = selectedIndex + step;
    // 循环中包含 -1（不选中）这一档：向下越过末项回到输入原文，向上越过首项跳到末项。
    selectedIndex = next >= count ? -1 : next < -1 ? count - 1 : next;
    ghostSuggestion = selectedIndex >= 0
      ? suggestions[selectedIndex] ?? null
      : suggestions.find((suggestion) => suggestion.text.startsWith(input)) ?? null;
    renderGhost();
    renderPopup();
  }

  function onData(data: string): void {
    const previous = tracker.value;
    // 每行开始时同步确认当前是提示符还是程序输入，快速连续回车也不会漏记。
    if (previous === '' && tracker.isReliable && !data.startsWith('\x1b')) {
      const promptAtLineStart = detectPrompt(terminal);
      if (promptAtLineStart.isAtPrompt || promptAtLineStart.sensitive) lastPrompt = promptAtLineStart;
      refreshShellMode(promptAtLineStart);
    }
    const update = tracker.handleData(data);

    if (update.entered) {
      const promptNow = detectPrompt(terminal);
      refreshShellMode(promptNow);
      if (promptNow.isAtPrompt || promptNow.sensitive) lastPrompt = promptNow;
      // 远端的回显可能晚于下一次输入；此时以按键缓冲区为准，别把命令丢掉。
      const command = previous || (promptNow.isAtPrompt ? promptNow.userInput : '');
      recordExecutedCommand(command);
      executeDirectoryChange(command);
      hideSuggestions();
      schedulePromptCheck();
      return;
    }
    if (update.interrupted) {
      hideSuggestions();
      schedulePromptCheck();
      return;
    }
    if (data.includes('\x1b') || data === '\t') {
      // 方向键 / Tab / 历史搜索 / 粘贴都会重写整行，旧提示已不可信：
      // 先收起，等远端回显后由 reconcileInput 按真实行重算。
      hideSuggestions();
      return;
    }
    // 即使按键缓冲区已因 Tab / 方向键失效，也要继续调度：
    // computeSuggestions 会退回到终端缓冲区里的真实行，而不是永久沉默。
    scheduleSuggestions();
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (!enabled || !connected || event.isComposing || event.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const popupVisible = !popup.hidden && suggestions.length > 0;

    if (event.key === 'ArrowDown' && popupVisible) {
      event.preventDefault();
      event.stopPropagation();
      selectSuggestion(1);
      return;
    }
    if (event.key === 'ArrowUp' && popupVisible) {
      event.preventDefault();
      event.stopPropagation();
      selectSuggestion(-1);
      return;
    }
    if (event.key === 'Escape' && popupVisible) {
      event.preventDefault();
      event.stopPropagation();
      hideSuggestions();
      return;
    }
    if (event.key === 'Tab') {
      // Tab 交还给 Shell 的原生补全；只收起会误导的候选。
      if (popupVisible || !ghost.hidden) hideSuggestions();
      return;
    }
    if (event.key === 'ArrowRight' && !ghost.hidden) {
      event.preventDefault();
      event.stopPropagation();
      acceptGhost();
      return;
    }
    if (event.key === 'Enter' && popupVisible && selectedIndex >= 0) {
      const suggestion = suggestions[selectedIndex];
      // 只把候选写入命令行，不把这次回车交给 Shell：用户再按一次回车才会执行。
      if (adoptSuggestion(suggestion)) {
        event.preventDefault();
        event.stopPropagation();
      }
      hideSuggestions();
    }
  }

  function onPopupClick(event: MouseEvent): void {
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-index]');
    if (!row) return;
    event.preventDefault();
    event.stopPropagation();
    const index = Number(row.dataset.index);
    const suggestion = suggestions[index];
    if (!suggestion) return;
    adoptSuggestion(suggestion);
    hideSuggestions();
    terminal.focus();
  }

  function onPopupMouseDown(event: MouseEvent): void {
    // 阻止 xterm 把点击当作选区拖拽。
    event.preventDefault();
    event.stopPropagation();
  }

  function onDocumentPointerDown(event: PointerEvent): void {
    if (popup.hidden) return;
    if (event.target instanceof Node && popup.contains(event.target)) return;
    hideSuggestions();
  }

  popup.addEventListener('click', onPopupClick);
  popup.addEventListener('mousedown', onPopupMouseDown);
  terminal.element?.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('pointerdown', onDocumentPointerDown, true);

  disposables.push(terminal.onData(onData));
  disposables.push(terminal.onWriteParsed(() => {
    schedulePromptCheck();
    // 回显可能补齐了按键缓冲区里没有的内容，输出停下后对账一次。
    scheduleReconcile();
    if (!ghost.hidden || !popup.hidden) positionOverlay();
  }));
  disposables.push(terminal.onRender(() => {
    if (!ghost.hidden || !popup.hidden) positionOverlay();
  }));
  disposables.push(terminal.onScroll(() => {
    if (!ghost.hidden || !popup.hidden) positionOverlay();
  }));
  disposables.push(terminal.onResize(() => {
    invalidateTerminalCellSize(terminal);
    if (!ghost.hidden || !popup.hidden) positionOverlay();
  }));
  disposables.push(terminal.buffer.onBufferChange(() => {
    hideSuggestions();
    schedulePromptCheck();
  }));

  return {
    setConnected(next) {
      connected = next;
      if (!next) {
        hideSuggestions();
        tracker.reset();
        renderedInput = '';
        if (reconcileTimer !== null) {
          clearTimeout(reconcileTimer);
          reconcileTimer = null;
        }
        lastPrompt = { isAtPrompt: false, promptText: '', userInput: '', sensitive: false };
        return;
      }
      schedulePromptCheck();
    },
    setHome(next) {
      home = next;
      // SFTP 的 `.` 就是登录目录；还没有任何 cd / OSC 7 信息时先当作当前目录。
      if (!cwd && next) applyCwd(next);
    },
    resetSession() {
      hideSuggestions();
      tracker.reset();
      cwd = null;
      previousCwd = null;
      requestedDirectory = null;
      pathRequestToken += 1;
      renderedInput = '';
      if (reconcileTimer !== null) {
        clearTimeout(reconcileTimer);
        reconcileTimer = null;
      }
      lastPrompt = { isAtPrompt: false, promptText: '', userInput: '', sensitive: false };
      home = options.getHome();
    },
    getCwd: () => cwd,
    setCwd(next) {
      if (next && !next.startsWith('/')) return;
      applyCwd(next);
      schedulePromptCheck();
    },
    setEnabled(next) {
      enabled = next;
      try {
        localStorage.setItem(ENABLED_STORAGE_KEY, next ? 'on' : 'off');
      } catch {
        // 存储不可用时只影响下次打开页面。
      }
      if (!next) hideSuggestions();
      else scheduleSuggestions(0);
    },
    isEnabled: () => enabled,
    recordCommand(command) {
      const trimmed = command.trim();
      if (!trimmed || !connected) return;
      options.history.record(trimmed, options.getHostKey() || 'default');
      executeDirectoryChange(trimmed);
    },
    refreshLanguage() {
      popup.setAttribute('aria-label', options.getLanguage() === 'zh-CN' ? '命令补全' : 'Command completions');
      scheduleSuggestions(0);
    },
    dispose() {
      disposed = true;
      if (queryTimer !== null) clearTimeout(queryTimer);
      if (promptTimer !== null) clearTimeout(promptTimer);
      if (reconcileTimer !== null) clearTimeout(reconcileTimer);
      for (const disposable of disposables) disposable.dispose();
      terminal.element?.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onDocumentPointerDown, true);
      layer.remove();
    },
  };
}
