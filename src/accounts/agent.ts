import type { Env } from '../types.ts';
import { secureResponse } from '../http-security.ts';
import { decryptHost, encryptHost } from './crypto.ts';
import { APIError, json, readJSON } from './http.ts';

export type AgentPermissionMode = 'confirm' | 'auto';

export interface AgentSettings {
  /** OpenAI 兼容接口根地址，例如 https://api.openai.com/v1。 */
  baseUrl: string;
  /** 只在 Worker 内使用；接口响应永远不返回明文。 */
  apiKey: string;
  model: string;
  permissionMode: AgentPermissionMode;
  maxSteps: number;
}

export interface AgentSettingsView {
  configured: boolean;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  permissionMode: AgentPermissionMode;
  maxSteps: number;
}

const SETTINGS_RECORD_ID = 'agent-settings';
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MAX_STEPS = 8;
const MAX_STEPS = 20;
const MAX_BASE_URL = 300;
const MAX_MODEL = 120;
const MAX_API_KEY = 4096;

function text(value: unknown, field: string, max: number, required: boolean): string {
  if (value === undefined || value === null) {
    if (required) throw new APIError(`${field} 不能为空。`);
    return '';
  }
  if (typeof value !== 'string') throw new APIError(`${field} 格式无效。`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new APIError(`${field} 不能为空。`);
  if (trimmed.length > max) throw new APIError(`${field} 超过 ${max} 个字符。`);
  if (/[\x00-\x1f\x7f]/.test(trimmed)) throw new APIError(`${field} 不能包含控制字符。`);
  return trimmed;
}

/**
 * 只允许公网 HTTPS 地址。Worker 会带着用户保存的 API Key 请求这个地址，
 * 因此绝不能允许 localhost、内网 IP、`.internal` 之类的主机。
 */
export function isPrivateProviderHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  if (host.includes('.')) {
    const parts = host.split('.');
    if (parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part))) {
      const octets = parts.map(Number);
      if (octets.some((octet) => octet > 255)) return true;
      const [a, b] = octets;
      if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
    }
    return false;
  }
  // IPv6 与无点主机名：只允许明确的 IPv6 公网地址之外的常见本地段。
  if (host.includes(':')) {
    return host === '::' || host === '::1' || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host);
  }
  return host === 'localhost';
}

export function normalizeBaseUrl(value: unknown): string {
  const raw = text(value, '接口地址', MAX_BASE_URL, true);
  let url: URL;
  try { url = new URL(raw); } catch { throw new APIError('接口地址必须是完整的 HTTPS URL。'); }
  if (url.protocol !== 'https:') throw new APIError('接口地址必须使用 HTTPS。');
  if (url.username || url.password) throw new APIError('接口地址不能包含用户名或密码。');
  if (url.search) throw new APIError('接口地址不能包含查询参数。');
  if (url.hash) throw new APIError('接口地址不能包含 # 片段。');
  if (isPrivateProviderHost(url.hostname)) throw new APIError('接口地址不能指向本机或内网地址。');
  return url.toString().replace(/\/+$/, '');
}

export function endpointFor(baseUrl: string, path: 'chat/completions' | 'models'): string {
  const base = baseUrl.replace(/\/+$/, '');
  if (path === 'chat/completions' && base.endsWith('/chat/completions')) return base;
  if (path === 'models' && base.endsWith('/models')) return base;
  const root = base.endsWith('/chat/completions') || base.endsWith('/models')
    ? base.replace(/\/(?:chat\/completions|models)$/, '')
    : base;
  return `${root}/${path}`;
}

export function parseAgentSettings(body: Record<string, unknown>, previous?: AgentSettings): AgentSettings {
  const baseUrl = normalizeBaseUrl(body.baseUrl ?? previous?.baseUrl);
  let apiKey = previous?.apiKey ?? '';
  if (body.clearApiKey === true) apiKey = '';
  if (body.apiKey !== undefined) {
    if (typeof body.apiKey !== 'string') throw new APIError('API Key 格式无效。');
    if (body.apiKey.length > MAX_API_KEY) throw new APIError('API Key 过长。');
    if (/[\r\n]/.test(body.apiKey)) throw new APIError('API Key 不能包含换行。');
    // 留空表示保留已保存的 Key，避免设置页每次都要重新粘贴。
    if (body.apiKey.trim()) apiKey = body.apiKey.trim();
  }
  const model = text(body.model ?? previous?.model, '模型名称', MAX_MODEL, true);
  const mode = body.permissionMode ?? previous?.permissionMode ?? 'confirm';
  if (mode !== 'confirm' && mode !== 'auto') throw new APIError('权限模式无效。');
  const rawSteps = body.maxSteps ?? previous?.maxSteps ?? DEFAULT_MAX_STEPS;
  if (typeof rawSteps !== 'number' || !Number.isInteger(rawSteps) || rawSteps < 1 || rawSteps > MAX_STEPS) {
    throw new APIError(`最大步骤必须是 1 到 ${MAX_STEPS} 之间的整数。`);
  }
  return { baseUrl, apiKey, model, permissionMode: mode, maxSteps: rawSteps };
}

function view(settings: AgentSettings | null): AgentSettingsView {
  return {
    configured: Boolean(settings?.model && settings?.baseUrl),
    baseUrl: settings?.baseUrl ?? DEFAULT_BASE_URL,
    model: settings?.model ?? '',
    hasApiKey: Boolean(settings?.apiKey),
    permissionMode: settings?.permissionMode ?? 'confirm',
    maxSteps: settings?.maxSteps ?? DEFAULT_MAX_STEPS,
  };
}

async function loadSettings(env: Env, accountId: string): Promise<AgentSettings | null> {
  const row = await env.DB.prepare('SELECT encrypted_payload FROM agent_settings WHERE account_id = ?')
    .bind(accountId).first<{ encrypted_payload: string }>();
  if (!row) return null;
  return decryptHost<AgentSettings>(row.encrypted_payload, env.ENCRYPTION_KEY, accountId, SETTINGS_RECORD_ID);
}

async function storeSettings(env: Env, accountId: string, settings: AgentSettings): Promise<void> {
  const encrypted = await encryptHost(settings, env.ENCRYPTION_KEY, accountId, SETTINGS_RECORD_ID);
  await env.DB.prepare(`INSERT INTO agent_settings(account_id, encrypted_payload, updated_at) VALUES(?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET encrypted_payload = excluded.encrypted_payload, updated_at = excluded.updated_at`)
    .bind(accountId, encrypted, Date.now()).run();
}

function validateMessages(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value) || value.length === 0) throw new APIError('对话消息不能为空。');
  if (value.length > 80) throw new APIError('对话消息过多，请先清空对话。');
  let total = 0;
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new APIError('对话消息格式无效。');
    const message = item as Record<string, unknown>;
    if (!['system', 'user', 'assistant', 'tool'].includes(String(message.role))) throw new APIError('对话消息角色无效。');
    if (message.content !== null && typeof message.content !== 'string') throw new APIError('对话消息内容无效。');
    if (typeof message.content === 'string') total += message.content.length;
    if (message.role === 'tool' && typeof message.tool_call_id !== 'string') throw new APIError('工具结果缺少调用 ID。');
    if (message.role === 'assistant' && message.tool_calls !== undefined) {
      if (!Array.isArray(message.tool_calls) || message.tool_calls.length > 20) throw new APIError('工具调用格式无效。');
    }
  }
  if (total > 400_000) throw new APIError('对话内容过大，请先清空对话。');
  return value as Array<Record<string, unknown>>;
}

function validateTools(value: unknown): Array<Record<string, unknown>> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) throw new APIError('工具定义数量无效。');
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new APIError('工具定义格式无效。');
    const tool = item as Record<string, unknown>;
    if (tool.type !== 'function') throw new APIError('只支持 function 工具。');
    const fn = tool.function as Record<string, unknown> | undefined;
    if (!fn || typeof fn.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(fn.name)) throw new APIError('工具名称无效。');
    if (fn.description !== undefined && typeof fn.description !== 'string') throw new APIError('工具描述无效。');
    if (fn.parameters !== undefined && (!fn.parameters || typeof fn.parameters !== 'object')) throw new APIError('工具参数格式无效。');
  }
  if (JSON.stringify(value).length > 64 * 1024) throw new APIError('工具定义过大。');
  return value as Array<Record<string, unknown>>;
}

function providerErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return '连接超时。';
    return error.message.slice(0, 200) || '网络错误。';
  }
  return '网络错误。';
}

async function testProvider(settings: AgentSettings): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(endpointFor(settings.baseUrl, 'models'), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new APIError(`无法连接模型服务：${providerErrorMessage(error)}`, 502);
  }
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw new APIError(`模型服务返回 ${response.status}${detail ? `：${detail}` : ''}`, 502);
  }
  const data = await response.json<{ data?: Array<{ id?: unknown }> }>();
  const models = Array.isArray(data.data)
    ? data.data.map((item) => item.id).filter((id): id is string => typeof id === 'string').slice(0, 50)
    : [];
  return json({ ok: true, models });
}

async function proxyChat(request: Request, env: Env, accountId: string): Promise<Response> {
  const settings = await loadSettings(env, accountId);
  if (!settings?.baseUrl || !settings.model) throw new APIError('请先在 Agent 设置中配置模型服务。', 409);
  const body = await readJSON(request, 512 * 1024);
  const messages = validateMessages(body.messages);
  const tools = validateTools(body.tools);
  const payload: Record<string, unknown> = {
    model: settings.model,
    messages,
    stream: body.stream !== false,
  };
  if (tools) {
    payload.tools = tools;
    payload.tool_choice = 'auto';
  }
  let response: Response;
  try {
    response = await fetch(endpointFor(settings.baseUrl, 'chat/completions'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: payload.stream ? 'text/event-stream' : 'application/json',
        ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: request.signal,
    });
  } catch (error) {
    if (request.signal.aborted) throw error;
    throw new APIError(`无法连接模型服务：${providerErrorMessage(error)}`, 502);
  }
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 2000);
    throw new APIError(`模型服务返回 ${response.status}${detail ? `：${detail}` : ''}`, 502);
  }
  if (!response.body) throw new APIError('模型服务没有返回内容。', 502);
  const contentType = response.headers.get('Content-Type')
    ?? (payload.stream ? 'text/event-stream; charset=utf-8' : 'application/json');
  return secureResponse(new Response(response.body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    },
  }));
}

export async function agentRoute(request: Request, env: Env, accountId: string, pathname: string): Promise<Response> {
  if (pathname === '/api/agent/settings') {
    if (request.method === 'GET') return json({ settings: view(await loadSettings(env, accountId)) });
    if (request.method === 'PUT') {
      const previous = await loadSettings(env, accountId);
      const settings = parseAgentSettings(await readJSON(request, 8 * 1024), previous ?? undefined);
      await storeSettings(env, accountId, settings);
      return json({ settings: view(settings) });
    }
    throw new APIError('不支持此请求方法。', 405);
  }
  if (pathname === '/api/agent/test') {
    if (request.method !== 'POST') throw new APIError('不支持此请求方法。', 405);
    const body = await readJSON(request, 8 * 1024);
    const previous = await loadSettings(env, accountId);
    // 允许用表单里尚未保存的值测试；留空字段沿用已保存设置。
    const draft = parseAgentSettings({
      baseUrl: body.baseUrl ?? previous?.baseUrl,
      model: body.model ?? previous?.model,
      apiKey: body.apiKey,
      permissionMode: body.permissionMode ?? previous?.permissionMode,
      maxSteps: body.maxSteps ?? previous?.maxSteps,
    }, previous ?? undefined);
    return testProvider(draft);
  }
  if (pathname === '/api/agent/chat') {
    if (request.method !== 'POST') throw new APIError('不支持此请求方法。', 405);
    return proxyChat(request, env, accountId);
  }
  throw new APIError('接口不存在。', 404);
}
