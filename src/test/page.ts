// The overview's page in jsdom, connected to its panel the way VS Code connects the two
import * as assert from 'assert';
import * as fs from 'fs';
import { pathToFileURL } from 'url';
import { Script } from 'vm';
import { WebviewPanel } from './fakeVscode';
// Without @types/jsdom, which would let the extension's code use the browser's types
const { JSDOM } = require('jsdom');

export class Page {
  readonly window: any;
  // What the page sent to the extension, the last one at the end
  readonly sent: any[] = [];
  // The states the extension sent, the last one at the end
  readonly states: any[] = [];
  private saved: unknown;
  // While the connection is stalled, what the page sent waits here
  private held?: unknown[];

  constructor(private readonly panel: WebviewPanel) {
    const dom = new JSDOM(panel.webview.html, { runScripts: 'outside-only', pretendToBeVisual: true });
    this.window = dom.window;
    this.fill();
    this.window.acquireVsCodeApi = () => ({
      postMessage: (message: unknown) => {
        this.sent.push(message);
        if (this.held) this.held.push(structuredClone(message));
        else panel.received.fire(structuredClone(message));
      },
      getState: () => this.saved,
      setState: (state: unknown) => (this.saved = state),
    });
    panel.posted.event((message) => {
      const data = JSON.parse(JSON.stringify(message));
      if (data.type === 'state') this.states.push(data.state);
      this.window.dispatchEvent(new this.window.MessageEvent('message', { data }));
    });
    for (const script of this.document.querySelectorAll('script[src]')) {
      const file = script.getAttribute('src');
      new Script(fs.readFileSync(file, 'utf8'), { filename: pathToFileURL(file).href }).runInContext(dom.getInternalVMContext());
    }
  }

  get document(): any {
    return this.window.document;
  }

  // What jsdom lacks: it lays nothing out, so every element that isn't hidden counts as on screen
  private fill(): void {
    const { window } = this;
    const nothing = () => {};
    class Observer {
      observe = nothing;
      disconnect = nothing;
    }
    const shown = (el: any) => !el.closest('[hidden]') && !el.parentElement?.closest('details:not([open])');
    Object.assign(window, { IntersectionObserver: Observer, ResizeObserver: Observer, scrollTo: nothing });
    Object.assign(window.HTMLElement.prototype, {
      animate: nothing,
      scrollIntoView: nothing,
      hidePopover: nothing,
      checkVisibility(this: any) {
        return shown(this);
      },
    });
    Object.defineProperty(window.HTMLElement.prototype, 'offsetParent', {
      get(this: any) {
        return shown(this) ? this.parentElement : null;
      },
    });
  }

  find(selector: string): any {
    const found = this.document.querySelector(selector);
    assert.ok(found, `nothing on the page matches ${selector}`);
    return found;
  }

  texts(selector: string): string[] {
    return [...this.document.querySelectorAll(selector)].map((el) => el.textContent.trim());
  }

  // The first button on show with this text or label, in the elements the selector matches
  button(name: string, within = 'body'): any {
    const buttons = [...this.document.querySelectorAll(within)].flatMap((el) => [...el.querySelectorAll('button')]);
    const found = buttons.find((b) => b.checkVisibility() && [b.textContent.trim(), b.getAttribute('aria-label')].includes(name));
    assert.ok(found, `no button "${name}" in ${within}`);
    return found;
  }

  click(name: string, within?: string): void {
    this.button(name, within).click();
  }

  // The name of the tab on show
  get tab(): string {
    return this.texts('.tab[aria-selected="true"] .tab-label').join();
  }

  openTab(name: string): void {
    const found = [...this.document.querySelectorAll('.tab')].find((tab) => tab.querySelector('.tab-label').textContent === name);
    assert.ok(found, `no tab "${name}"`);
    found.click();
  }

  type(selector: string, text: string): any {
    const area = this.find(selector);
    area.focus();
    area.value = text;
    area.dispatchEvent(new this.window.Event('input'));
    return area;
  }

  key(key: string, options: object = {}): void {
    this.document.activeElement.dispatchEvent(new this.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }));
  }

  // Waits for the page to show what the extension answers with
  async until(condition: () => boolean): Promise<void> {
    for (const end = Date.now() + 10_000; !condition(); ) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${condition}, with the page showing: ${this.find('body').textContent.slice(0, 2000)}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  // Waits for the extension to have handled every click, which the page shows before
  handled(): Promise<void> {
    return this.until(() => !this.sent.some((message) => message.click > this.states.at(-1).clicked));
  }

  // Holds back what the page sends, as a stalled remote connection does, until `resume`
  stall(): void {
    this.held = [];
  }

  resume(): void {
    const held = this.held!;
    this.held = undefined;
    for (const message of held) this.panel.received.fire(message);
  }

  close(): void {
    this.window.close();
  }
}
