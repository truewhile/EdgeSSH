import { test, expect } from '@playwright/test';
import { connectFiles, fileFixture } from './file-fixture';

test('命令预判：目录预读后给出路径候选，右方向键接受', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '键盘交互只在桌面布局验证');
  const fixture = await fileFixture(page, { shell: true });
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('#terminal-tools')).toBeVisible();
  await expect(page.locator('.xterm-screen')).toContainText('root@mock:/root#');

  // SFTP 就绪后应预读登录目录，用户还没打开文件面板也一样。
  await expect.poll(() => fixture.calls.some((call) => call.type === 'sftp_list' && call.path === '/root')).toBe(true);

  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('cat /root/RE');
  const ghost = page.locator('.terminal-autocomplete-ghost');
  await expect(ghost).toBeVisible();
  await expect(ghost).toHaveText('ADME.md');

  await page.keyboard.press('ArrowRight');
  await expect.poll(() => fixture.calls
    .filter((call) => call.type === 'input')
    .map((call) => call.data)
    .join('')).toContain('cat /root/README.md');
});

test('二级命令提示：docker r 列出子命令与中文说明，右方向键补全', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '键盘交互只在桌面布局验证');
  const fixture = await fileFixture(page, { shell: true });
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('#terminal-tools')).toBeVisible();
  await expect(page.locator('.xterm-screen')).toContainText('root@mock:/root#');

  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('docker r');

  const popup = page.locator('.terminal-autocomplete-popup');
  await expect(popup).toBeVisible();
  const items = popup.locator('.terminal-autocomplete-item');
  await expect(items).toHaveCount(5);
  await expect(items.nth(0)).toContainText('rename');
  await expect(items.nth(0)).toContainText('重命名容器');
  await expect(items.nth(4)).toContainText('run');
  await expect(items.nth(4)).toContainText('在新容器中运行命令');
  await expect(items.nth(0).locator('.terminal-autocomplete-item-badge')).toHaveText('S');

  await page.keyboard.press('ArrowRight');
  await expect.poll(() => fixture.calls
    .filter((call) => call.type === 'input')
    .map((call) => call.data)
    .join('')).toContain('docker rename');
});

test('选中候选后第一次回车只补全，不执行', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '键盘交互只在桌面布局验证');
  const fixture = await fileFixture(page, { shell: true });
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('.xterm-screen')).toContainText('root@mock:/root#');

  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('docker r');
  const popup = page.locator('.terminal-autocomplete-popup');
  await expect(popup.locator('.terminal-autocomplete-item')).toHaveCount(5);

  const inputs = () => fixture.calls.filter((call) => call.type === 'input').map((call) => call.data).join('');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(popup).toBeHidden();
  await expect.poll(inputs).toContain('docker rename');
  expect(inputs()).not.toContain('\r');

  // 再按一次回车才真正提交给 Shell。
  await page.keyboard.press('Enter');
  await expect.poll(inputs).toContain('\r');
});

test('删掉输入再重新输入同一前缀仍会出现提示', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '键盘交互只在桌面布局验证');
  await fileFixture(page, { shell: true });
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('.xterm-screen')).toContainText('root@mock:/root#');
  await page.locator('.xterm-helper-textarea').focus();

  await page.keyboard.type('d');
  await expect(page.locator('.terminal-autocomplete-popup')).toBeVisible();
  await page.keyboard.press('Backspace');
  await expect(page.locator('.terminal-autocomplete-popup')).toBeHidden();
  await page.keyboard.type('d');
  await expect(page.locator('.terminal-autocomplete-popup')).toBeVisible();
  await expect(page.locator('.terminal-autocomplete-ghost')).toHaveText('ate');
});

test('删除键中断后继续输入仍会恢复提示', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '键盘交互只在桌面布局验证');
  await fileFixture(page, { shell: true });
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('.xterm-screen')).toContainText('root@mock:/root#');
  await page.locator('.xterm-helper-textarea').focus();

  await page.keyboard.type('d');
  await expect(page.locator('.terminal-autocomplete-popup')).toBeVisible();
  // Delete 发送 ESC[3~：旧实现会把按键缓冲区永久标记为不可信，之后完全静默。
  await page.keyboard.press('Delete');
  await expect(page.locator('.terminal-autocomplete-popup')).toBeHidden();
  await page.keyboard.type('ocker co');
  const items = page.locator('.terminal-autocomplete-popup .terminal-autocomplete-item');
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toContainText('commit');
  await expect(items.nth(1)).toContainText('compose');
  await expect(items.nth(2)).toContainText('container');
});

test('远端整行改写（Ctrl-U / 历史召回）后提示会跟随真实行重算', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '键盘交互只在桌面布局验证');
  await fileFixture(page, { shell: true });
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('.xterm-screen')).toContainText('root@mock:/root#');
  await page.locator('.xterm-helper-textarea').focus();

  await page.keyboard.type('docker co');
  const items = page.locator('.terminal-autocomplete-popup .terminal-autocomplete-item');
  await expect(items).toHaveCount(3);

  // 不经过 xterm 直接发给远端：模拟工具栏 Ctrl-U / 方向键历史召回。
  await page.evaluate(() => (window as unknown as { wssh: { send(data: string): void } }).wssh.send('\x15'));
  await expect(page.locator('.terminal-autocomplete-popup')).toBeHidden();

  await page.evaluate(() => (window as unknown as { wssh: { send(data: string): void } }).wssh.send('docker co'));
  await expect(page.locator('.terminal-autocomplete-popup .terminal-autocomplete-item')).toHaveCount(3);
  await expect(page.locator('.terminal-autocomplete-ghost')).toHaveText('mmit');
});

test('目录预读：cd 进入新目录后自动预读该目录', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '键盘交互只在桌面布局验证');
  const fixture = await fileFixture(page, { shell: true });
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('.xterm-screen')).toContainText('root@mock:/root#');

  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('cd /root/de');
  await expect(page.locator('.terminal-autocomplete-ghost')).toHaveText('ploy/');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');

  await expect.poll(() => fixture.calls.some((call) => call.type === 'sftp_list' && call.path === '/root/deploy')).toBe(true);
});

test('命令记录：回车后写入历史，侧栏可搜索、填入和执行', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '键盘交互只在桌面布局验证');
  const fixture = await fileFixture(page, { shell: true });
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('.xterm-screen')).toContainText('root@mock:/root#');

  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('pwd');
  await page.keyboard.press('Enter');
  await page.keyboard.type('ls -lah');
  await page.keyboard.press('Enter');

  await page.locator('#command-history-tab').click();
  const panel = page.locator('#command-history-panel');
  await expect(panel).toBeVisible();
  await expect(panel.locator('.command-history-row')).toHaveCount(2);
  await expect(panel.locator('.command-history-command').first()).toHaveText('ls -lah');

  // 搜索只保留匹配项。
  await panel.locator('.command-history-search-input').fill('pwd');
  await expect(panel.locator('.command-history-row')).toHaveCount(1);
  await expect(panel.locator('.command-history-command').first()).toHaveText('pwd');

  // 填入：只发送命令，不回车。
  await panel.locator('[data-action="insert"]').first().click();
  await expect.poll(() => fixture.calls.at(-1)).toMatchObject({ type: 'input', data: 'pwd' });

  // 执行：命令后跟回车。
  await panel.locator('[data-action="run"]').first().click();
  await expect.poll(() => fixture.calls.at(-1)).toMatchObject({ type: 'input', data: 'pwd\r' });

  // 单条删除。
  await panel.locator('[data-action="remove"]').first().click();
  await expect(panel.locator('.command-history-row')).toHaveCount(0);
});

test('命令预判开关会立即收起提示并可再次开启', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '键盘交互只在桌面布局验证');
  await fileFixture(page, { shell: true });
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('.xterm-screen')).toContainText('root@mock:/root#');

  const toggle = page.locator('#terminal-autocomplete');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('cat /root/RE');
  await expect(page.locator('.terminal-autocomplete-ghost')).toBeVisible();

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.terminal-autocomplete-ghost')).toBeHidden();

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('A');
  await expect(page.locator('.terminal-autocomplete-ghost')).toBeVisible();
});

test('命令编辑器发送的命令也会写入命令记录', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '键盘交互只在桌面布局验证');
  await fileFixture(page, { shell: true });
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('.xterm-screen')).toContainText('root@mock:/root#');

  await page.locator('#command-editor-toggle').click();
  await page.locator('#command-editor-input').fill('uname -a\ndf -h');
  await page.locator('#command-editor-send').click();

  await page.locator('#command-history-tab').click();
  const panel = page.locator('#command-history-panel');
  await expect(panel.locator('.command-history-row')).toHaveCount(2);
  await expect(panel).toContainText('uname -a');
  await expect(panel).toContainText('df -h');
});

test('窄屏通过命令记录侧栏切换命令预判', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', '只在窄屏验证工具栏按钮被隐藏后的入口');
  await fileFixture(page, { shell: true });
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('#terminal-autocomplete')).toBeHidden();

  await page.locator('#command-history-tab').click();
  const prediction = page.locator('#command-history-panel .command-history-scope').filter({ hasText: '命令预判' }).locator('input');
  await expect(prediction).toBeChecked();
  await prediction.uncheck();
  expect(await page.evaluate(() => localStorage.getItem('workers-webssh.terminal-autocomplete'))).toBe('off');
  await prediction.check();
  expect(await page.evaluate(() => localStorage.getItem('workers-webssh.terminal-autocomplete'))).toBe('on');
});
