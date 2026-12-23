// The building blocks of the page: elements, icons, buttons and text boxes

type Command = import('./protocol').Command;
type CopyMessage = 'copyPrompt' | 'copyReviewAgentPrompt' | 'copyWalkthroughPrompt' | 'copyPlanPrompt';
type Icon = keyof typeof ICONS;
// An element's attributes, its listeners as on<event>, and as `html` content to sanitize
type Props = Record<string, string | number | boolean | null | undefined | ((event: any) => void)>;
type Child = Node | string | number | null | undefined | false;

const UNSAFE_TAGS = 'script, style, link, meta, base, iframe, frame, frameset, object, embed, form, input, button, textarea, select';

function sanitize(html: string): DocumentFragment {
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const el of template.content.querySelectorAll(UNSAFE_TAGS)) el.remove();
  for (const el of template.content.querySelectorAll('*')) {
    for (const { name, value } of [...el.attributes]) {
      const url = /(^|:)(href|src|action|formaction)$/.test(name) && /^javascript:/i.test(value.replace(/[\s\x00-\x1f]/g, ''));
      const keep = name === 'class' && value.split(/\s+/).filter((c) => c.startsWith('hljs')).join(' ');
      if (keep) el.setAttribute('class', keep);
      else if (name.startsWith('on') || name === 'style' || name === 'class' || name === 'id' || name.startsWith('data-') || url) {
        el.removeAttribute(name);
      }
    }
  }
  return template.content;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props, ...children: (Child | Child[])[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = String(value);
    else if (key === 'html') el.replaceChildren(sanitize(String(value)));
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAC = /Mac/.test(navigator.userAgent);
const ICONS = {
  file: '<path d="M4 1.75h4.75l3.25 3.25v9.25H4z"/><path d="M8.75 1.75V5H12"/>',
  comment: '<path d="M2.25 3.25h11.5v8H8.5L5 14v-2.75H2.25z"/>',
  branch: '<circle cx="4.75" cy="3.5" r="1.5"/><circle cx="4.75" cy="12.5" r="1.5"/><circle cx="11.25" cy="4.75" r="1.5"/><path d="M4.75 5v6M11.25 6.25c0 3-6.5 2.25-6.5 4.75"/>',
  arrow: '<path d="M12.5 8h-9M7 4.5 3.5 8 7 11.5"/>',
  forward: '<path d="M3.5 8h9M9 4.5 12.5 8 9 11.5"/>',
  worktree: '<path d="M1.75 3.25h4.5l1.5 1.5h6.5v8.5H1.75z"/>',
  copy: '<rect x="5.75" y="5.75" width="7.5" height="8" rx="1.25"/><path d="M10.25 5.75V3.5c0-.7-.55-1.25-1.25-1.25H4c-.7 0-1.25.55-1.25 1.25V10c0 .7.55 1.25 1.25 1.25h1.75"/>',
  diff: '<path d="M3.75 1.75h5l3.5 3.5v9h-8.5z"/><path d="M8 5.5v3.5M6.25 7.25h3.5M6.25 11.5h3.5"/>',
  finish: '<circle cx="8" cy="8" r="6.25"/><path d="m5.5 8.25 1.75 1.75 3.25-3.5"/>',
  checks: '<path d="m1.5 4 1.5 1.5 3-3M8 4h6.5m-13 7 1.5 1.5 3-3M8 11h6.5"/>',
  check: '<path d="m3.25 8.5 3 3 6.5-7"/>',
  x: '<path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/>',
  dash: '<path d="M4.5 8h7"/>',
  refresh: '<path d="M13.25 8a5.25 5.25 0 1 1-1.2-3.3"/><path d="M13.5 2.25v3h-3"/>',
  reopen: '<path d="M3 8a5 5 0 1 0 1.46-3.54"/><path d="M3.25 2.25v2.5h2.5"/>',
  edit: '<path d="M10.75 2.5 13.5 5.25 6 12.75H3.25V10z"/>',
  trash: '<path d="M2.75 4.25h10.5M6.25 4.25v-1.5h3.5v1.5M4.25 4.25l.6 9h6.3l.6-9"/>',
  outdated: '<circle cx="8" cy="8" r="6.25"/><path d="M8 4.75V8l2.25 1.5"/>',
  terminal: '<path d="M1.75 2.75h12.5v10.5H1.75z"/><path d="m4.5 6 2 2-2 2M8.25 10.25h3.25"/>',
  more: '<circle class="f" cx="3" cy="8" r="1.25"/><circle class="f" cx="8" cy="8" r="1.25"/><circle class="f" cx="13" cy="8" r="1.25"/>',
  steps: '<circle cx="3" cy="3" r="1"/><circle cx="3" cy="8" r="1"/><circle cx="3" cy="13" r="1"/><path d="M7 3h7M7 8h7M7 13h7"/>',
  chevron: '<path d="m6 3.75 4.25 4.25L6 12.25"/>',
  bold: '<path d="M4.75 2.75h3.75a2.6 2.6 0 0 1 0 5.25H4.75zM4.75 8h4.5a2.6 2.6 0 0 1 0 5.25h-4.5z"/>',
  italic: '<path d="M6.75 2.75h5M4.25 13.25h5M9.5 2.75 6.5 13.25"/>',
  code: '<path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5"/>',
  link: '<path d="M6.75 9.25a2.75 2.75 0 0 0 3.9 0l2-2a2.75 2.75 0 0 0-3.9-3.9l-.75.75"/><path d="M9.25 6.75a2.75 2.75 0 0 0-3.9 0l-2 2a2.75 2.75 0 0 0 3.9 3.9l.75-.75"/>',
  quote: '<path d="M3 3.5v9M6.5 5.5h6.5M6.5 8h6.5M6.5 10.5h4"/>',
  bullets: '<circle class="f" cx="3" cy="4.5" r="1"/><circle class="f" cx="3" cy="8" r="1"/><circle class="f" cx="3" cy="11.5" r="1"/><path d="M6 4.5h7.5M6 8h7.5M6 11.5h7.5"/>',
  numbers: '<path d="M2.5 3.25h1v3.25M2.5 6.5h2M2.5 9.75h1.75l-1.75 2.75h2"/><path d="M7 4.5h6.5M7 8h6.5M7 11.5h6.5"/>',
  history: '<path d="M2.75 8a5.25 5.25 0 1 0 1.54-3.71"/><path d="M2.5 2.25v2.75h2.75"/><path d="M8 5v3.25l2.25 1.5"/>',
  circle: '<circle cx="8" cy="8" r="6"/>',
  awaitingYou: '<circle cx="8" cy="8" r="6"/><circle class="f" cx="8" cy="8" r="2.75"/>',
  awaitingAgent: '<circle cx="8" cy="8" r="6"/><path class="f" d="M8 4.25a3.75 3.75 0 0 1 0 7.5z"/>',
  resolved: '<circle class="f" cx="8" cy="8" r="6.75"/><path class="cut" d="m5.25 8.25 1.85 1.85 3.65-3.85"/>',
  // Prereview's mark, on what it worked out itself rather than read from the agent
  prereview:
    '<g transform="scale(0.6667)" stroke-width="1.9"><circle cx="6.1" cy="5.2" r="2.3"/><path d="M6.1 7.5v9"/><circle cx="6.1" cy="18.8" r="2.3"/><circle cx="17.9" cy="18.8" r="2.3"/><path d="M13.4 4.7 11.1 7l2.3 2.3"/><path d="M17.9 13.8v-3.6a3.2 3.2 0 0 0-3.2-3.2"/></g>',
};
const AVATAR_GLYPHS = {
  reviewer: [
    'M8 3.7a2.6 2.6 0 1 1 0 5.2 2.6 2.6 0 0 1 0-5.2z',
    'M3.4 13.1C4.2 11 5.9 9.9 8 9.9s3.8 1.1 4.6 3.2A7.4 7.4 0 0 1 8 15a7.4 7.4 0 0 1-4.6-1.9z',
  ],
  agent: [
    'M7 3.5c.4 2.6 1.4 3.6 4 4-2.6.4-3.6 1.4-4 4-.4-2.6-1.4-3.6-4-4 2.6-.4 3.6-1.4 4-4z',
    'M11.4 9.6c.2 1.2.6 1.6 1.8 1.8-1.2.2-1.6.6-1.8 1.8-.2-1.2-.6-1.6-1.8-1.8 1.2-.2 1.6-.6 1.8-1.8z',
  ],
};

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  return el;
}

function avatar(mine: boolean, small = false): SVGElement {
  const kind = mine ? 'reviewer' : 'agent';
  const el = svg('svg', { class: `avatar ${kind}${small ? ' small' : ''}`, viewBox: '0 0 16 16', 'aria-hidden': 'true' });
  el.append(svg('circle', { class: 'bg', cx: 8, cy: 8, r: 7.7 }));
  for (const d of AVATAR_GLYPHS[kind]) el.append(svg('path', { class: 'fg', d }));
  return el;
}

function icon(name: Icon, cls?: string): SVGElement {
  const el = svg('svg', { class: `icon icon-${name}${cls ? ` ${cls}` : ''}`, viewBox: '0 0 16 16', 'aria-hidden': 'true' });
  el.innerHTML = ICONS[name];
  return el;
}

function filePath(file: string): Child[] {
  const slash = file.lastIndexOf('/');
  return [slash >= 0 ? h('span', { class: 'dir' }, file.slice(0, slash + 1)) : null, h('span', { class: 'base' }, file.slice(slash + 1))];
}

function button(label: string, kind: string, onclick: () => void, iconName?: Icon | null, key?: string): HTMLButtonElement {
  return h('button', { class: kind, type: 'button', 'data-key': key, onclick }, iconName ? icon(iconName) : null, label);
}

function iconButton(name: Icon, label: string, onclick: (() => void) | null, kind = '', key?: string): HTMLButtonElement {
  return h('button', { class: `icon-button ${kind}`, type: 'button', title: label, 'aria-label': label, 'data-key': key, onclick }, icon(name));
}

function keys(...names: string[]): HTMLElement[] {
  return names.map((name) => h('kbd', {}, name));
}

function command(name: Command): () => void {
  return () => post({ type: 'command', name });
}

function reduceMotion(): boolean {
  return document.body.classList.contains('vscode-reduce-motion');
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function ago(iso: string): string {
  const seconds = (Date.now() - Date.parse(iso)) / 1000;
  if (isNaN(seconds)) return '';
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 7 * 86400) return `${Math.floor(seconds / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

type FormatName = 'bold' | 'italic' | 'code' | 'link' | 'quote' | 'bullets' | 'numbers';
// What a format puts around the selected text, or around several lines of it, or before each line
type Format = { label: string; key?: string } & ({ wrap: [string, string]; block?: [string, string]; prefix?: undefined } | { prefix: (i: number) => string });

const FORMATS: Record<FormatName, Format> = {
  bold: { label: 'Bold', key: 'b', wrap: ['**', '**'] },
  italic: { label: 'Italic', key: 'i', wrap: ['_', '_'] },
  code: { label: 'Code', key: 'e', wrap: ['`', '`'], block: ['```\n', '\n```'] },
  link: { label: 'Link', wrap: ['[', '](url)'] },
  quote: { label: 'Quote', prefix: () => '> ' },
  bullets: { label: 'Bulleted list', prefix: () => '- ' },
  numbers: { label: 'Numbered list', prefix: (i) => `${i + 1}. ` },
};
const FORMAT_NAMES = Object.keys(FORMATS) as FormatName[];

function format(area: HTMLTextAreaElement, name: FormatName): void {
  const f = FORMATS[name];
  const { selectionStart: start, selectionEnd: end, value } = area;
  const selected = value.slice(start, end);
  area.focus();
  if (f.prefix) {
    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    area.setSelectionRange(lineStart, end);
    // insertText keeps the change on the textarea's undo stack.
    document.execCommand('insertText', false, value.slice(lineStart, end).split('\n').map((line, i) => f.prefix(i) + line).join('\n'));
    return;
  }
  const [before, after] = f.block && selected.includes('\n') ? f.block : f.wrap;
  document.execCommand('insertText', false, before + selected + after);
  const inner = start + before.length;
  if (name === 'link' && selected) area.setSelectionRange(inner + selected.length + 2, inner + selected.length + 5);
  else area.setSelectionRange(inner, inner + selected.length);
}

// One Tab stop for the whole bar; the arrow keys move between its buttons
function formatBar(area: HTMLTextAreaElement): HTMLElement {
  const mod = MAC ? '⌘' : 'Ctrl+';
  const bar = h(
    'span',
    { class: 'toolbar', role: 'toolbar', 'aria-label': 'Formatting' },
    FORMAT_NAMES.map((name, i) => {
      const f = FORMATS[name];
      const label = f.key ? `${f.label} (${mod}${f.key.toUpperCase()})` : f.label;
      const el = iconButton(name, label, () => format(area, name));
      el.tabIndex = i ? -1 : 0;
      // Keep the focus and selection in the textarea.
      el.addEventListener('mousedown', (event) => event.preventDefault());
      return el;
    }),
  );
  bar.addEventListener('keydown', (event) => {
    const buttons = [...bar.children] as HTMLElement[];
    const step = ({ ArrowRight: 1, ArrowLeft: -1 } as Record<string, number>)[event.key];
    const next = step && buttons[buttons.indexOf(document.activeElement as HTMLElement) + step];
    if (!next) return;
    event.preventDefault();
    for (const b of buttons) b.tabIndex = b === next ? 0 : -1;
    next.focus();
  });
  return bar;
}

function textarea(key: string, props: Props, initial = ''): HTMLTextAreaElement {
  const area = h('textarea', { 'data-key': key, ...props });
  area.value = initial;
  area.readOnly = sending.has(key);
  const sync = () => area.classList.toggle('filled', area.value.trim() !== '');
  area.addEventListener('input', sync);
  area.addEventListener('keydown', (event) => {
    if (!(MAC ? event.metaKey : event.ctrlKey) || event.shiftKey || event.altKey) return;
    const name = FORMAT_NAMES.find((n) => FORMATS[n].key === event.key.toLowerCase());
    if (!name) return;
    // Don't let the webview forward the key to VS Code, where Ctrl/Cmd+B toggles the sidebar.
    event.preventDefault();
    event.stopPropagation();
    format(area, name);
  });
  sync();
  return area;
}

function onSubmit(area: HTMLTextAreaElement, send: () => void): void {
  area.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      send();
    }
  });
}

const COPY: Record<CopyMessage, [label: string, title: string]> = {
  copyPrompt: ['Copy prompt for agent', 'Copies the review file path with an instruction to address it'],
  copyReviewAgentPrompt: ['Copy prompt for review agent', 'Copies the review file path with an instruction to review the changes'],
  copyWalkthroughPrompt: ['Copy walkthrough prompt', 'Copies the review file path with an instruction to write a walkthrough'],
  copyPlanPrompt: ['Copy plan prompt', 'Copies the review file path with an instruction to plan the change in it, to paste with the task'],
};

// Copies what to tell an agent: the review file's path, with an instruction to address it, to review the changes, to
// write a walkthrough or to plan the change
function copyButton(kind: string, key: string, type: CopyMessage = 'copyPrompt'): HTMLButtonElement {
  const [label, title] = COPY[type];
  let reset: number | undefined;
  const el = button(
    label,
    kind,
    () => {
      post({ type });
      announce('Prompt copied.');
      el.style.minWidth = `${el.offsetWidth}px`;
      el.replaceChildren(icon('check'), 'Copied');
      clearTimeout(reset);
      reset = setTimeout(() => {
        el.style.minWidth = '';
        el.replaceChildren(icon('copy'), label);
      }, 1600);
    },
    'copy',
    key,
  );
  el.title = title;
  return el;
}

// A bar of segments, each with its share, its class and what it counts
function meter(segments: [number, string, string][]): HTMLElement {
  return h(
    'span',
    { class: 'bar', 'aria-hidden': 'true' },
    segments
      .filter(([n]) => n)
      .map(([n, cls, title]) => {
        const seg = h('span', { class: `seg ${cls}`, title: `${title}: ${n}` });
        seg.style.flexGrow = String(n);
        return seg;
      }),
  );
}

function unreadableRow(text: string): HTMLElement {
  return h('div', { class: 'walkthrough-section unreadable' }, h('span', { class: 'muted' }, text), button('Open review file', 'ghost', () => post({ type: 'openReviewFile' })));
}

// Removed and added lines as a diff, and how many more there are
function miniDiff(removed: string[], added: string[], more = 0): HTMLElement {
  const line = (sign: string, text: string) => h('div', { class: `line ${sign === '+' ? 'added' : 'removed'}` }, h('span', { class: 'ln' }, sign), h('span', { class: 'code' }, text || ' '));
  return h(
    'div',
    { class: 'snippet' },
    removed.map((text) => line('-', text)),
    added.map((text) => line('+', text)),
    more ? h('div', { class: 'line more muted' }, `${plural(more, 'more line')}`) : null,
  );
}

// Turns mentions of changed files in inline code, like `src/a.ts:12`, into links to their diffs
function linkify<T extends HTMLElement>(el: T): T {
  const files = new Set(state.files.map((f) => f.path));
  for (const code of el.querySelectorAll(':not(pre) > code')) {
    const match = /^([^\s:]+)(?::(\d+)(?:-\d+)?)?$/.exec(code.textContent!);
    if (!match || !files.has(match[1])) continue;
    const line = match[2] ? Number(match[2]) : undefined;
    const link = h('button', { class: 'plain mention', type: 'button', title: 'Open in diff', onclick: () => post({ type: 'openPath', path: match[1], line }) });
    code.replaceWith(link);
    link.append(code);
  }
  return el;
}
