import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CloudflareApi } from '../scripts/cloudflare-api.ts';
import { assertRouterZoneAccess, findZoneForHostname } from '../scripts/cloudflare-zone.ts';

const accountId = 'b'.repeat(32);
const zone = { id: 'f'.repeat(32), name: 'linkmy.fun' };

function json(result: unknown, success = true): Response {
  return Response.json({ success, result });
}

/** 记录请求并按主机名返回 Zone；用于确认只会发生只读调用，且按标签逐级回退。 */
function zoneFetcher(zonesByName: Record<string, unknown[]>, routesHandler?: (url: string) => Response): { fetcher: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    assert.equal(init?.method, 'GET');
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer test-token-not-a-real-credential');
    if (url.includes('/workers/routes')) {
      return routesHandler?.(url) ?? json([]);
    }
    const name = new URL(url).searchParams.get('name')!;
    return json(zonesByName[name] ?? []);
  };
  return { fetcher, calls };
}

test('hostname resolves to the closest zone the account manages', async () => {
  const { fetcher, calls } = zoneFetcher({ 'linkmy.fun': [zone] });
  const api = new CloudflareApi('test-token-not-a-real-credential', fetcher);
  assert.deepEqual(await findZoneForHostname(api, accountId, 'ssh.linkmy.fun'), zone);
  assert.deepEqual(calls, [
    `https://api.cloudflare.com/client/v4/zones?name=ssh.linkmy.fun&account.id=${accountId}&per_page=1`,
    `https://api.cloudflare.com/client/v4/zones?name=linkmy.fun&account.id=${accountId}&per_page=1`,
  ]);
});

test('hostname outside every managed zone is not guessed', async () => {
  const { fetcher, calls } = zoneFetcher({});
  const api = new CloudflareApi('test-token-not-a-real-credential', fetcher);
  assert.equal(await findZoneForHostname(api, accountId, 'a.b.example.com'), undefined);
  assert.equal(calls.length, 3);
});

test('router mode stops before uploading when the zone cannot be read', async () => {
  const fetcher: typeof fetch = async (_input, init) => {
    assert.equal(init?.method, 'GET');
    return new Response('private upstream details', { status: 403 });
  };
  const api = new CloudflareApi('test-token-not-a-real-credential', fetcher);
  await assert.rejects(assertRouterZoneAccess(api, { accountId }, 'ssh.linkmy.fun'), (error: Error) => {
    assert.match(error.message, /IS_ROUTER=true/);
    assert.match(error.message, /Zone/);
    assert.equal(error.message.includes('private upstream details'), false);
    return true;
  });
});

test('router mode stops before uploading when the hostname has no zone in the account', async () => {
  const { fetcher } = zoneFetcher({});
  const api = new CloudflareApi('test-token-not-a-real-credential', fetcher);
  await assert.rejects(assertRouterZoneAccess(api, { accountId }, 'ssh.linkmy.fun'), /找不到 ssh\.linkmy\.fun 所属的 Cloudflare Zone/);
});

test('router mode stops before uploading when Workers routes cannot be read', async () => {
  const { fetcher, calls } = zoneFetcher({ 'linkmy.fun': [zone] }, () => new Response('', { status: 403 }));
  const api = new CloudflareApi('test-token-not-a-real-credential', fetcher);
  await assert.rejects(assertRouterZoneAccess(api, { accountId }, 'ssh.linkmy.fun'), (error: Error) => {
    assert.match(error.message, /Zone linkmy\.fun/);
    assert.match(error.message, /Workers 路由/);
    return true;
  });
  assert.deepEqual(calls.at(-1), `https://api.cloudflare.com/client/v4/zones/${zone.id}/workers/routes?per_page=1`);
});

test('router mode proceeds with read-only checks when the zone is writable', async () => {
  const { fetcher, calls } = zoneFetcher({ 'linkmy.fun': [zone] });
  const api = new CloudflareApi('test-token-not-a-real-credential', fetcher);
  assert.deepEqual(await assertRouterZoneAccess(api, { accountId }, 'ssh.linkmy.fun'), zone);
  assert.equal(calls.length, 3);
});
