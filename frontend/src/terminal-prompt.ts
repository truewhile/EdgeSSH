import type { Terminal } from '@xterm/xterm';
import { COMMON_SHELL_COMMAND_NAMES } from './shell-commands.ts';
import { sliceByCells } from './terminal-cells.ts';

export interface PromptState {
  /** 光标是否停在可编辑的 Shell 提示符行上。 */
  isAtPrompt: boolean;
  /** 提示符本身（不含用户输入）。 */
  promptText: string;
  /** 提示符与光标之间的用户输入。 */
  userInput: string;
  /** 密码 / 口令 / 验证码等敏感提示，任何补全都必须关闭。 */
  sensitive: boolean;
}

const NO_PROMPT: PromptState = { isAtPrompt: false, promptText: '', userInput: '', sensitive: false };

/** 常见提示符结尾字符。 */
const PROMPT_TERMINATORS = '$#%>❯❮➜➤⟩»›';

/** 这些行说明当前在分页器、编辑器或数据库 REPL 里，而不是 Shell 提示符。 */
const NON_PROMPT_PATTERNS: readonly RegExp[] = [
  /^~$/,
  /^\s*--\s*More\s*--/,
  /^\s*\(END\)/,
  /^:\s*$/,
  /^>{2,}/,
  /^>{1,3}\s/,
  /^\s{4}(?:->|['"`]>)\s/,
  /^(?:mysql|sqlite(?:3)?|redis(?:-cli)?|psql|mariadb|sftp|ftp|lftp|ghci|node|mongo|mongosh|deno|irb|pry|julia|scala|gdb|lldb|cqlsh|hive|spark-sql|jshell|duckdb)>\s/i,
  /^MariaDB\s+\[[^\]]+\]>\s/i,
  /^[\w.-]+=[#>]\s/,
];

const SENSITIVE_PROMPT_WORD = /(?:password|passwd|passphrase|secret|token|one[- ]?time|otp|pin|verification code|口令|密码|密语|验证码|密钥)/i;

/**
 * 密码 / 口令类提示。要求关键词后面紧跟冒号或问号，
 * 避免把 `echo password: x` 之外普通命令误判成敏感输入。
 */
export function isSensitivePromptText(text: string): boolean {
  if (!SENSITIVE_PROMPT_WORD.test(text)) return false;
  return /[:：?？]\s*$/.test(text.trimEnd());
}

export function isNonPromptLine(text: string): boolean {
  return NON_PROMPT_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * 判断一段文本是否像 Shell 提示符。
 * 关键点是把 `echo $`、`ls >` 这类命令正文和真正的提示符区分开。
 */
export function looksLikePrompt(promptText: string): boolean {
  const trimmed = promptText.trimEnd();
  if (!trimmed) return false;
  if (trimmed.length > 160) return false;
  const marker = trimmed[trimmed.length - 1];
  if (!PROMPT_TERMINATORS.includes(marker)) return false;
  const body = trimmed.slice(0, -1).trimEnd();
  // 续行提示符（bash 的 `>`、Python 的 `>>>`）不是可编辑提示符。
  if (!body && (marker === '>' || marker === '›')) return false;
  // 引号 / 等号 / 括号尚未闭合，多半是命令正文。
  if (/["'=({[]$/.test(body)) return false;
  if (body.length === 0) return true;

  const firstToken = body.split(/\s+/)[0] ?? '';
  const hasPromptDecoration = /[@:~/\\\])]/.test(body);
  if (COMMON_SHELL_COMMAND_NAMES.has(firstToken) && !hasPromptDecoration) return false;
  if (hasPromptDecoration) return true;
  // `root $`、`dev #` 这类简短提示符。
  return /^[\w.-]+\s+[$#%]$/.test(trimmed);
}

/**
 * 返回提示符结束位置（即用户输入起点），找不到时返回 -1。
 * 取最左侧可信候选：真正的提示符总在命令正文之前，这样
 * `root@h:~$ ls > out` 不会把重定向符号误判成提示符。
 */
export function findPromptBoundary(text: string): number {
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (!PROMPT_TERMINATORS.includes(char)) continue;
    if (index > 0 && text[index - 1] === '\\') continue;
    const next = text[index + 1];
    if (next !== undefined && next !== ' ') continue;
    let boundary = index + 1;
    if (text[boundary] === ' ') {
      // `root@h:~$ ` 与 `root@h:~$ls` 都接受；带空格时把空格算进提示符。
      if (looksLikePrompt(text.slice(0, boundary))) boundary += 1;
    }
    if (!looksLikePrompt(text.slice(0, boundary))) continue;
    return boundary;
  }
  return -1;
}

/**
 * 读取光标所在的逻辑行。提示符比终端宽度长时会折到多行，
 * 只看最后一行会把 `root@host:/very/long/path# ` 误判成命令正文。
 */
function readLogicalLine(terminal: Terminal): { beforeCursor: string; afterCursor: string; text: string } | null {
  const buffer = terminal.buffer.active;
  const cursorRow = buffer.baseY + buffer.cursorY;
  let startRow = cursorRow;
  let guard = 0;
  while (startRow > 0 && guard < 200) {
    const line = buffer.getLine(startRow);
    if (!line || !line.isWrapped) break;
    startRow -= 1;
    guard += 1;
  }

  const parts: string[] = [];
  for (let row = startRow; row < cursorRow; row += 1) {
    const line = buffer.getLine(row);
    if (!line) return null;
    // 折行处一定写满了一整行，右侧空白属于布局填充，不能算进提示符文本。
    parts.push(line.translateToString(true));
  }
  const last = buffer.getLine(cursorRow);
  if (!last) return null;
  const lastText = last.translateToString(false);
  const beforeCursor = parts.join('') + sliceByCells(lastText, 0, Math.max(0, buffer.cursorX));
  const afterCursor = sliceByCells(lastText, Math.max(0, buffer.cursorX));
  return { beforeCursor, afterCursor, text: beforeCursor + afterCursor };
}

/**
 * 读取当前光标行的提示符状态。只读取缓冲区，不修改终端内容；
 * 屏幕切换（vim / less / top）时一律返回「不在提示符」。
 */
export function detectPrompt(terminal: Terminal): PromptState {
  const buffer = terminal.buffer.active;
  if (buffer.type !== 'normal') return NO_PROMPT;
  const lastRowText = buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(false) ?? '';
  const logical = readLogicalLine(terminal);
  if (!logical) return NO_PROMPT;

  const { beforeCursor, afterCursor, text } = logical;
  if (!text.trim()) return NO_PROMPT;
  if (isSensitivePromptText(text)) return { ...NO_PROMPT, sensitive: true };
  if (isNonPromptLine(lastRowText) || isNonPromptLine(beforeCursor)) return NO_PROMPT;

  const scanText = afterCursor.trim() ? text : beforeCursor;
  const boundary = findPromptBoundary(scanText);
  if (boundary < 0) return NO_PROMPT;

  const promptText = scanText.slice(0, boundary);
  if (isSensitivePromptText(promptText)) return { ...NO_PROMPT, sensitive: true };
  const userInput = beforeCursor.length > boundary ? beforeCursor.slice(boundary) : '';
  return { isAtPrompt: true, promptText, userInput, sensitive: false };
}

/** 光标逻辑行的完整文本（含提示符），用于「记录命令」时做兜底解析。 */
export function currentLineText(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  if (buffer.type !== 'normal') return '';
  return readLogicalLine(terminal)?.text ?? '';
}

/**
 * 选择用于补全的当前输入。
 *
 * 按键缓冲区比远端回显更早拿到内容，但工具栏方向键、Tab、Delete 等会直接
 * 改写远端行而不经过 xterm（也可能由 Shell / readline 自己重绘整行），此时
 * 按键缓冲区会和终端里的真实行脱节。`optimistic` 为真时按回显滞后处理；
 * 远端输出停止后（reconcile）必须以终端缓冲区为准，否则会出现「提示停留在
 * 旧输入」或「删掉再输入就没有提示」。
 */
export function resolveTrackedInput(
  tracked: string,
  reliable: boolean,
  bufferInput: string,
  optimistic: boolean,
): string {
  if (!reliable || !tracked) return bufferInput;
  if (tracked === bufferInput) return tracked;
  // 只把「缓冲区还是按键前缀」当作回显滞后；缓冲区为空说明行已被清空。
  if (optimistic && bufferInput && tracked.startsWith(bufferInput)) return tracked;
  return bufferInput;
}

export interface TypedLineUpdate {
  entered: boolean;
  interrupted: boolean;
}

/**
 * 记录用户在当前提示符行上敲了什么。
 *
 * 远端回显会有延迟，所以补全不接受「缓冲区里的内容」作为唯一依据；这个
 * 按键缓冲区在回显跟上之前就能给出准确的当前输入。遇到方向键、Tab 补全、
 * 历史搜索等会改写整行的按键时，标记为不可信，退回到缓冲区解析。
 */
export class TypedLineTracker {
  private buffer = '';
  private reliable = true;

  get value(): string {
    return this.buffer;
  }

  get isReliable(): boolean {
    return this.reliable;
  }

  markUnreliable(): void {
    this.reliable = false;
    this.buffer = '';
  }

  reset(): void {
    this.buffer = '';
    this.reliable = true;
  }

  /** 接受补全后把缓冲区同步成完整命令行，确保紧接着的 Enter 记录完整命令。 */
  adopt(commandLine: string): void {
    this.buffer = commandLine;
    this.reliable = true;
  }

  handleData(data: string): TypedLineUpdate {
    if (!data) return { entered: false, interrupted: false };

    if (data === '\r' || data === '\n') {
      this.reset();
      return { entered: true, interrupted: false };
    }
    if (data === '\x03') {
      this.reset();
      return { entered: false, interrupted: true };
    }
    if (data === '\x0c') {
      // Ctrl-L 只清屏，输入行仍在；不能重置缓冲区。
      return { entered: false, interrupted: false };
    }
    if (data === '\x15') {
      this.buffer = '';
      return { entered: false, interrupted: false };
    }
    if (data === '\x17') {
      this.buffer = this.buffer.replace(/\s*\S+\s*$/, '');
      return { entered: false, interrupted: false };
    }
    if (data === '\x7f' || data === '\b') {
      const chars = Array.from(this.buffer);
      chars.pop();
      this.buffer = chars.join('');
      return { entered: false, interrupted: false };
    }
    if (data === '\t') {
      this.markUnreliable();
      return { entered: false, interrupted: false };
    }
    // 括号粘贴：远端收到的是一次性多行输入，行内解析不可信。
    if (data.includes('\x1b[200~') || data.includes('\x1b[201~')) {
      this.markUnreliable();
      return { entered: false, interrupted: false };
    }
    if (data.includes('\x1b')) {
      // 方向键 / Ctrl-R / Alt-. 等都会改写整行，缓冲区不再可信。
      this.markUnreliable();
      return { entered: false, interrupted: false };
    }
    // 其余控制字符（Ctrl-A/E/K/Y、Ctrl-R 等）都可能改写整行。
    let printable = '';
    let hasControl = false;
    for (const char of data) {
      const code = char.codePointAt(0) ?? 0;
      if (code >= 32 && code !== 127) printable += char;
      else hasControl = true;
    }
    if (hasControl) this.markUnreliable();
    if (printable && this.reliable) this.buffer += printable;
    return { entered: false, interrupted: false };
  }
}
