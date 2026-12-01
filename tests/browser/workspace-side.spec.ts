import { test, expect, type Page } from '@playwright/test';
import { connectFiles, fileFixture } from './file-fixture';

/** 进入工作台：右侧栏图标轨道只在终端工作台里出现。 */
async function workspace(page: Page) {
  await fileFixture(page);
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('body')).toHaveAttribute('data-view', 'workspace');
}

const railIds = ['file-manager-tab', 'process-manager-tab', 'command-history-tab', 'event-toggle', 'command-editor-toggle', 'snippet-toggle'];

test('右侧栏只显示图标，点击后向左弹出对应面板', async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await workspace(page);

  // 默认收起：只显示图标轨道，点击后才展开面板。
  const card = page.locator('#terminal-card');
  await expect(card).not.toHaveClass(/workspace-panel-open/);
  const railWidth = (await page.locator('#workspace-side').boundingBox())!.width;
  expect(railWidth).toBeLessThan(60);
  if (testInfo.project.name === 'desktop') {
    const pane = (await page.locator('.terminal-pane').boundingBox())!;
    expect(pane.width).toBeGreaterThan(300);
  }

  for (const id of railIds) await expect(page.locator(`#${id}`)).toBeVisible();
  // 图标按钮不显示文字标签。
  for (const id of railIds) expect((await page.locator(`#${id}`).innerText()).trim()).toBe('');

  const expected: Record<string, string> = {
    'process-manager-tab': 'process-manager-panel',
    'command-history-tab': 'command-history-panel',
    'event-toggle': 'event-log',
    'command-editor-toggle': 'command-editor',
  };
  // 侧栏展开有 220ms 布局过渡；等宽度稳定后再测量。
  const settle = (min: number) => expect.poll(async () =>
    (await page.locator('#workspace-side').boundingBox())!.width).toBeGreaterThan(min);

  for (const [tab, panelId] of Object.entries(expected)) {
    await page.locator(`#${tab}`).click();
    await expect(card).toHaveClass(/workspace-panel-open/);
    await expect(page.locator(`#${panelId}`)).toBeVisible();
    await expect(page.locator(`#${tab}`)).toHaveAttribute('aria-selected', 'true');
    await settle(60);
    // 图标轨道钉在卡片最右侧，面板从轨道左边弹出，而不是把图标挤到左边。
    const aside = (await page.locator('#workspace-side').boundingBox())!;
    const rail = (await page.locator('.side-rail').boundingBox())!;
    const strip = (await page.locator('.terminal-pane').boundingBox())!;
    const panel = (await page.locator(`#${panelId}`).boundingBox())!;
    expect(aside.x).toBeGreaterThanOrEqual(strip.x + strip.width - 1);
    expect(rail.x + rail.width).toBeGreaterThanOrEqual(aside.x + aside.width - 1);
    expect(rail.width).toBeGreaterThan(40);
    expect(panel.x).toBeGreaterThanOrEqual(aside.x - 1);
    expect(panel.x + panel.width).toBeLessThanOrEqual(rail.x + 1);
    // 再次点击同一图标收起。
    await page.locator(`#${tab}`).click();
    await expect(page.locator(`#${panelId}`)).toBeHidden();
    await expect(card).not.toHaveClass(/workspace-panel-open/);
  }

  // 文件管理面板会被独立文件页借用，单独验证它也能在侧栏内打开。
  await page.locator('#file-manager-tab').click();
  await expect(page.locator('#file-manager-panel')).toBeVisible();
  await expect(page.locator('#file-manager-panel')).toHaveAttribute('role', 'tabpanel');
  const fmSide = (await page.locator('#workspace-side').boundingBox())!;
  const fmRail = (await page.locator('.side-rail').boundingBox())!;
  const fmBox = (await page.locator('#file-manager-panel').boundingBox())!;
  expect(fmBox.x).toBeGreaterThanOrEqual(fmSide.x - 1);
  expect(fmBox.x + fmBox.width).toBeLessThanOrEqual(fmRail.x + 1);
  await page.locator('#file-manager-tab').click();

  await page.locator('#snippet-toggle').click();
  await expect(page.locator('#side-snippets #snippet-panel')).toBeVisible();
  expect(errors).toEqual([]);
});

test('侧栏宽度可拖动调整并在刷新后保留', async ({ page }, testInfo) => {
  // 窄屏上侧栏按视口宽度取 86vw，拖动没有意义。
  test.skip(testInfo.project.name !== 'desktop', '只在桌面端验证拖动宽度');
  await workspace(page);
  await page.locator('#file-manager-tab').click();
  await expect(page.locator('#terminal-card')).toHaveClass(/workspace-panel-open/);
  const resizer = page.locator('#side-resizer');
  await expect(resizer).toBeVisible();

  const before = (await page.locator('#workspace-side').boundingBox())!;
  // 把手必须贴在侧栏左边界上，否则拿不到它去拖动。
  const handle = (await resizer.boundingBox())!;
  const firstPanel = (await page.locator('#file-manager-panel').boundingBox())!;
  expect(Math.abs(handle.x - before.x)).toBeLessThanOrEqual(2);
  expect(firstPanel.x).toBeGreaterThanOrEqual(handle.x + handle.width - 1);
  const grab = async () => {
    const box = (await resizer.boundingBox())!;
    return { x: box.x + 3, y: box.y + box.height / 2 };
  };

  // 向左拖动：侧栏变宽。
  let at = await grab();
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x - 120, at.y, { steps: 8 });
  await page.mouse.up();
  const wider = (await page.locator('#workspace-side').boundingBox())!;
  expect(wider.width).toBeGreaterThan(before.width + 60);

  // 向右拖动：侧栏变窄，但不会窄于最小宽度。
  at = await grab();
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + 3000, at.y, { steps: 8 });
  await page.mouse.up();
  const narrowest = (await page.locator('#workspace-side').boundingBox())!;
  expect(narrowest.width).toBeLessThan(wider.width);
  const min = Number(await resizer.getAttribute('aria-valuemin'));
  expect(narrowest.width).toBeGreaterThanOrEqual(min - 1);

  // 键盘调整同样生效。
  await resizer.focus();
  await page.keyboard.press('End');
  await expect.poll(async () => (await page.locator('#workspace-side').boundingBox())!.width)
    .toBeGreaterThan(narrowest.width + 100);

  // 刷新后恢复保存的宽度。
  const chosen = Number(await resizer.getAttribute('aria-valuenow'));
  await page.reload();
  await workspace(page);
  await page.locator('#file-manager-tab').click();
  await expect(page.locator('#terminal-card')).toHaveClass(/workspace-panel-open/);
  const restored = Number(await page.locator('#side-resizer').getAttribute('aria-valuenow'));
  expect(Math.abs(restored - chosen)).toBeLessThanOrEqual(2);
});
