import { api, type CloudHost } from './cloud-api.ts';
import { createElement, Sparkles, Settings, Trash2, Terminal, ShieldCheck } from 'lucide';
import {
  buildSystemPrompt,
  formatCommandDisplay,
  formatCommandToolResult,
  normalizeConversation,
  runRemoteCommand,
  streamAgentTurn,
  trimConversation,
  type AgentMessage,
  type AgentPermissionMode,
  type AgentToolCall,
} from './agent-runner.ts';
import { checkCommandSafety, clampTimeoutSeconds } from './agent-safety.ts';
import './agent-page.css';

interface AgentSettingsView {
  configured: boolean;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  permissionMode: AgentPermissionMode;
  maxSteps: number;
}

type ToolStatus = 'approval' | 'running' | 'done' | 'error' | 'denied' | 'blocked' | 'unknown';

const STORAGE_KEY = 'edgessh.agent.session.v1';
const MAX_STORED_MESSAGES = 40;
const DEFAULT_MAX_STEPS = 8;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function safeArguments(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

function isAgentMessage(value: unknown): value is AgentMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const message = value as Record<string, unknown>;
  if (!['system', 'user', 'assistant', 'tool'].includes(String(message.role))) return false;
  if (typeof message.content !== 'string') return false;
  if (message.role === 'tool' && typeof message.tool_call_id !== 'string') return false;
  if (message.role === 'assistant' && message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) return false;
  return true;
}

function displayToolResult(content: string | undefined): string {
  if (!content) return '';
  try {
    const data: unknown = JSON.parse(content);
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const record = data as Record<string, unknown>;
      if (typeof record.error === 'string') return record.error;
      const parts: string[] = [];
      if (typeof record.stdout === 'string' && record.stdout) parts.push(record.stdout);
      if (typeof record.stderr === 'string' && record.stderr) parts.push(`[stderr]\n${record.stderr}`);
      return parts.join('\n') || (record.ok === true ? '(no output)' : '');
    }
    if (Array.isArray(data)) return JSON.stringify(data, null, 2);
  } catch { /* 不是 JSON 工具结果，按原文显示。 */ }
  return content;
}

function toolResultOk(content: string | undefined): boolean {
  if (!content) return true;
  try {
    const data: unknown = JSON.parse(content);
    return !(data && typeof data === 'object' && (data as Record<string, unknown>).ok === false);
  } catch { return true; }
}

export class AgentPage {
  readonly root = document.createElement('section');
  private hosts: CloudHost[] = [];
  private settings: AgentSettingsView | null = null;
  private settingsLoaded = false;
  private conversation: AgentMessage[] = [];
  private selected = new Set<string>();
  private readonly statuses = new Map<string, ToolStatus>();
  private readonly toolDisplay = new Map<string, string>();
  private readonly approvals = new Map<string, (accepted: boolean) => void>();
  private running = false;
  private abort?: AbortController;
  private liveNode?: HTMLElement;
  private stickToBottom = true;
  private discardPersistence = false;
  private readonly dialog: HTMLDialogElement;
  private readonly form: HTMLFormElement;

  constructor() {
    this.root.className = 'agent-page';
    this.root.hidden = true;
    this.root.setAttribute('aria-labelledby', 'agent-heading');
    this.root.innerHTML = `
      <header class="agent-heading">
        <div>
          <p class="home-eyebrow">AI OPERATIONS</p>
          <h1 id="agent-heading" tabindex="-1">AI Agent</h1>
          <p data-i18n-zh="用自然语言检查与操作你的主机。命令仍然通过现有 SSH 会话执行。" data-i18n-en="Inspect and operate your hosts in natural language. Commands still run through your existing SSH sessions."></p>
        </div>
        <div class="agent-heading-actions">
          <span class="agent-state" data-state></span>
          <button class="home-button" type="button" data-settings><span data-i18n-zh="模型设置" data-i18n-en="Model settings"></span></button>
          <button class="home-button" type="button" data-clear><span data-i18n-zh="清空对话" data-i18n-en="Clear chat"></span></button>
        </div>
      </header>
      <div class="agent-layout">
        <aside class="agent-hosts" aria-labelledby="agent-hosts-heading">
          <div class="agent-hosts-head">
            <h2 id="agent-hosts-heading"><span data-i18n-zh="授权主机" data-i18n-en="Authorized hosts"></span></h2>
            <span data-host-count></span>
          </div>
          <p class="agent-hosts-hint" data-i18n-zh="Agent 只能操作勾选的主机；未勾选的主机不会出现在它的工具结果里。" data-i18n-en="The agent can only touch checked hosts; unchecked hosts never appear in its tool results."></p>
          <div class="agent-host-list" data-host-list></div>
        </aside>
        <main class="agent-chat" aria-label="Agent chat">
          <div class="agent-transcript" data-transcript role="log" aria-live="polite"></div>
          <div class="agent-composer">
            <textarea data-input rows="3" maxlength="8000" data-i18n-placeholder-zh="例如：检查已勾选主机的磁盘使用率，找出占用最高的目录。" data-i18n-placeholder-en="For example: check disk usage on the selected hosts and find the largest directories."></textarea>
            <div class="agent-composer-actions">
              <span class="agent-step" data-step></span>
              <button class="home-button" type="button" data-stop hidden><span data-i18n-zh="停止" data-i18n-en="Stop"></span></button>
              <button class="home-button primary" type="button" data-send><span data-i18n-zh="发送" data-i18n-en="Send"></span></button>
            </div>
          </div>
          <p class="agent-notice" data-notice role="status" aria-live="polite"></p>
        </main>
      </div>
      <dialog class="host-dialog agent-dialog" aria-labelledby="agent-settings-title">
        <form data-settings-form autocomplete="off">
          <div class="dialog-heading">
            <div><p class="home-eyebrow">OPENAI-COMPATIBLE</p><h2 id="agent-settings-title" data-i18n-zh="模型服务设置" data-i18n-en="Model provider"></h2></div>
            <button type="button" class="home-button" data-close aria-label="Close">×</button>
          </div>
          <p class="agent-dialog-intro" data-i18n-zh="API Key 由 Worker 加密保存，只用于代理模型请求，不会返回给浏览器。" data-i18n-en="The API key is encrypted in your Worker and used only for proxied model calls; it is never returned to the browser."></p>
          <div class="host-form-grid">
            <label class="wide"><span data-i18n-zh="接口地址" data-i18n-en="Base URL"></span><input name="baseUrl" maxlength="300" placeholder="https://api.openai.com/v1" required spellcheck="false"></label>
            <label class="wide"><span data-i18n-zh="模型" data-i18n-en="Model"></span><input name="model" maxlength="120" placeholder="gpt-4o-mini" required spellcheck="false"></label>
            <label class="wide"><span data-i18n-zh="API Key" data-i18n-en="API key"></span><input name="apiKey" type="password" maxlength="4096" placeholder="sk-..." spellcheck="false"></label>
            <label><span data-i18n-zh="权限模式" data-i18n-en="Permission mode"></span>
              <select name="permissionMode">
                <option value="confirm" data-i18n-zh="每次执行前确认（推荐）" data-i18n-en="Confirm every command (recommended)"></option>
                <option value="auto" data-i18n-zh="自动执行（危险命令仍会拦截）" data-i18n-en="Run automatically (dangerous commands still blocked)"></option>
              </select>
            </label>
            <label><span data-i18n-zh="最大步骤" data-i18n-en="Max steps"></span><input name="maxSteps" type="number" min="1" max="20" step="1" value="8" required></label>
          </div>
          <p class="host-form-disclosure" data-i18n-zh="兼容 OpenAI Chat Completions 的服务均可使用，例如 OpenAI、DeepSeek、Moonshot、OpenRouter 或自建网关。地址需为公网 HTTPS。命令内容和输出会发送给该服务，请勿处理超出授权范围的敏感数据。" data-i18n-en="Works with any OpenAI Chat Completions compatible service (OpenAI, DeepSeek, Moonshot, OpenRouter, or a self-hosted gateway). The URL must be public HTTPS. Commands and their output are sent to that service; do not process data beyond your authorization."></p>
          <p class="host-form-error" data-settings-error role="alert" hidden></p>
          <div class="dialog-actions">
            <button class="home-button" type="button" data-test><span data-i18n-zh="测试连接" data-i18n-en="Test connection"></span></button>
            <button class="home-button" type="button" data-close><span data-i18n-zh="取消" data-i18n-en="Cancel"></span></button>
            <button class="home-button primary" type="submit" data-save><span data-i18n-zh="保存" data-i18n-en="Save"></span></button>
          </div>
        </form>
      </dialog>`;

    this.dialog = this.get<HTMLDialogElement>('.agent-dialog');
    this.form = this.get<HTMLFormElement>('[data-settings-form]');
    this.get('[data-settings]').prepend(createElement(Settings));
    this.get('[data-clear]').prepend(createElement(Trash2));
    this.get('.agent-hosts-head h2').prepend(createElement(ShieldCheck));
    this.get('[data-send]').prepend(createElement(Sparkles));

    this.get('[data-settings]').addEventListener('click', () => this.openSettings());
    this.get('[data-clear]').addEventListener('click', () => this.clearConversation());
    this.get('[data-send]').addEventListener('click', () => void this.send());
    this.get('[data-stop]').addEventListener('click', () => this.stop());
    this.get('[data-input]').addEventListener('keydown', (event) => {
      const keyboard = event as KeyboardEvent;
      if (keyboard.key === 'Enter' && !keyboard.shiftKey && !keyboard.isComposing) {
        keyboard.preventDefault();
        void this.send();
      }
    });
    this.get('[data-transcript]').addEventListener('scroll', () => {
      const transcript = this.get<HTMLElement>('[data-transcript]');
      this.stickToBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 100;
    });
    this.root.querySelectorAll<HTMLElement>('[data-close]').forEach((button) => button.addEventListener('click', () => this.dialog.close()));
    this.get('[data-test]').addEventListener('click', () => void this.testSettings());
    this.form.addEventListener('submit', (event) => { event.preventDefault(); void this.saveSettings(); });
    this.dialog.addEventListener('close', () => this.renderState());
    this.loadPersisted();
    this.applyStaticLanguage();
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T { return this.root.querySelector<T>(selector)!; }
  private english(): boolean { return document.documentElement.lang === 'en'; }
  private t(zh: string, en: string): string { return this.english() ? en : zh; }

  private applyStaticLanguage(): void {
    const english = this.english();
    for (const node of this.root.querySelectorAll<HTMLElement>('[data-i18n-zh][data-i18n-en]')) {
      if (node instanceof HTMLInputElement || node instanceof HTMLSelectElement || node instanceof HTMLTextAreaElement) continue;
      node.textContent = english ? node.dataset.i18nEn! : node.dataset.i18nZh!;
    }
    for (const node of this.root.querySelectorAll<HTMLElement>('[data-i18n-placeholder-zh][data-i18n-placeholder-en]')) {
      node.setAttribute('placeholder', english ? node.dataset.i18nPlaceholderEn! : node.dataset.i18nPlaceholderZh!);
    }
  }

  setHosts(hosts: CloudHost[]): void {
    this.hosts = hosts;
    for (const id of [...this.selected]) if (!hosts.some((host) => host.id === id)) this.selected.delete(id);
    this.renderHosts();
    this.persist();
  }

  show(): void {
    this.root.hidden = false;
    void this.ensureSettings();
    this.applyStaticLanguage();
    this.renderHosts();
    this.renderTranscript();
    this.renderState();
    this.get<HTMLElement>('#agent-heading').focus({ preventScroll: true });
  }

  hide(): void {
    if (this.dialog.open) this.dialog.close();
    this.root.hidden = true;
  }

  /** 退出登录时丢弃本地对话，避免命令输出在浏览器里长期留存。 */
  clearForLogout(): void {
    this.abort?.abort();
    for (const id of [...this.approvals.keys()]) this.resolveApproval(id, false);
    this.discardPersistence = true;
    this.conversation = [];
    this.statuses.clear();
    this.toolDisplay.clear();
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* 本地存储不可用时忽略。 */ }
    this.renderTranscript();
  }

  private async ensureSettings(force = false): Promise<void> {
    if (this.settingsLoaded && !force) { this.renderState(); return; }
    try {
      const { settings } = await api<{ settings: AgentSettingsView }>('/api/agent/settings');
      this.settings = settings;
      this.settingsLoaded = true;
    } catch (error) {
      this.notice(error instanceof Error ? error.message : this.t('读取 Agent 设置失败。', 'Unable to load agent settings.'), true);
    }
    this.renderState();
  }

  private renderState(): void {
    const state = this.get('[data-state]');
    if (!this.settings) state.textContent = this.t('正在读取设置…', 'Loading settings…');
    else if (!this.settings.configured) state.textContent = this.t('未配置模型服务', 'No provider configured');
    else state.textContent = `${this.settings.model} · ${this.settings.permissionMode === 'auto' ? this.t('自动执行', 'Auto') : this.t('执行前确认', 'Confirm')}`;
    state.classList.toggle('is-ready', Boolean(this.settings?.configured));
    const send = this.get<HTMLButtonElement>('[data-send]');
    send.disabled = this.running || !this.settings?.configured;
    this.get<HTMLButtonElement>('[data-stop]').hidden = !this.running;
    this.get<HTMLTextAreaElement>('[data-input]').disabled = false;
  }

  private renderHosts(): void {
    const list = this.get('[data-host-list]');
    list.replaceChildren();
    if (!this.hosts.length) {
      list.append(element('p', 'agent-hosts-empty', this.t('还没有保存的主机。请先在总览添加主机。', 'No saved hosts yet. Add one from the overview first.')));
    } else {
      for (const host of this.hosts) {
        const row = element('label', 'agent-host-row');
        const input = element('input');
        input.type = 'checkbox';
        input.checked = this.selected.has(host.id);
        input.addEventListener('change', () => {
          if (input.checked) this.selected.add(host.id);
          else this.selected.delete(host.id);
          this.renderHostCount();
          this.persist();
        });
        const copy = element('span', 'agent-host-copy');
        copy.append(element('strong', '', host.name), element('small', '', `${host.username}@${host.host}:${host.port}`));
        const meta = element('span', 'agent-host-meta', host.group || this.t('未分组', 'Ungrouped'));
        row.append(input, copy, meta);
        list.append(row);
      }
    }
    this.renderHostCount();
  }

  private renderHostCount(): void {
    this.get('[data-host-count]').textContent = this.t(`${this.selected.size} 台已选择`, `${this.selected.size} selected`);
  }

  private renderTranscript(): void {
    const transcript = this.get<HTMLElement>('[data-transcript]');
    transcript.replaceChildren();
    this.liveNode = undefined;
    const results = new Map<string, string>();
    for (const message of this.conversation) {
      if (message.role === 'tool') results.set(message.tool_call_id, message.content);
    }
    if (!this.conversation.length) {
      const empty = element('div', 'agent-empty');
      empty.append(element('strong', '', this.t('从一句自然语言开始', 'Start with plain language')),
        element('p', '', this.t('选择左侧主机，然后让 Agent 检查磁盘、日志、服务状态或执行维护命令。', 'Select hosts on the left, then ask the agent to inspect disks, logs, services, or run maintenance commands.')));
      transcript.append(empty);
    }
    for (const message of this.conversation) {
      if (message.role === 'user') {
        const node = element('article', 'agent-message agent-message-user');
        node.append(element('p', 'agent-message-text', message.content));
        transcript.append(node);
      } else if (message.role === 'assistant') {
        if (message.content.trim()) {
          const node = element('article', 'agent-message agent-message-assistant');
          node.append(element('p', 'agent-message-text', message.content));
          transcript.append(node);
        }
        for (const call of message.tool_calls ?? []) {
          if (!call || typeof call !== 'object') continue;
          const id = call.id;
          const name = call.function?.name ?? '';
          const raw = call.function?.arguments ?? '{}';
          if (!id || !name) continue;
          transcript.append(this.renderToolCard({ id, name, arguments: raw }, results.get(id)));
        }
      }
    }
    if (this.liveNode) transcript.append(this.liveNode);
    this.scrollToBottom(true);
  }

  private renderToolCard(call: AgentToolCall, result: string | undefined): HTMLElement {
    const card = element('article', 'agent-tool');
    card.dataset.toolId = call.id;
    const status = this.statuses.get(call.id) ?? (result !== undefined ? (toolResultOk(result) ? 'done' : 'error') : 'unknown');
    const head = element('div', 'agent-tool-head');
    const title = element('span', 'agent-tool-title');
    title.prepend(createElement(Terminal));
    const args = safeArguments(call.arguments);
    const host = typeof args.hostId === 'string' ? this.hosts.find((item) => item.id === args.hostId) : undefined;
    const label = call.name === 'run_command'
      ? `${this.t('执行命令', 'Run command')}${host ? ` · ${host.name}` : ''}`
      : call.name === 'list_hosts'
        ? this.t('读取主机列表', 'List hosts')
        : call.name;
    title.append(document.createTextNode(label));
    const badge = element('span', `agent-tool-status status-${status}`, this.statusLabel(status));
    badge.dataset.toolStatus = '';
    head.append(title, badge);
    card.append(head);

    if (call.name === 'run_command' && typeof args.command === 'string') {
      card.append(element('pre', 'agent-tool-command', args.command));
    }
    const output = this.toolDisplay.get(call.id) ?? displayToolResult(result);
    const pre = element('pre', 'agent-tool-output', output);
    pre.dataset.toolOutput = '';
    if (output) card.append(pre);

    if (status === 'approval') {
      const actions = element('div', 'agent-tool-actions');
      const allow = element('button', 'home-button primary', this.t('允许一次', 'Allow once'));
      allow.type = 'button';
      allow.addEventListener('click', () => this.resolveApproval(call.id, true));
      const deny = element('button', 'home-button', this.t('拒绝', 'Deny'));
      deny.type = 'button';
      deny.addEventListener('click', () => this.resolveApproval(call.id, false));
      actions.append(allow, deny);
      card.append(actions);
    }
    return card;
  }

  private statusLabel(status: ToolStatus): string {
    switch (status) {
      case 'approval': return this.t('等待确认', 'Awaiting approval');
      case 'running': return this.t('执行中', 'Running');
      case 'done': return this.t('完成', 'Done');
      case 'error': return this.t('失败', 'Failed');
      case 'denied': return this.t('已拒绝', 'Denied');
      case 'blocked': return this.t('已拦截', 'Blocked');
      default: return this.t('已结束', 'Finished');
    }
  }

  private updateToolCard(id: string, status: ToolStatus): void {
    this.statuses.set(id, status);
    const card = this.get<HTMLElement>('[data-transcript]').querySelector<HTMLElement>(`[data-tool-id="${CSS.escape(id)}"]`);
    if (!card) return;
    const badge = card.querySelector<HTMLElement>('[data-tool-status]');
    if (badge) {
      badge.textContent = this.statusLabel(status);
      badge.className = `agent-tool-status status-${status}`;
    }
    if (status === 'running') {
      const output = this.toolDisplay.get(id);
      let pre = card.querySelector<HTMLElement>('[data-tool-output]');
      if (!pre) { pre = element('pre', 'agent-tool-output'); pre.dataset.toolOutput = ''; card.append(pre); }
      pre.textContent = output ?? '';
    }
  }

  private scrollToBottom(force = false): void {
    if (!force && !this.stickToBottom) return;
    const transcript = this.get<HTMLElement>('[data-transcript]');
    transcript.scrollTop = transcript.scrollHeight;
  }

  private notice(message: string, error = false): void {
    const node = this.get('[data-notice]');
    node.textContent = message;
    node.classList.toggle('is-error', error);
  }

  private requestApproval(id: string): Promise<boolean> {
    return new Promise((resolve) => this.approvals.set(id, resolve));
  }

  private resolveApproval(id: string, accepted: boolean): void {
    const resolve = this.approvals.get(id);
    if (!resolve) return;
    this.approvals.delete(id);
    resolve(accepted);
  }

  private stop(): void {
    this.abort?.abort();
    for (const id of [...this.approvals.keys()]) this.resolveApproval(id, false);
    this.notice(this.t('正在停止…', 'Stopping…'));
  }

  private async send(): Promise<void> {
    if (this.running) return;
    const input = this.get<HTMLTextAreaElement>('[data-input]');
    const text = input.value.trim();
    if (!text) return;
    if (!this.settings?.configured) {
      this.openSettings();
      this.notice(this.t('请先配置模型服务。', 'Configure a model provider first.'), true);
      return;
    }
    const activeHosts = this.hosts.filter((host) => this.selected.has(host.id));
    const permissionMode = this.settings.permissionMode;
    const maxSteps = Math.min(20, Math.max(1, this.settings.maxSteps || DEFAULT_MAX_STEPS));
    const stepLabel = this.get('[data-step]');
    this.discardPersistence = false;
    this.running = true;
    this.abort = new AbortController();
    this.renderState();
    input.value = '';
    this.notice('');
    this.conversation.push({ role: 'user', content: text });
    this.persist();
    this.renderTranscript();
    this.stickToBottom = true;

    try {
      for (let step = 1; step <= maxSteps; step += 1) {
        if (this.abort.signal.aborted) break;
        stepLabel.textContent = this.t(`第 ${step}/${maxSteps} 步`, `Step ${step}/${maxSteps}`);
        this.liveNode = undefined;
        const messages: AgentMessage[] = [
          { role: 'system', content: buildSystemPrompt({ hosts: activeHosts, permissionMode }) },
          ...trimConversation(this.conversation),
        ];
        const turn = await streamAgentTurn({
          messages,
          signal: this.abort.signal,
          onDelta: (content) => this.updateLiveAssistant(content),
        });
        this.clearLiveAssistant();
        this.conversation.push({
          role: 'assistant',
          content: turn.content,
          ...(turn.toolCalls.length ? {
            tool_calls: turn.toolCalls.map((call) => ({
              id: call.id,
              type: 'function' as const,
              function: { name: call.name, arguments: call.arguments },
            })),
          } : {}),
        });
        this.persist();
        this.renderTranscript();
        if (!turn.toolCalls.length) break;
        for (const call of turn.toolCalls) {
          if (this.abort.signal.aborted) break;
          const content = await this.executeTool(call, activeHosts, permissionMode);
          this.conversation.push({ role: 'tool', tool_call_id: call.id, content });
          this.persist();
          this.renderTranscript();
        }
        if (step === maxSteps) {
          this.conversation.push({
            role: 'assistant',
            content: this.t('已停止：达到最大步骤数，请缩小任务或提高上限后重试。', 'Stopped: reached the maximum number of steps. Narrow the task or raise the limit.'),
          });
          this.persist();
          this.renderTranscript();
        }
      }
      if (this.abort.signal.aborted) this.notice(this.t('已停止。', 'Stopped.'));
    } catch (error) {
      this.clearLiveAssistant();
      if (this.abort?.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
        this.notice(this.t('已停止。', 'Stopped.'));
      } else {
        this.notice(error instanceof Error ? error.message : this.t('Agent 运行失败。', 'The agent failed.'), true);
      }
    } finally {
      this.running = false;
      this.abort = undefined;
      this.liveNode = undefined;
      stepLabel.textContent = '';
      this.renderState();
    }
  }

  private updateLiveAssistant(content: string): void {
    if (!this.liveNode) {
      this.liveNode = element('article', 'agent-message agent-message-assistant agent-message-live');
      this.liveNode.append(element('p', 'agent-message-text'));
      this.get('[data-transcript]').append(this.liveNode);
    }
    const text = this.liveNode.querySelector<HTMLElement>('.agent-message-text');
    if (text) text.textContent = content;
    this.scrollToBottom();
  }

  private clearLiveAssistant(): void {
    this.liveNode?.remove();
    this.liveNode = undefined;
  }

  private async executeTool(call: AgentToolCall, hosts: CloudHost[], permissionMode: AgentPermissionMode): Promise<string> {
    const args = safeArguments(call.arguments);
    if (call.name === 'list_hosts') {
      this.updateToolCard(call.id, 'done');
      return JSON.stringify(hosts.map((host) => ({
        hostId: host.id,
        name: host.name,
        address: `${host.username}@${host.host}:${host.port}`,
        group: host.group,
        os: host.system ? [host.system.name, host.system.version, host.system.architecture].filter(Boolean).join(' ') : 'unknown',
      })));
    }
    if (call.name !== 'run_command') {
      this.updateToolCard(call.id, 'error');
      return JSON.stringify({ ok: false, error: `Unknown tool: ${call.name}` });
    }
    const host = typeof args.hostId === 'string' ? hosts.find((item) => item.id === args.hostId) : undefined;
    if (!host) {
      this.updateToolCard(call.id, 'error');
      return JSON.stringify({ ok: false, error: 'hostId is not one of the authorized hosts. Call list_hosts and use an exact hostId.' });
    }
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (!command || command.length > 8192 || command.includes('\0')) {
      this.updateToolCard(call.id, 'error');
      return JSON.stringify({ ok: false, error: 'Command is empty, too long, or contains a NUL byte.' });
    }
    const timeoutSeconds = clampTimeoutSeconds(args.timeoutSeconds);
    const safety = checkCommandSafety(command);
    if (safety.blocked) {
      this.updateToolCard(call.id, 'blocked');
      this.toolDisplay.set(call.id, this.t(`已拦截：${safety.rule?.label ?? ''}`, `Blocked: ${safety.rule?.labelEn ?? ''}`));
      return JSON.stringify({
        ok: false,
        blocked: true,
        error: `Command blocked by the safety policy: ${safety.rule?.labelEn}. Explain the risk and propose a safer alternative.`,
      });
    }

    if (permissionMode === 'confirm') {
      this.statuses.set(call.id, 'approval');
      // 重新渲染以插入「允许一次 / 拒绝」按钮；仅更新状态徽标不够。
      this.renderTranscript();
      const accepted = await this.requestApproval(call.id);
      if (!accepted) {
        this.updateToolCard(call.id, 'denied');
        this.toolDisplay.set(call.id, this.t('用户拒绝了此命令。', 'The user denied this command.'));
        return JSON.stringify({ ok: false, error: 'The user denied this command. Do not retry it unchanged; propose a safer alternative or ask what to do next.' });
      }
    }

    this.updateToolCard(call.id, 'running');
    try {
      const result = await runRemoteCommand({
        host,
        command,
        timeoutSeconds,
        signal: this.abort?.signal,
        onProgress: (snapshot) => {
          const text = [snapshot.stdout, snapshot.stderr ? `[stderr]\n${snapshot.stderr}` : ''].filter(Boolean).join('\n');
          this.toolDisplay.set(call.id, text);
          this.updateToolCard(call.id, 'running');
          this.scrollToBottom();
        },
      });
      this.toolDisplay.set(call.id, formatCommandDisplay(result));
      this.updateToolCard(call.id, result.exitCode === 0 ? 'done' : 'error');
      return formatCommandToolResult(result);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      const message = error instanceof Error ? error.message : String(error);
      this.toolDisplay.set(call.id, message);
      this.updateToolCard(call.id, 'error');
      return JSON.stringify({ ok: false, error: message });
    }
  }

  private openSettings(): void {
    const form = this.form;
    const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;
    field('baseUrl').value = this.settings?.baseUrl ?? 'https://api.openai.com/v1';
    field('model').value = this.settings?.model ?? '';
    field('permissionMode').value = this.settings?.permissionMode ?? 'confirm';
    field('maxSteps').value = String(this.settings?.maxSteps ?? DEFAULT_MAX_STEPS);
    const apiKey = field('apiKey') as HTMLInputElement;
    apiKey.value = '';
    apiKey.placeholder = this.settings?.hasApiKey
      ? this.t('已保存；留空保持不变', 'Saved; leave blank to keep it')
      : 'sk-...';
    const error = this.get('[data-settings-error]');
    error.hidden = true;
    error.textContent = '';
    this.get<HTMLButtonElement>('[data-test]').disabled = false;
    this.dialog.showModal();
    field('baseUrl').focus();
  }

  private showSettingsResult(message: string, ok: boolean): void {
    const node = this.get('[data-settings-error]');
    node.textContent = message;
    node.classList.toggle('is-success', ok);
    node.hidden = false;
  }

  private async saveSettings(): Promise<void> {
    if (!this.form.reportValidity()) return;
    const field = (name: string) => this.form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;
    const save = this.get<HTMLButtonElement>('[data-save]');
    save.disabled = true;
    try {
      const body: Record<string, unknown> = {
        baseUrl: field('baseUrl').value.trim(),
        model: field('model').value.trim(),
        permissionMode: field('permissionMode').value,
        maxSteps: Number(field('maxSteps').value),
      };
      const apiKey = field('apiKey').value.trim();
      if (apiKey) body.apiKey = apiKey;
      const { settings } = await api<{ settings: AgentSettingsView }>('/api/agent/settings', 'PUT', body);
      this.settings = settings;
      this.settingsLoaded = true;
      this.dialog.close();
      this.renderState();
      this.notice(this.t('模型服务设置已保存。', 'Model provider settings saved.'));
    } catch (error) {
      this.showSettingsResult(error instanceof Error ? error.message : this.t('保存失败。', 'Save failed.'), false);
    } finally {
      save.disabled = false;
    }
  }

  private async testSettings(): Promise<void> {
    if (!this.form.reportValidity()) return;
    const test = this.get<HTMLButtonElement>('[data-test]');
    test.disabled = true;
    this.showSettingsResult(this.t('正在测试…', 'Testing…'), true);
    try {
      const field = (name: string) => this.form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;
      const body: Record<string, unknown> = {
        baseUrl: field('baseUrl').value.trim(),
        model: field('model').value.trim(),
        permissionMode: field('permissionMode').value,
        maxSteps: Number(field('maxSteps').value),
      };
      const apiKey = field('apiKey').value.trim();
      if (apiKey) body.apiKey = apiKey;
      const result = await api<{ ok: boolean; models: string[] }>('/api/agent/test', 'POST', body);
      const sample = result.models.slice(0, 6).join(', ');
      this.showSettingsResult(
        result.models.length
          ? this.t(`连接成功，可用模型：${sample}${result.models.length > 6 ? ' …' : ''}`, `Connected. Available models: ${sample}${result.models.length > 6 ? ' …' : ''}`)
          : this.t('连接成功，但该服务没有返回模型列表。', 'Connected, but the service did not return a model list.'),
        true,
      );
    } catch (error) {
      this.showSettingsResult(error instanceof Error ? error.message : this.t('测试失败。', 'Test failed.'), false);
    } finally {
      test.disabled = false;
    }
  }

  private clearConversation(): void {
    if (this.conversation.length && !confirm(this.t('清空当前对话？主机选择和模型设置会保留。', 'Clear this conversation? Host selection and model settings are kept.'))) return;
    this.conversation = [];
    this.statuses.clear();
    this.toolDisplay.clear();
    this.persist();
    this.renderTranscript();
    this.notice(this.t('对话已清空。', 'Conversation cleared.'));
  }

  private persist(): void {
    if (this.discardPersistence) return;
    try {
      const conversation = normalizeConversation(this.conversation.slice(-MAX_STORED_MESSAGES));
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ selected: [...this.selected], conversation }));
    } catch { /* 本地存储不可用或已满时不影响当前对话。 */ }
  }

  private loadPersisted(): void {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const data = JSON.parse(raw) as { selected?: unknown; conversation?: unknown };
      if (Array.isArray(data.selected)) {
        for (const id of data.selected) if (typeof id === 'string') this.selected.add(id);
      }
      if (Array.isArray(data.conversation)) {
        this.conversation = data.conversation.filter(isAgentMessage).slice(-MAX_STORED_MESSAGES);
      }
    } catch { /* 忽略损坏的本地记录。 */ }
  }
}
