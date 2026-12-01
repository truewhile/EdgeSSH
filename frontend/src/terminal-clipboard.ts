import type { Terminal } from '@xterm/xterm';

interface ClipboardOptions {
  localize: (zh: string, en: string) => string;
  notify: (message: string, error: boolean) => void;
  /** 未连接远端时粘贴写不进去，菜单据此禁用“粘贴”。 */
  canPaste?: () => boolean;
}

// The native xterm context menu relies on a moving, hidden textarea. A separate
// menu snapshots the selection before focus or live SSH output can change it.
export function installTerminalClipboard(terminal: Terminal, options: ClipboardOptions): void {
  const element = terminal.element;
  if (!element) throw new Error('Open the terminal before installing clipboard support');
  const menu = document.createElement('div');
  menu.className = 'terminal-context-menu';
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.setAttribute('role', 'menuitem');
  const paste = document.createElement('button');
  paste.type = 'button';
  paste.setAttribute('role', 'menuitem');
  const selectAll = document.createElement('button');
  selectAll.type = 'button';
  selectAll.setAttribute('role', 'menuitem');
  menu.append(copy, paste, selectAll);
  document.body.append(menu);
  let selectedText = '';

  const close = (focus = false) => {
    menu.hidden = true;
    selectedText = '';
    if (focus) terminal.focus();
  };

  // Disabled entries are skipped so arrow keys never land on an unavailable action.
  const menuItems = () => [copy, paste, selectAll].filter((item) => !item.disabled);
  const focusMenuItem = (step: number) => {
    const items = menuItems();
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = index < 0
      ? (step > 0 ? 0 : items.length - 1)
      : (index + step + items.length) % items.length;
    items[next].focus({ preventScroll: true });
  };

  // Older browsers and denied clipboard permissions can still support a
  // user-initiated copy event. Never send the selected text to the SSH channel.
  const legacyCopy = (text: string): boolean => {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.readOnly = true;
    textarea.style.cssText = 'position:fixed;left:-9999px;top:0';
    const parent = document.fullscreenElement?.contains(element) ? document.fullscreenElement : document.body;
    parent.appendChild(textarea);
    textarea.select();
    try {
      return document.execCommand('copy');
    } finally {
      textarea.remove();
      terminal.focus();
    }
  };

  const copyText = async (text: string) => {
    if (!text) return;
    try {
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          if (!legacyCopy(text)) throw new Error('Clipboard write failed');
        }
      } else if (!legacyCopy(text)) {
        throw new Error('Clipboard write failed');
      }
      options.notify(options.localize('已复制选中文字。', 'Selected text copied.'), false);
    } catch {
      options.notify(options.localize('复制失败，请检查浏览器剪贴板权限。', 'Copy failed. Check browser clipboard permissions.'), true);
    }
  };

  // Paste goes through terminal.paste() so xterm normalizes line endings and
  // wraps the text with 200~/201~ when the remote enabled bracketed paste,
  // exactly like the browser's native paste event.
  const pasteText = async () => {
    if (options.canPaste && !options.canPaste()) {
      options.notify(options.localize('请先连接远端主机再粘贴。', 'Connect a host before pasting.'), true);
      return;
    }
    let text = '';
    try {
      // Reading the clipboard must start inside the user gesture, before any
      // unrelated await, or the browser rejects it.
      if (!navigator.clipboard?.readText) throw new Error('Clipboard read unavailable');
      text = await navigator.clipboard.readText();
    } catch {
      options.notify(options.localize('粘贴失败，请允许浏览器读取剪贴板，或按 Ctrl+Shift+V 粘贴。', 'Paste failed. Allow clipboard read access or press Ctrl+Shift+V.'), true);
      return;
    }
    if (!text) return;
    terminal.focus();
    terminal.paste(text);
  };

  // Respect mouse-aware remote programs. Shift+right-click always opens the
  // local menu, while ordinary right-click reaches the PTY in mouse mode.
  const useLocalMenu = (event: MouseEvent) =>
    terminal.modes.mouseTrackingMode === 'none' || event.shiftKey;
  element.addEventListener('mousedown', (event) => {
    if (event.button !== 2 || !useLocalMenu(event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  element.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!useLocalMenu(event)) {
      close();
      return;
    }
    selectedText = terminal.getSelection();
    // Fullscreen elements live in the browser top layer; a body-level menu
    // would be hidden behind the terminal while fullscreen is active.
    const parent = document.fullscreenElement?.contains(element) ? document.fullscreenElement : document.body;
    parent.appendChild(menu);
    copy.textContent = options.localize('复制', 'Copy');
    copy.disabled = selectedText.length === 0;
    paste.textContent = options.localize('粘贴', 'Paste');
    paste.disabled = options.canPaste ? !options.canPaste() : false;
    selectAll.textContent = options.localize('全选', 'Select all');
    menu.hidden = false;
    const bounds = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(0, Math.min(event.clientX, window.innerWidth - bounds.width))}px`;
    menu.style.top = `${Math.max(0, Math.min(event.clientY, window.innerHeight - bounds.height))}px`;
    (menuItems()[0] ?? copy).focus({ preventScroll: true });
  }, true);
  copy.addEventListener('click', () => {
    const text = selectedText;
    close(true);
    void copyText(text);
  });
  paste.addEventListener('click', () => {
    close(true);
    void pasteText();
  });
  selectAll.addEventListener('click', () => {
    close(true);
    terminal.selectAll();
  });
  menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusMenuItem(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusMenuItem(-1);
    } else if (event.key === 'Tab') close();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!menu.hidden && !menu.contains(event.target as Node)) close();
  }, true);
  window.addEventListener('blur', () => close());
  window.addEventListener('resize', () => close());
  document.addEventListener('scroll', () => close(), true);

  terminal.attachCustomKeyEventHandler((event) => {
    const copyKey = !event.altKey && (
      ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c')
      || (event.ctrlKey && !event.shiftKey && event.key === 'Insert')
    );
    if (!copyKey || !terminal.hasSelection()) return true;
    event.preventDefault();
    if (event.type === 'keydown') void copyText(terminal.getSelection());
    return false;
  });
}
