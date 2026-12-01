import { test, expect, type Page } from '@playwright/test';

const fingerprint = `SHA256:${'A'.repeat(43)}`;
const host = {
  id: 'alpha', name: 'Tokyo production', host: '192.0.2.10', port: 22, username: 'root',
  group: '测试主机', authMethod: 'password', initialCommand: '', termType: 'xterm-256color',
  encoding: 'utf-8', fingerprint, location: null, system: null, hasCredential: true, updatedAt: 1,
};

type ChatCall = { messages: Array<{ role: string; content: string }>; tools: unknown[] };
type Connection = Record<string, unknown>;

async function fixture(page: Page) {
  const chatCalls: ChatCall[] = [];
  const connections: Connection[] = [];
  let chatIndex = 0;
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    if (path === '/api/hosts' && method === 'GET') return route.fulfill({ json: { hosts: [host] } });
    if (path.endsWith('/credentials')) return route.fulfill({ json: { password: 'test-only-password' } });
    if (path === '/api/session') return route.fulfill({ json: { ticket: 'test-ticket', sessionId: crypto.randomUUID() } });
    if (path === '/api/agent/settings' && method === 'GET') {
      return route.fulfill({
        json: {
          settings: {
            configured: true, baseUrl: 'https://api.example.com/v1', model: 'test-model',
            hasApiKey: true, permissionMode: 'confirm', maxSteps: 8,
          },
        },
      });
    }
    if (path === '/api/agent/chat' && method === 'POST') {
      chatCalls.push(route.request().postDataJSON() as ChatCall);
      chatIndex += 1;
      const body = chatIndex === 1
        // 第一轮：模型要求执行一条命令，参数故意拆成两个流片段。
        ? [
          'data: {"choices":[{"delta":{"role":"assistant","content":"我先检查磁盘使用率。"}}]}',
          '',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"run_command","arguments":"{\\"hostId\\":\\"alpha\\","}}]}}]}',
          '',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"command\\":\\"df -h\\"}"}}]}}]}',
          '',
          'data: [DONE]',
          '',
        ].join('\n')
        // 第二轮：拿到工具结果后给最终答复。
        : [
          'data: {"choices":[{"delta":{"content":"磁盘使用率正常。"}}]}',
          '',
          'data: [DONE]',
          '',
        ].join('\n');
      return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body });
    }
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    if (path === '/api/keychain') return route.fulfill({ json: { keys: [] } });
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket('**/api/ssh?*', (ws) => {
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') return;
      const message = JSON.parse(raw) as Record<string, unknown>;
      if (message.type === 'connect') {
        connections.push(message);
        ws.send(JSON.stringify({ type: 'exec_output', stream: 'stdout', data: Buffer.from('Filesystem Size Used Avail Use%\n/dev/sda1 40G 12G 28G 30%\n').toString('base64') }));
        ws.send(JSON.stringify({ type: 'exec_result', exitCode: 0, signal: null }));
      }
    });
  });
  await page.goto('/');
  return { chatCalls, connections };
}

async function openWorkspaceAgent(page: Page) {
  await page.locator('#quick-connect').click();
  await expect(page.locator('body')).toHaveAttribute('data-view', 'workspace');
  // 快速连接会顺带打开连接面板，遮罩会覆盖右侧工具栏；先按 Esc 收起。
  if (await page.locator('#panel-scrim').isVisible()) await page.keyboard.press('Escape');
  await expect(page.locator('#panel-scrim')).toBeHidden();
  await page.locator('#agent-toggle').click();
  await expect(page.locator('#agent-panel')).toBeVisible();
  await expect(page.locator('#agent-toggle')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.agent-page [data-state]')).toContainText('test-model');
}

test('工作区右侧 AI 面板可配置模型、确认命令并通过 exec 通道执行', async ({ page }) => {
  const state = await fixture(page);
  await openWorkspaceAgent(page);

  await expect(page.locator('.agent-page [data-host-select]')).toHaveValue('alpha');
  await page.locator('.agent-page [data-input]').fill('检查这台机器的磁盘使用率。');
  await page.locator('.agent-page [data-send]').click();

  const approval = page.locator('.agent-tool').filter({ hasText: 'df -h' });
  await expect(approval).toBeVisible();
  await expect(approval.locator('[data-tool-status]')).toHaveText('等待确认');
  await approval.getByRole('button', { name: '允许一次' }).click();

  await expect(approval.locator('[data-tool-output]')).toContainText('/dev/sda1');
  await expect(approval.locator('[data-tool-status]')).toHaveText('完成');
  await expect(page.locator('.agent-message-assistant').last()).toContainText('磁盘使用率正常。');

  expect(state.connections).toHaveLength(1);
  expect(state.connections[0]).toMatchObject({
    type: 'connect', mode: 'exec', command: 'df -h', host: '192.0.2.10', expectedFingerprint: fingerprint,
  });
  expect(state.chatCalls).toHaveLength(2);
  expect(state.chatCalls[1].messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
  expect(state.chatCalls[1].messages.at(-1)?.content).toContain('/dev/sda1');
});

test('AI 设置对话框只显示 Key 已保存状态，不回传明文', async ({ page }) => {
  await fixture(page);
  await openWorkspaceAgent(page);
  await page.locator('.agent-page [data-settings]').click();
  const dialog = page.locator('.agent-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('input[name="baseUrl"]')).toHaveValue('https://api.example.com/v1');
  await expect(dialog.locator('input[name="model"]')).toHaveValue('test-model');
  await expect(dialog.locator('input[name="apiKey"]')).toHaveValue('');
  await expect(dialog.locator('input[name="apiKey"]')).toHaveAttribute('placeholder', '已保存；留空保持不变');
  await expect(dialog.locator('input[name="apiKey"]')).toHaveAttribute('type', 'password');
});

test('首页不再提供 AI Agent 入口', async ({ page }) => {
  await fixture(page);
  await expect(page.locator('#rail-agent')).toHaveCount(0);
  await expect(page.locator('.agent-page')).toBeHidden();
});
