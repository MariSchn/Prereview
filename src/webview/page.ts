// The page itself: the review it shows, its messages to and from the extension, and its panels. It is loaded last, as it
// starts the page.

type State = import('./protocol').State;
type ExtensionMessage = import('./protocol').ExtensionMessage;
type PageMessage = import('./protocol').PageMessage;
type TextMessage = import('./protocol').TextMessage;
type ClickMessage = import('./protocol').ClickMessage;
type Tab = 'conversation' | 'walkthrough' | 'files' | 'checks';
// What a flow shows of the change: the code before it, after it, or both
type FlowMode = 'before' | 'after' | 'diff';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): { resolvedOpen: boolean } | undefined; setState(state: { resolvedOpen: boolean }): void };

const vscode = acquireVsCodeApi();
const app = document.getElementById('app')!;

const saved = vscode.getState() || { resolvedOpen: false };
// Set from the first message on, before anything is shown: the state the extension sent last, and that state with the
// clicks it doesn't have yet, which is what the page shows, as an answer takes a while over a slow remote connection
let posted: State;
let state: State;
// The last click's number, which stays higher than those before the page was loaded again
let lastClick = Date.now();
// Everything below belongs to the review on show and is reset when another one is opened in the panel
let reviewId: string | undefined;
let clicks: (ClickMessage & { click: number })[] = [];
let activeTab: Tab | undefined;
const scrollPositions = new Map<Tab, number>();
let seen = new Set<string>();
let parts = new Map<string, { sig: string; built: unknown }>();
let primed = false;
let lastJump: string | null = null;
let editing: { id: string; commentId: string } | null = null;
let focusTarget: { key: string; reveal: boolean; done: () => boolean; from: Element | null } | null = null;
let filesFocus: string | null = null;
let stepsFocus: string | null = null;
const drafts = new Map<string, string>();
// The text boxes whose text is being saved, by key
const sending = new Set<string>();
let used = new Set<string>();
let scrolled = false;
let composing = false;
// The walkthrough step shown open: undefined for the first, null for none
let openStep: string | null | undefined;
// The step the tour was on at the last render, to open the one it moves to
let tourStep: string | null | undefined;
// The case followed through a step's picture, by `<step id>:flow` or `<step id>:sequence`
const followed = new Map<string, number>();
// The rows of a step's table whose notes are open, by step id
const notesOpen = new Map<string, Set<number>>();
// What a step's flow shows, by step id, by default the diff
const flowModes = new Map<string, FlowMode>();
// What the map of every change shows: the steps that claim each change, or what the tests ran of it
let mapMode: 'steps' | 'tests' = 'steps';
// A thread with new replies counts as read once most of it, or most of the panel for a long one, has been on screen
// for a moment
const looking = new Map<string, number>();
const visibility = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      const id = (entry.target as HTMLElement).dataset.id!;
      clearTimeout(looking.get(id));
      looking.delete(id);
      if (!entry.isIntersecting || entry.intersectionRect.height < 0.6 * Math.min(entry.boundingClientRect.height, window.innerHeight)) continue;
      const timer = setTimeout(() => {
        looking.delete(id);
        if (document.visibilityState === 'visible' && entry.target.checkVisibility()) post({ type: 'seen', ids: [id] });
      }, 1500);
      looking.set(id, timer);
    }
  },
  { threshold: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1] },
);
const live = document.createElement('div');
live.className = 'visually-hidden';
live.setAttribute('role', 'status');
document.body.append(live);
const titleObserver = new IntersectionObserver(([entry]) => {
  scrolled = !entry.isIntersecting && entry.boundingClientRect.top < 0;
  app.querySelector('.topbar')?.classList.toggle('visible', scrolled);
});

window.addEventListener('compositionstart', () => (composing = true));
window.addEventListener('compositionend', () => {
  composing = false;
  if (state) render();
});
window.addEventListener('message', ({ data: message }: MessageEvent<ExtensionMessage | undefined>) => {
  // Back in view: what was on screen while the panel was hidden hasn't been looked at yet
  if (message?.type === 'shown') return observeUnread();
  if (message?.type === 'sent' || message?.type === 'failed') return message.reviewId === reviewId ? settle(message.box, message.type === 'sent') : undefined;
  if (message?.type !== 'state') return;
  if (message.state.reviewId !== reviewId) reset(message.state.reviewId);
  posted = message.state;
  clicks = clicks.filter((c) => c.click > posted.clicked);
  showClicks();
});
// Outside a text box, Cmd/Ctrl+Z takes back the last resolve or viewed tick. In one, VS Code undoes the typing.
window.addEventListener('keydown', (event) => {
  if (!(MAC ? event.metaKey : event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'z') return;
  if (event.target instanceof Element && event.target.closest('textarea, input')) return;
  post({ type: 'undo' });
});
post({ type: 'ready' });
setInterval(() => {
  for (const el of app.querySelectorAll('time[datetime]')) el.textContent = ago(el.getAttribute('datetime')!);
}, 30000);
// A running check's timer ticks here, so the extension doesn't post its state every second
setInterval(() => {
  for (const el of app.querySelectorAll<HTMLElement>('[data-started]')) el.textContent = elapsed(Number(el.dataset.started));
}, 1000);

// Another review in the same panel: nothing typed, seen or scrolled carries over
function reset(id: string): void {
  reviewId = id;
  clicks = [];
  activeTab = undefined;
  scrollPositions.clear();
  seen = new Set();
  parts = new Map();
  primed = false;
  lastJump = null;
  editing = null;
  focusTarget = null;
  filesFocus = null;
  stepsFocus = null;
  openStep = undefined;
  tourStep = undefined;
  drafts.clear();
  sending.clear();
  followed.clear();
  notesOpen.clear();
  flowModes.clear();
  mapMode = 'steps';
  app.replaceChildren();
  window.scrollTo(0, 0);
}

function post(message: PageMessage): void {
  vscode.postMessage({ ...message, reviewId });
}

// Sends a click and shows its result at once. If the extension can't do it, the state it sends next takes it back.
function click(message: ClickMessage): void {
  const numbered = { ...message, click: ++lastClick };
  clicks.push(numbered);
  post(numbered);
  showClicks();
}

function showClicks(): void {
  state = clicks.reduce(withClick, posted);
  if (!composing) render();
}

// The state as the extension will send it after a click, but for what only the extension can work out, such as the
// files a reviewed step ticks
function withClick(s: State, c: ClickMessage): State {
  if (c.type === 'viewed') return { ...s, files: s.files.map((f) => (f.path === c.path ? { ...f, viewed: c.viewed ? 'viewed' : 'unviewed' } : f)) };
  if (c.type === 'resolve') {
    const threads = s.threads.map((t): ThreadView => {
      if (t.id !== c.id) return t;
      const status = c.resolved ? 'resolved' : t.comments.at(-1)?.mine ? 'awaitingAgent' : 'awaitingYou';
      return { ...t, status, unread: 0, comments: t.comments.map((x) => ({ ...x, isNew: false })) };
    });
    const count = (status: ThreadStatus) => threads.filter((t) => t.status === status).length;
    return { ...s, threads, counts: { awaitingYou: count('awaitingYou'), awaitingAgent: count('awaitingAgent'), resolved: count('resolved') } };
  }
  const { walkthrough: w } = s;
  if (w.state !== 'steps') return s;
  const steps = w.steps.map((x): StepView => (x.id === c.id ? { ...x, state: c.reviewed ? 'reviewed' : 'unreviewed', since: false } : x));
  const reviewed = (list: StepView[]) => list.filter((x) => x.counted && x.state === 'reviewed').length;
  return { ...s, walkthrough: { ...w, steps, progress: { ...w.progress, reviewed: w.progress.reviewed + reviewed(steps) - reviewed(w.steps) } } };
}

// Sends what is typed in a text box, which keeps it, locked, until it is saved. Returns whether there was anything to send.
function send(area: HTMLTextAreaElement, message: TextMessage): boolean {
  const box = area.dataset.key!;
  const body = area.value.trim();
  if (!body || sending.has(box)) return false;
  sending.add(box);
  area.readOnly = true;
  post({ ...message, body, box });
  return true;
}

// Empties a text box whose text is saved, or closes it if it edits a comment, or gives it back when saving failed
function settle(box: string, saved: boolean): void {
  sending.delete(box);
  const area = app.querySelector<HTMLTextAreaElement>(`textarea[data-key="${CSS.escape(box)}"]`);
  if (area) area.readOnly = false;
  if (!saved) return;
  if (editing && box === editKey(editing)) {
    editing = null;
    render();
  } else if (area) {
    area.value = '';
    area.dispatchEvent(new Event('input'));
  }
  drafts.delete(box);
}

function editKey({ id, commentId }: { id: string; commentId: string }): string {
  return `edit:${id}:${commentId}`;
}

// Read out by screen readers, which don't notice changes elsewhere on the page
function announce(text: string): void {
  live.textContent = '';
  setTimeout(() => (live.textContent = text), 100);
}

// Moves the keyboard focus to a control once the page shows the result of what the user did, for example after the
// thread it was in moved away, unless they moved the focus elsewhere first
function focusNext(key: string, reveal = true, done = () => true): void {
  focusTarget = { key, reveal, done, from: document.activeElement };
}

function observeUnread(): void {
  visibility.disconnect();
  for (const timer of looking.values()) clearTimeout(timer);
  looking.clear();
  if (activeTab !== 'conversation') return;
  for (const card of app.querySelectorAll('.thread.unread')) visibility.observe(card);
}

function threadOf(id: string): ThreadView | undefined {
  return state.threads.find((t) => t.id === id);
}

// Reuses a part of the page while the data it shows is unchanged, so its scroll position, focus, selection
// and open <details> survive updates
function part<T>(key: string, data: unknown, build: () => T): T {
  used.add(key);
  const sig = JSON.stringify(data);
  const known = parts.get(key);
  if (known && known.sig === sig) return known.built as T;
  const built = build();
  parts.set(key, { sig, built });
  return built;
}

// Puts children in order, moving only the ones that are out of place, as a node that moves loses its focus and the
// scroll positions inside it. Removing the old children first keeps the ones after them where they are.
function place<T extends HTMLElement>(parent: T, children: (HTMLElement | null | undefined | false)[]): T {
  const wanted = children.filter((child) => !!child);
  const keep = new Set<Node>(wanted);
  for (const child of [...parent.childNodes]) if (!keep.has(child)) child.remove();
  wanted.forEach((child, i) => {
    if (parent.childNodes[i] !== child) parent.insertBefore(child, parent.childNodes[i] ?? null);
  });
  return parent;
}

function render(): void {
  for (const area of app.querySelectorAll<HTMLTextAreaElement>('textarea[data-key]')) drafts.set(area.dataset.key!, area.value);
  const active = document.activeElement;
  const focused = active instanceof HTMLElement && app.contains(active) && active.dataset.key ? active : null;
  const typing = focused instanceof HTMLTextAreaElement ? { start: focused.selectionStart, end: focused.selectionEnd } : null;
  const before = new Map<string, number>();
  for (const el of app.querySelectorAll<HTMLElement>('[data-flip]')) {
    const rect = el.getBoundingClientRect();
    if (rect.height) before.set(el.dataset.flip!, rect.top);
  }
  const replies = primed ? state.threads.filter((t) => t.comments.some((c) => !c.mine && !seen.has(`${t.id}:${c.id}`))) : [];
  const animate = primed && !reduceMotion();
  used = new Set();

  const checks = checksCard();
  const walkthrough = walkthroughCard(checks);
  const files = filesCard();
  const canComment = state.files.length || state.checks.rows.length || state.plan;
  const panels = [
    panel('conversation', [description(), ...groups(), canComment ? composer() : null]),
    walkthrough && panel('walkthrough', [walkthrough]),
    files && panel('files', [files]),
    checks && panel('checks', [checks]),
  ].filter((p) => !!p);
  if (!activeTab) {
    if (state.plan?.phase === 'draft' && state.walkthrough.state === 'steps') activeTab = 'walkthrough';
    else if (files && !state.plan && !state.description && !state.threads.length) activeTab = state.walkthrough.state === 'steps' ? 'walkthrough' : 'files';
  }
  const previousTab = activeTab;
  if (!panels.some((p) => p.id === activeTab)) activeTab = 'conversation';
  const nav = panels.length > 1 ? tabs(panels.map((p) => p.id as Tab)) : null;
  place(app, [topbar(), header(), fileProblem(), changesProblem(), sinceReview(), nav, ...panels]);
  showPanel();
  for (const key of parts.keys()) if (!used.has(key)) parts.delete(key);
  primed = true;
  titleObserver.disconnect();
  titleObserver.observe(app.querySelector('.title')!);
  app.querySelector('.topbar')!.classList.toggle('visible', scrolled);

  if (animate) {
    for (const el of app.querySelectorAll<HTMLElement>('[data-flip]')) {
      const rect = el.getBoundingClientRect();
      if (!rect.height) continue;
      const top = before.get(el.dataset.flip!);
      if (top === undefined) {
        el.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 280, easing: 'ease-out' });
      } else if (Math.abs(top - rect.top) > 1) {
        el.animate([{ transform: `translateY(${top - rect.top}px)` }, { transform: 'none' }], { duration: 380, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
      }
    }
  }
  // Text boxes that were rebuilt get back what was typed in them
  for (const area of app.querySelectorAll<HTMLTextAreaElement>('textarea[data-key]')) {
    const draft = drafts.get(area.dataset.key!);
    if (draft !== undefined && area.value !== draft) {
      area.value = draft;
      area.dispatchEvent(new Event('input'));
    }
  }
  updateFileStops();
  updateStepStops();
  observeUnread();
  const from = focusTarget?.from;
  const keyOf = (el?: Element | null) => (el instanceof HTMLElement ? el.dataset.key : undefined);
  const moved = focusTarget && active !== from && !(keyOf(active) && keyOf(active) === keyOf(from));
  const wanted = focusTarget && !moved && focusTarget.done() ? focusTarget : null;
  if (moved || wanted) focusTarget = null;
  const target = wanted && app.querySelector<HTMLElement>(`[data-key="${CSS.escape(wanted.key)}"]`);
  if (target && target !== document.activeElement) {
    target.focus({ preventScroll: true });
    if (wanted.reveal) target.scrollIntoView({ block: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' });
  } else if (focused && document.activeElement !== focused) {
    // The control that had the focus was moved or rebuilt: focus it or its new copy, without scrolling the page to it
    const copy = focused.isConnected ? focused : app.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused.dataset.key!)}"]`);
    if (copy) {
      copy.focus({ preventScroll: true });
      if (typing && copy instanceof HTMLTextAreaElement) copy.setSelectionRange(typing.start, typing.end);
    } else if (previousTab !== activeTab) {
      const fallback = app.querySelector<HTMLElement>('.tab[aria-selected="true"]') ?? app.querySelector<HTMLElement>('.title')!;
      if (fallback.matches('.title')) fallback.tabIndex = -1;
      fallback.focus();
    }
  }
  if (replies.length) {
    const where = replies.length === 1 ? (replies[0].file ? ` on ${replies[0].file}` : ' to a general comment') : ` in ${replies.length} threads`;
    announce(`The agent replied${where}.`);
  }
}

// Keep the panels mounted so switching tabs preserves drafts, selections and expanded steps.
function panel(id: Tab, children: (HTMLElement | null)[]): HTMLElement {
  return place(part(`panel:${id}`, 0, () => h('div', { id, class: 'panel' })), children);
}

function showPanel(): void {
  const tabs = app.querySelectorAll<HTMLElement>('.tabs > button');
  for (const tab of tabs) {
    const selected = tab.getAttribute('aria-controls') === activeTab;
    tab.tabIndex = selected ? 0 : -1;
    tab.setAttribute('aria-selected', String(selected));
  }
  for (const p of app.querySelectorAll<HTMLElement>('.panel')) {
    p.hidden = p.id !== activeTab;
    if (tabs.length) {
      p.setAttribute('role', 'tabpanel');
      p.setAttribute('aria-labelledby', `tab-${p.id}`);
    } else {
      p.removeAttribute('role');
      p.removeAttribute('aria-labelledby');
    }
  }
}

function selectTab(id: Tab): void {
  if (activeTab === id) return;
  scrollPositions.set(activeTab!, window.scrollY);
  activeTab = id;
  showPanel();
  updateStepStops();
  observeUnread();
  window.scrollTo(0, scrollPositions.get(id) ?? 0);
  document.getElementById(`tab-${id}`)!.focus({ preventScroll: true });
}

function moveInTabs(event: KeyboardEvent): void {
  const tabs = [...(event.currentTarget as HTMLElement).children];
  const at = tabs.indexOf(event.target as HTMLElement);
  const next = { ArrowRight: (at + 1) % tabs.length, ArrowLeft: (at + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  selectTab(tabs[next].getAttribute('aria-controls') as Tab);
}
