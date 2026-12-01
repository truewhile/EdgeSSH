/**
 * Agent 侧的命令安全规则。
 *
 * 这是纵深防御的一部分，不是权限边界：真正的边界是每次执行前的确认
 * 和主机筛选。正则只做明显危险命令的快速拦截，不试图覆盖所有绕过方式。
 */

export interface CommandGuard {
  id: string;
  label: string;
  labelEn: string;
  test(command: string): boolean;
}

/** 解析 rm 的短选项组合，避免只用正则漏掉 `rm -fr /`、`rm -r -f /` 等写法。 */
function isDangerousRm(command: string): boolean {
  for (const segment of command.split(/[;&|\n]+/)) {
    const tokens = segment.trim().split(/\s+/);
    const index = tokens.findIndex((token) => token === 'rm' || token.endsWith('/rm'));
    if (index < 0) continue;
    const flags = new Set<string>();
    const targets: string[] = [];
    for (const token of tokens.slice(index + 1)) {
      if (token.startsWith('--')) { flags.add(token); continue; }
      if (token.startsWith('-') && token.length > 1) {
        for (const flag of token.slice(1)) flags.add(flag);
        continue;
      }
      targets.push(token);
    }
    const recursive = flags.has('r') || flags.has('R') || flags.has('--recursive');
    const force = flags.has('f') || flags.has('--force');
    if (!recursive || !force) continue;
    if (targets.some((target) => /^(?:\/|\/\*|~|~\/\*|\$HOME|\$\{HOME\})$/.test(target))) return true;
  }
  return false;
}

const regex = (pattern: RegExp) => (command: string): boolean => pattern.test(command);

export const COMMAND_GUARDS: readonly CommandGuard[] = [
  { id: 'rm-root', label: '递归删除根目录或家目录', labelEn: 'Recursive delete of / or home', test: isDangerousRm },
  { id: 'mkfs', label: '格式化文件系统', labelEn: 'Format a filesystem', test: regex(/\bmkfs(?:\.[a-z0-9]+)?\b/i) },
  { id: 'dd-disk', label: '直接写入磁盘设备', labelEn: 'Write raw data to a disk device', test: regex(/\bdd\b[^\n;&|]*\bof=\/dev\/(?:sd|nvme|vd|hd|mmcblk|xvd)/i) },
  { id: 'disk-redirect', label: '重定向写入磁盘设备', labelEn: 'Redirect output onto a disk device', test: regex(/>\s*\/dev\/(?:sd|nvme|vd|hd|mmcblk|xvd)/i) },
  { id: 'wipe-device', label: '擦除磁盘签名或丢弃块', labelEn: 'Wipe disk signatures or discard blocks', test: regex(/\b(?:wipefs|blkdiscard)\b/i) },
  { id: 'partition', label: '修改磁盘分区表', labelEn: 'Modify a disk partition table', test: regex(/\b(?:fdisk|parted|sgdisk)\s+(?:-[a-z]+\s+)*\/dev\//i) },
  { id: 'power', label: '关闭或重启主机', labelEn: 'Shut down or reboot the host', test: regex(/\b(?:shutdown|reboot|halt|poweroff)\b/i) },
  { id: 'init-zero', label: '切换到关机运行级别', labelEn: 'Switch to the shutdown runlevel', test: regex(/\b(?:init|telinit)\s+0\b/i) },
  { id: 'kill-init', label: '杀死 PID 1', labelEn: 'Kill PID 1', test: regex(/\bkill\s+-9\s+1(?:\s|$)/i) },
  { id: 'chmod-root', label: '把根目录改为全局可写', labelEn: 'Make / world-writable', test: regex(/\bchmod\s+(?:-[a-zA-Z]+\s+)*(?:777|a\+rwx)\s+\/(?:\s|$)/i) },
  { id: 'chown-root', label: '修改根目录属主', labelEn: 'Change ownership of /', test: regex(/\bchown\s+(?:-[a-zA-Z]+\s+)*[^\s]+\s+\/(?:\s|$)/i) },
  { id: 'userdel-root', label: '删除 root 用户', labelEn: 'Delete the root user', test: regex(/\b(?:userdel|deluser)\s+(?:-[a-zA-Z]+\s+)*root\b/i) },
  { id: 'fork-bomb', label: 'Fork 炸弹', labelEn: 'Fork bomb', test: regex(/:\(\)\s*\{[^}]*:\|:[^}]*\}\s*;\s*:/) },
  { id: 'mv-root', label: '移动根目录', labelEn: 'Move the root directory', test: regex(/\bmv\s+(?:-[a-zA-Z]+\s+)*\/(?:\s|$)/i) },
];

export interface CommandSafetyResult {
  blocked: boolean;
  rule?: CommandGuard;
}

export function checkCommandSafety(command: string): CommandSafetyResult {
  for (const rule of COMMAND_GUARDS) {
    if (rule.test(command)) return { blocked: true, rule };
  }
  return { blocked: false };
}

export const MIN_TIMEOUT_SECONDS = 5;
export const MAX_TIMEOUT_SECONDS = 300;
export const DEFAULT_TIMEOUT_SECONDS = 60;

export function clampTimeoutSeconds(value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return DEFAULT_TIMEOUT_SECONDS;
  return Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, Math.floor(number)));
}

/**
 * 模型上下文有限：保留输出头部和尾部，中间用截断标记代替。
 * 头部用于看命令回显与主要结果，尾部用于看错误和退出前状态。
 */
export function fitOutput(text: string, limit = 12_000): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const headLength = Math.floor(limit * 0.6);
  const tailLength = limit - headLength;
  return {
    text: `${text.slice(0, headLength)}\n\n…[truncated ${text.length - limit} characters]…\n\n${text.slice(-tailLength)}`,
    truncated: true,
  };
}
