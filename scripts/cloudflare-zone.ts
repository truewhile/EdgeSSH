import type { CloudflareApi } from './cloudflare-api.ts';
import type { DeploymentSettings } from './deployment-config.ts';

export interface Zone { id: string; name: string }

const routerPermissionHint = '需要 API Token 的 区域（Zone）：读取（Read）与 区域（Zone）> Workers 路由（Workers Routes）：编辑（Edit），'
  + '并且 Token 的 Zone Resources 包含该主机名所在的 Zone；若不需要普通路由，删除 IS_ROUTER 变量改用 Workers 自定义域名。';

/**
 * 按 Wrangler 的规则把主机名解析到 Zone：先试完整主机名，再逐级去掉最左侧标签，
 * 只查询部署账户内的 Zone。返回 undefined 表示该账户看不到承载此主机名的 Zone。
 */
export async function findZoneForHostname(
  api: CloudflareApi,
  accountId: string,
  hostname: string,
): Promise<Zone | undefined> {
  const labels = hostname.split('.');
  while (labels.length > 1) {
    const name = labels.join('.');
    const zones = await api.request<Zone[]>(
      `/zones?name=${encodeURIComponent(name)}&account.id=${accountId}&per_page=1`,
    );
    if (zones.length) return zones[0];
    labels.shift();
  }
  return undefined;
}

/**
 * IS_ROUTER=true 时 Wrangler 会在 Zone 内写入 Workers 路由 `域名/*`，而这一步发生在上传 Worker、
 * 同步 workers.dev 开关之后。权限缺失时部署已经产生副作用（代码已更新、workers.dev 可能已关闭），
 * 对外却仍然没有入口，因此在上传前用同一组权限先读取该 Zone 的路由，把失败留在无副作用阶段。
 * 只做读取校验：路由写入权限不在探测阶段制造任何改动。
 */
export async function assertRouterZoneAccess(
  api: CloudflareApi,
  settings: Pick<DeploymentSettings, 'accountId'>,
  hostname: string,
): Promise<Zone> {
  let zone: Zone | undefined;
  try {
    zone = await findZoneForHostname(api, settings.accountId, hostname);
  } catch (error) {
    throw new Error(`无法按主机名查找 Zone：${error instanceof Error ? error.message : '未知错误'}`
      + `IS_ROUTER=true 的入口 ${hostname} 必须落在可访问的 Zone 内，${routerPermissionHint}`);
  }
  if (!zone) {
    throw new Error(`找不到 ${hostname} 所属的 Cloudflare Zone。IS_ROUTER=true 要求该域名由部署账户 ${settings.accountId} 的 Zone 托管，`
      + `且 Token 的 Zone Resources 包含该 Zone；只希望使用 Workers 自定义域名时请删除 IS_ROUTER 后重跑。`);
  }
  try {
    await api.request<{ id: string }[]>(`/zones/${zone.id}/workers/routes?per_page=1`);
  } catch (error) {
    throw new Error(`已找到 Zone ${zone.name}，但无法读取它的 Workers 路由：${error instanceof Error ? error.message : '未知错误'}`
      + routerPermissionHint);
  }
  return zone;
}
