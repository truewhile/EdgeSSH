import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// 静态资源缓存策略直接影响重复访问产生的 Worker 请求数，单独固定住这层行为。
const result = await build({
  stdin: {
    contents: "export * from './src/http-security.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { withAssetCaching } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
);

function asset(contentType: string, status = 200) {
  return new Response('body', { status, headers: { 'Content-Type': contentType } });
}

test('hashed build output is cached immutably', () => {
  const response = withAssetCaching(asset('application/javascript; charset=utf-8'), '/assets/index-CQqo00QP.js');
  assert.equal(response.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
  assert.equal(response.headers.get('Content-Type'), 'application/javascript; charset=utf-8');

  const css = withAssetCaching(asset('text/css'), '/assets/index-tkONPLL7.css');
  assert.equal(css.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');

  const longName = withAssetCaching(asset('application/javascript'), '/assets/file-list-BXTSZ63U.js');
  assert.equal(longName.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
});

test('theme entry points without a content hash are not cached as immutable', () => {
  // 没有哈希的文件在部署后可能被替换，长期缓存会让旧版本一直生效。
  for (const pathname of ['/assets/index.js', '/assets/app-1.js']) {
    const response = withAssetCaching(asset('application/javascript'), pathname);
    assert.equal(response.headers.get('Cache-Control'), 'public, max-age=86400');
  }
});

test('HTML and SPA routes always revalidate so new chunk names are picked up', () => {
  for (const pathname of ['/', '/dashboard', '/files']) {
    const response = withAssetCaching(asset('text/html; charset=utf-8'), pathname);
    assert.equal(response.headers.get('Cache-Control'), 'no-cache');
  }
});

test('other static files such as flags get a one-day cache', () => {
  const response = withAssetCaching(asset('image/svg+xml'), '/flags/de.svg');
  assert.equal(response.headers.get('Cache-Control'), 'public, max-age=86400');
});
