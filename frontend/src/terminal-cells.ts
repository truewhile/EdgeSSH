import type { Terminal } from '@xterm/xterm';

export interface TerminalCellSize {
  width: number;
  height: number;
}

const sizeCache = new WeakMap<Terminal, TerminalCellSize>();

/**
 * 终端单元格像素尺寸。优先用屏幕元素反推（同时适用于 canvas / DOM 渲染器），
 * 拿不到布局时退回字符测量，保证 ghost text 仍能贴着光标绘制。
 */
export function terminalCellSize(terminal: Terminal): TerminalCellSize {
  const cached = sizeCache.get(terminal);
  if (cached) return cached;

  const screen = terminal.element?.querySelector<HTMLElement>('.xterm-screen') ?? terminal.element;
  if (screen && terminal.cols > 0 && terminal.rows > 0) {
    const rect = screen.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const size = { width: rect.width / terminal.cols, height: rect.height / terminal.rows };
      sizeCache.set(terminal, size);
      return size;
    }
  }

  const element = terminal.element;
  if (!element) return { width: 8, height: 16 };
  const probe = document.createElement('span');
  probe.textContent = 'W';
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
  probe.style.fontFamily = terminal.options.fontFamily || 'monospace';
  probe.style.fontSize = `${terminal.options.fontSize ?? 13}px`;
  probe.style.lineHeight = String(terminal.options.lineHeight ?? 1);
  element.appendChild(probe);
  const size = { width: probe.offsetWidth || 8, height: probe.offsetHeight || 16 };
  probe.remove();
  sizeCache.set(terminal, size);
  return size;
}

export function invalidateTerminalCellSize(terminal: Terminal): void {
  sizeCache.delete(terminal);
}

function codePointCellWidth(codePoint: number): number {
  // 组合符与零宽字符不占列；宽字符（CJK / emoji）占两列。
  if (
    codePoint === 0x00ad
    || codePoint === 0x200d
    || (codePoint >= 0x200b && codePoint <= 0x200f)
    || (codePoint >= 0x202a && codePoint <= 0x202e)
    || (codePoint >= 0x2060 && codePoint <= 0x206f)
    || (codePoint >= 0xfe00 && codePoint <= 0xfe0f)
    || codePoint === 0xfeff
    || (codePoint >= 0x1f3fb && codePoint <= 0x1f3ff)
    || (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  ) {
    return 0;
  }
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f)
    || (codePoint >= 0x2e80 && codePoint <= 0x303e)
    || (codePoint >= 0x3041 && codePoint <= 0x33ff)
    || (codePoint >= 0x3400 && codePoint <= 0x4dbf)
    || (codePoint >= 0x4e00 && codePoint <= 0x9fff)
    || (codePoint >= 0xa000 && codePoint <= 0xa4cf)
    || (codePoint >= 0xac00 && codePoint <= 0xd7a3)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
    || (codePoint >= 0xfe30 && codePoint <= 0xfe4f)
    || (codePoint >= 0xff00 && codePoint <= 0xff60)
    || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
    || (codePoint >= 0x1f300 && codePoint <= 0x1faff)
    || (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

const segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

/** 字符串在终端里占用的列数。 */
export function stringCellWidth(text: string): number {
  if (!text) return 0;
  let width = 0;
  if (segmenter) {
    for (const { segment } of segmenter.segment(text)) {
      if (segment.includes('\ufe0f')) {
        width += 2;
        continue;
      }
      let widest = 0;
      for (const char of segment) {
        const cell = codePointCellWidth(char.codePointAt(0) ?? 0);
        if (cell > widest) widest = cell;
      }
      width += widest;
    }
    return width;
  }
  for (const char of text) width += codePointCellWidth(char.codePointAt(0) ?? 0);
  return width;
}

/**
 * 按终端列切片。xterm 的 `cursorX` 是列号，不能直接当作字符串下标，
 * 否则中文提示符或 emoji 会把用户输入切歪。
 */
export function sliceByCells(text: string, startCell: number, endCell = Number.POSITIVE_INFINITY): string {
  if (!text) return '';
  const start = Math.max(0, startCell);
  const end = Math.max(start, endCell);
  if (end === 0) return '';
  let cell = 0;
  let startIndex = 0;
  let endIndex = text.length;
  let sawStart = false;

  const advance = (segment: string, index: number): boolean => {
    const width = stringCellWidth(segment);
    const next = cell + width;
    if (!sawStart && next > start) {
      startIndex = index;
      sawStart = true;
    }
    if (next >= end) {
      endIndex = next === end ? index + segment.length : index;
      if (!sawStart) {
        startIndex = index;
        sawStart = true;
      }
      return true;
    }
    cell = next;
    return false;
  };

  if (segmenter) {
    for (const { segment, index } of segmenter.segment(text)) {
      if (advance(segment, index)) break;
    }
  } else {
    let index = 0;
    for (const char of text) {
      if (advance(char, index)) break;
      index += char.length;
    }
  }
  return sawStart ? text.slice(startIndex, endIndex) : '';
}
