/**
 * 本地 UI 调试用的最小后端。
 *
 * 只实现登录态、主机列表、会话票据、SSH 回显与补全、SFTP 目录读取，
 * 不连接真实服务器，也不参与生产部署。配合 `npm run dev:web` 使用：
 *   http://127.0.0.1:5173
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.MOCK_PORT || 8787);
const PROMPT = 'root@edge-demo:~# ';
const FINGERPRINT = `SHA256:${'A'.repeat(43)}`;

const hosts = [{
  id: 'dev-local',
  name: '本地演示主机',
  group: '本地调试',
  host: '127.0.0.1',
  port: 22,
  username: 'root',
  authMethod: 'password',
  initialCommand: '',
  termType: 'xterm-256color',
  encoding: 'utf-8',
  fingerprint: FINGERPRINT,
  location: null,
  system: { family: 'linux', distribution: 'debian', name: 'Debian GNU/Linux', version: '12', architecture: 'x86_64' },
  hasCredential: true,
  updatedAt: Date.now(),
}];

const snippets = [
  ['查看当前目录', 'pwd'],
  ['列出文件（含隐藏文件）', 'ls -lah'],
  ['查看磁盘空间', 'df -h'],
  ['查看目录大小', 'du -sh ./*'],
  ['查看内存使用', 'free -h'],
  ['查看系统负载', 'uptime'],
  ['查看 CPU 占用最高的进程', 'ps aux --sort=-%cpu | head -n 11'],
  ['查看监听端口', 'ss -tuln'],
  ['查看 IP 地址', 'ip -brief address'],
  ['查看系统与内核', 'uname -a'],
].map(([name, command], index) => ({ id: `dev-snippet-${index}`, name, command, updatedAt: Date.now() }));

const directories = new Map([
  ['/', [{ name: 'root', type: 'directory' }]],
  ['/root', [
    { name: 'deploy', type: 'directory' },
    { name: 'README.md', type: 'file', size: 2480 },
    { name: 'nginx.conf', type: 'file', size: 512 },
  ]],
  ['/root/deploy', [{ name: 'docker-compose.yml', type: 'file', size: 640 }]],
]);

const entry = (value) => ({
  size: 0,
  mtime: 1_790_100_000,
  permissions: value.type === 'directory' ? '0755' : '0644',
  owner: 'root',
  group: 'root',
  ...value,
});

// 只用于 Tab 补全演示：第一级命令 -> 常见子命令。
const SUBCOMMANDS = {
  docker: ['attach', 'build', 'commit', 'compose', 'container', 'cp', 'create', 'diff', 'events', 'exec',
    'export', 'history', 'image', 'images', 'import', 'info', 'inspect', 'kill', 'load', 'login', 'logout',
    'logs', 'network', 'node', 'pause', 'plugin', 'port', 'ps', 'pull', 'push', 'rename', 'restart', 'rm',
    'rmi', 'run', 'save', 'search', 'start', 'stats', 'stop', 'swarm', 'system', 'tag', 'top', 'unpause',
    'update', 'version', 'volume', 'wait'],
  'docker-compose': ['build', 'config', 'down', 'exec', 'logs', 'ls', 'pause', 'ps', 'pull', 'push',
    'restart', 'rm', 'run', 'scale', 'start', 'stop', 'top', 'unpause', 'up'],
  git: ['add', 'bisect', 'blame', 'branch', 'checkout', 'cherry-pick', 'clean', 'clone', 'commit', 'config',
    'diff', 'fetch', 'grep', 'init', 'log', 'merge', 'pull', 'push', 'rebase', 'reflog', 'remote', 'reset',
    'restore', 'revert', 'rm', 'show', 'stash', 'status', 'submodule', 'switch', 'tag', 'worktree'],
  kubectl: ['apply', 'config', 'cp', 'create', 'delete', 'describe', 'edit', 'exec', 'explain', 'get',
    'logs', 'port-forward', 'rollout', 'scale', 'set', 'top', 'version', 'wait'],
  systemctl: ['cat', 'daemon-reload', 'disable', 'enable', 'is-active', 'is-enabled', 'list-units',
    'reload', 'restart', 'show', 'start', 'status', 'stop'],
  apt: ['autoremove', 'clean', 'full-upgrade', 'install', 'list', 'purge', 'remove', 'search', 'show', 'update', 'upgrade'],
};

const inputHistory = [];
const inputHistoryIndex = { value: 0 };

function longestCommonPrefix(values) {
  if (!values.length) return '';
  let prefix = values[0];
  for (const value of values.slice(1)) {
    while (!value.startsWith(prefix)) prefix = prefix.slice(0, -1);
    if (!prefix) break;
  }
  return prefix;
}

function execute(line) {
  const trimmed = line.trim();
  if (!trimmed) return '';
  const [name, ...args] = trimmed.split(/\s+/);
  switch (name) {
    case 'pwd': return '/root\r\n';
    case 'whoami': return 'root\r\n';
    case 'echo': return `${args.join(' ')}\r\n`;
    case 'ls': return 'README.md  deploy/  nginx.conf\r\n';
    case 'uname': return 'Linux edge-demo 6.1.0-18-amd64 #1 SMP PREEMPT_DYNAMIC Debian 6.1.119-1 x86_64 GNU/Linux\r\n';
    case 'df': return 'Filesystem      Size  Used Avail Use% Mounted on\r\n/dev/vda1        40G   12G   26G  32% /\r\n';
    case 'free': return '               total        used        free      shared  buff/cache   available\r\nMem:           3.8Gi       1.2Gi       1.4Gi        16Mi       1.2Gi       2.3Gi\r\n';
    case 'uptime': return ' 17:20:01 up 2 days,  3:14,  1 user,  load average: 0.08, 0.12, 0.10\r\n';
    case 'docker': {
      const [subcommand] = args;
      if (subcommand === 'ps') {
        return 'CONTAINER ID   IMAGE          COMMAND                  CREATED       STATUS       PORTS     NAMES\r\n8f2c1d4e9a01   nginx:latest   "/docker-entrypoint.…"   2 hours ago   Up 2 hours   80/tcp    web\r\n';
      }
      if (subcommand === 'images') return 'REPOSITORY   TAG       IMAGE ID       CREATED       SIZE\r\nnginx        latest    5ef79149e0ec   2 weeks ago   187MB\r\n';
      return `docker: '${subcommand ?? ''}' is not a docker command.\r\n`;
    }
    default: return `bash: ${name}: command not found\r\n`;
  }
}

const json = (response, body, status = 200) => {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
};

const server = http.createServer((request, response) => {
  const url = new URL(request.url, `http://${request.headers.host}`);
  const path = url.pathname;
  if (path === '/api/auth/me') return json(response, { account: { username: 'dev@local' } });
  if (path === '/api/session' && request.method === 'POST') {
    return json(response, { ticket: 'dev-ticket', sessionId: randomUUID() });
  }
  if (path === '/api/hosts') return json(response, { hosts });
  if (path === '/api/snippets') return json(response, { snippets });
  if (path === '/api/forward-rules') return json(response, { rules: [] });
  if (/^\/api\/hosts\/[^/]+\/credentials$/.test(path)) return json(response, { password: 'dev-password' });
  if (path.startsWith('/api/hosts/')) return json(response, { host: hosts[0] });
  return json(response, { error: 'Not found' }, 404);
});

const sshServer = new WebSocketServer({ noServer: true });
const sftpServer = new WebSocketServer({ noServer: true });
const processServer = new WebSocketServer({ noServer: true });

server.on('upgrade', (request, socket, head) => {
  const { pathname } = new URL(request.url, 'http://localhost');
  const target = pathname === '/api/ssh' ? sshServer
    : pathname === '/api/sftp' ? sftpServer
      : pathname === '/api/processes' ? processServer
        : null;
  if (!target) {
    socket.destroy();
    return;
  }
  target.handleUpgrade(request, socket, head, (ws) => target.emit('connection', ws, request));
});

sshServer.on('connection', (ws) => {
  let line = '';
  let historyAt = -1;
  const write = (text) => {
    if (ws.readyState === ws.OPEN) ws.send(Buffer.from(text, 'utf8'));
  };
  const prompt = () => write(PROMPT);
  const redraw = () => write(`\r\x1b[2K${PROMPT}${line}`);

  const complete = (word) => {
    const command = line.trimStart().split(/\s+/)[0] ?? '';
    const candidates = SUBCOMMANDS[command];
    if (!candidates) return null;
    const matches = candidates.filter((name) => name.startsWith(word));
    if (!matches.length) return null;
    if (matches.length === 1) return { value: matches[0] };
    const common = longestCommonPrefix(matches);
    if (common.length > word.length) return { value: common };
    return { list: matches };
  };

  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (message.type === 'connect') {
      setTimeout(() => {
        ws.send(JSON.stringify({ type: 'ready' }));
        ws.send(JSON.stringify({ type: 'sftp_attach', url: '/api/sftp?session=dev&token=dev' }));
        prompt();
      }, 150);
      return;
    }
    if (message.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    if (message.type !== 'input' || typeof message.data !== 'string') return;

    const data = message.data;
    if (data === '\r') {
      write('\r\n');
      if (line.trim()) {
        inputHistory.push(line);
        const output = execute(line);
        if (output) write(output);
      }
      line = '';
      historyAt = -1;
      prompt();
      return;
    }
    if (data === '\x03') {
      write('^C\r\n');
      line = '';
      historyAt = -1;
      prompt();
      return;
    }
    if (data === '\x15') {
      line = '';
      write('\r\x1b[2K');
      prompt();
      return;
    }
    if (data === '\x7f' || data === '\b') {
      if (line) {
        line = Array.from(line).slice(0, -1).join('');
        write('\b \b');
      } else {
        write('\x07');
      }
      return;
    }
    if (data === '\t') {
      const word = line.split(/\s+/).pop() ?? '';
      if (!/\s/.test(line.trimStart())) {
        write('\x07');
        return;
      }
      const result = complete(word);
      if (!result) {
        write('\x07');
      } else if (result.value) {
        const addition = result.value.slice(word.length);
        line += addition;
        write(addition);
      } else {
        write(`\r\n${result.list.join('  ')}\r\n`);
        redraw();
      }
      return;
    }
    if (data.includes('\x1b[200~')) {
      const pasted = data.replace(/\x1b\[200~/g, '').replace(/\x1b\[201~/g, '');
      line += pasted;
      write(pasted);
      return;
    }
    if (data.startsWith('\x1b')) {
      if (data === '\x1b[A') {
        if (inputHistory.length) {
          if (historyAt < 0) historyAt = inputHistory.length;
          historyAt = Math.max(0, historyAt - 1);
          line = inputHistory[historyAt] ?? '';
          redraw();
        }
      } else if (data === '\x1b[B') {
        if (historyAt >= 0) {
          historyAt += 1;
          line = historyAt >= inputHistory.length ? '' : inputHistory[historyAt] ?? '';
          if (historyAt >= inputHistory.length) historyAt = -1;
          redraw();
        }
      }
      return;
    }
    line += data;
    write(data);
  });
});

sftpServer.on('connection', (ws) => {
  const send = (value) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(value));
  };
  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (message.type === 'sftp_init') {
      send({ type: 'sftp_ready', cwd: '/root', version: 3 });
      return;
    }
    if (message.type === 'sftp_list') {
      const entries = (directories.get(message.path) ?? []).map(entry);
      send({ type: 'sftp_list_result', requestId: message.requestId, path: message.path, entries });
      return;
    }
    if (message.type === 'sftp_upload_end' || message.type === 'sftp_mkdir'
      || message.type === 'sftp_rename' || message.type === 'sftp_delete' || message.type === 'sftp_rmdir') {
      send({ type: `${message.type}_result`, requestId: message.requestId });
      return;
    }
    if (typeof message.requestId === 'string') {
      send({ type: 'sftp_error', requestId: message.requestId, message: '本地演示后端不支持此操作' });
    }
  });
});

// 进程监控面板没有数据源，保持连接但不发送采样。
processServer.on('connection', () => {});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[dev-mock] http + ws listening on http://127.0.0.1:${PORT}`);
  console.log('[dev-mock] open http://127.0.0.1:5173 and connect the “本地演示主机” host');
});
