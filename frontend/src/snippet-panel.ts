import { SnippetList } from './snippet-list';
import { SnippetEditor } from './snippet-editor';
import { SnippetStore, type Snippet } from './snippet-store';

export class SnippetPanel {
  readonly root = document.createElement('aside');
  private readonly body: HTMLElement;
  private readonly toggle: HTMLButtonElement;
  private position?: { x: number; y: number };

  constructor(private readonly container: HTMLElement, store: SnippetStore, editor: SnippetEditor, use: (snippet: Snippet) => void, openLibrary: () => void) {
    this.root.id = 'snippet-panel';
    this.root.className = 'snippet-panel snippet-surface';
    this.root.setAttribute('aria-label', '代码片段');
    this.root.innerHTML = `<header class="snippet-panel-heading">
      <button class="snippet-drag" type="button" aria-label="移动代码片段窗口" title="拖动移动，也可用方向键移动、Home 键复位">
        <span class="snippet-symbol" aria-hidden="true">{ }</span><strong>代码片段</strong><span class="snippet-grip" aria-hidden="true">⠿</span>
      </button><button class="snippet-manage" type="button" aria-label="管理代码片段" title="管理代码片段">↗</button>
      <button class="snippet-collapse" type="button" aria-controls="snippet-panel-body"></button>
    </header><div id="snippet-panel-body"><p class="snippet-panel-hint">常用命令，一次保存，随时取用。</p></div>`;
    this.body = this.root.querySelector('#snippet-panel-body')!;
    this.toggle = this.root.querySelector('.snippet-collapse')!;
    this.body.append(new SnippetList(store, editor, { compact: true, use: (snippet) => {
      use(snippet);
    } }).root);
    container.append(this.root);
    this.toggle.addEventListener('click', () => this.setCollapsed(!this.body.hidden));
    this.root.querySelector('.snippet-manage')!.addEventListener('click', openLibrary);
    this.setCollapsed(false);
    this.bindDrag();
    // 代码片段只在右侧栏里展示；未打开时整体隐藏，避免浮动窗口遮挡图标轨道。
    this.root.style.display = 'none';
    // 终端侧栏、全屏和横竖屏切换都会改变可用空间，保持拖动后的标题栏仍可触达。
    const observer = new ResizeObserver(() => this.constrain());
    observer.observe(container); observer.observe(this.root);
  }

  /** 停靠到右侧栏：由侧栏负责布局，不再绝对定位或限制尺寸。 */
  dock(host: HTMLElement): void {
    this.root.classList.add('is-side-hosted');
    this.position = undefined;
    this.root.style.left = '';
    this.root.style.top = '';
    this.root.style.right = '';
    if (host && this.root.parentElement !== host) host.append(this.root);
  }

  expand(): void { this.setCollapsed(false); }

  /** 收起内容，只保留标题条。 */
  collapse(): void { this.setCollapsed(true); }

  private setCollapsed(collapsed: boolean): void {
    this.body.hidden = collapsed;
    this.root.classList.toggle('is-collapsed', collapsed);
    this.toggle.textContent = collapsed ? '＋' : '−';
    this.toggle.setAttribute('aria-expanded', String(!collapsed));
    this.toggle.setAttribute('aria-label', collapsed ? '展开代码片段' : '收起代码片段');
    this.toggle.title = collapsed ? '展开代码片段' : '收起代码片段';
    this.constrain();
  }

  private move(x: number, y: number): void {
    this.position = { x, y }; this.constrain();
  }

  private constrain(): void {
    // 停靠到右侧栏时由侧栏布局接管尺寸，不能再用浮窗的绝对坐标。
    if (!this.position || this.root.classList.contains('is-side-hosted') || !this.container.clientWidth) return;
    // 右侧 44px 是图标轨道，浮窗不能盖住它。
    const gutter = 44;
    this.position.x = Math.max(0, Math.min(this.position.x, this.container.clientWidth - this.root.offsetWidth - gutter));
    this.position.y = Math.max(0, Math.min(this.position.y, this.container.clientHeight - this.root.offsetHeight));
    this.root.style.left = `${this.position.x}px`; this.root.style.top = `${this.position.y}px`; this.root.style.right = 'auto';
  }

  private bindDrag(): void {
    const handle = this.root.querySelector<HTMLButtonElement>('.snippet-drag')!;
    let drag: { pointer: number; x: number; y: number; left: number; top: number } | undefined;
    // 停靠到右侧栏后由侧栏承担布局，拖动与键盘移动都不再适用。
    const floating = () => !this.root.classList.contains('is-side-hosted');
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !floating()) return;
      drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, left: this.root.offsetLeft, top: this.root.offsetTop };
      handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener('pointermove', (event) => {
      if (!drag || drag.pointer !== event.pointerId || !floating()) return;
      const x = event.clientX - drag.x; const y = event.clientY - drag.y;
      if (Math.abs(x) + Math.abs(y) < 4) return;
      this.move(drag.left + x, drag.top + y);
    });
    handle.addEventListener('lostpointercapture', () => { drag = undefined; });
    handle.addEventListener('keydown', (event) => {
      const moves: Record<string, [number, number]> = { ArrowLeft: [-20, 0], ArrowRight: [20, 0], ArrowUp: [0, -20], ArrowDown: [0, 20] };
      if (!floating()) return;
      if (event.key === 'Home') {
        event.preventDefault(); this.position = undefined;
        this.root.style.left = ''; this.root.style.top = ''; this.root.style.right = '';
      } else if (moves[event.key]) {
        event.preventDefault();
        const [x, y] = moves[event.key];
        this.move(this.root.offsetLeft + x, this.root.offsetTop + y);
      }
    });
  }
}
