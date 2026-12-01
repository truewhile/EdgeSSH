import { SnippetStore, type Snippet } from './snippet-store';
import { SnippetEditor } from './snippet-editor';
import { SnippetList } from './snippet-list';
import { SnippetPanel } from './snippet-panel';
import './snippets.css';

export class Snippets {
  readonly page = document.createElement('section');
  private readonly store = new SnippetStore();
  private readonly panel: SnippetPanel;

  constructor(container: HTMLElement, use: (snippet: Snippet) => void, openTerminal: () => void, openLibrary: () => void) {
    const editor = new SnippetEditor(this.store);
    this.page.id = 'snippets-page';
    this.page.className = 'snippet-page snippet-surface';
    this.page.hidden = true;
    this.page.setAttribute('aria-labelledby', 'snippets-heading');
    this.page.innerHTML = `<header class="snippet-page-heading"><span class="snippet-symbol" aria-hidden="true">{ }</span>
      <div><p>YOUR COMMAND LIBRARY</p><h1 id="snippets-heading" tabindex="-1">代码片段</h1>
      <p>把常用命令留在手边，不必每次从头输入。</p></div>
      <button type="button" class="snippet-open-terminal">打开 SSH 终端 ↗</button></header>`;
    this.page.querySelector('.snippet-open-terminal')!.addEventListener('click', openTerminal);
    this.page.append(new SnippetList(this.store, editor).root);
    // 初始收起：展开的浮窗会挡住侧栏图标。停靠到右侧栏后由 dock() 展开内容。
    this.panel = new SnippetPanel(container, this.store, editor, use, openLibrary);
    this.panel.collapse();
  }

  /** 把代码片段面板停靠进右侧栏，并展开内容。 */
  dock(host: HTMLElement): void {
    this.panel.dock(host);
    this.panel.expand();
  }

  /** 展开代码片段内容（从侧栏图标打开时调用）。 */
  expand(): void { this.panel.expand(); }

  show(): void {
    this.page.hidden = false; void this.store.load(true);
    this.page.querySelector<HTMLElement>('h1')!.focus();
  }

  /** 命令预判的片段候选；只返回名称和命令，避免暴露其它字段。 */
  list(): Array<{ name: string; command: string }> {
    return this.store.items.map(({ name, command }) => ({ name, command }));
  }

  hide(): void { this.page.hidden = true; }
  load(): void { void this.store.load(true); }
  clear(): void { this.store.clear(); }
}
