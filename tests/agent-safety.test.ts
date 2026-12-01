import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clampTimeoutSeconds,
  checkCommandSafety,
  fitOutput,
  MAX_TIMEOUT_SECONDS,
  MIN_TIMEOUT_SECONDS,
} from '../frontend/src/agent-safety.ts';

test('blocks destructive root and disk commands', () => {
  for (const command of [
    'rm -rf /',
    'rm -fr /',
    'sudo rm -r -f /',
    'rm -rf ~',
    'rm -rf $HOME',
    'mkfs.ext4 /dev/sda1',
    'dd if=/dev/zero of=/dev/nvme0n1 bs=1M',
    'echo x > /dev/sda',
    'wipefs -a /dev/sdb',
    'fdisk /dev/sdb',
    'shutdown -h now',
    'reboot',
    ':(){ :|:& };:',
    'chmod -R 777 /',
    'chown -R nobody /',
    'userdel root',
  ]) {
    assert.equal(checkCommandSafety(command).blocked, true, command);
  }
});

test('allows ordinary project and log cleanup', () => {
  for (const command of [
    'rm -rf ./dist',
    'rm -rf /var/log/app/old',
    'rm -f /tmp/report.txt',
    'docker system df',
    'systemctl status nginx',
    'journalctl -u nginx -n 50 --no-pager',
    'chmod 755 /opt/app/bin/run',
    'df -h /',
  ]) {
    assert.equal(checkCommandSafety(command).blocked, false, command);
  }
});

test('clamps command timeouts to the supported range', () => {
  assert.equal(clampTimeoutSeconds(undefined), 60);
  assert.equal(clampTimeoutSeconds('15'), 15);
  assert.equal(clampTimeoutSeconds(-5), MIN_TIMEOUT_SECONDS);
  assert.equal(clampTimeoutSeconds(10_000), MAX_TIMEOUT_SECONDS);
  assert.equal(clampTimeoutSeconds(Number.NaN), 60);
});

test('keeps the head and tail of oversized output', () => {
  const text = `${'a'.repeat(8000)}${'b'.repeat(8000)}`;
  const fitted = fitOutput(text, 1000);
  assert.equal(fitted.truncated, true);
  assert.ok(fitted.text.startsWith('a'.repeat(100)));
  assert.ok(fitted.text.endsWith('b'.repeat(100)));
  assert.ok(fitted.text.includes('[truncated'));
  assert.equal(fitOutput('short', 1000).truncated, false);
});
