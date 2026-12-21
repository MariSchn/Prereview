(function () {
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');
  const GROUPS = [
    ['awaitingYou', 'Awaiting you'],
    ['awaitingAgent', 'Awaiting agent'],
    ['resolved', 'Resolved'],
  ];
  const FILE_STATUS = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed' };
  const KINDS = { nit: 'Nit', question: 'Question', blocking: 'Blocking' };
  const FLAGS = {
    context: 'The file is unchanged; the step points at it for context',
    generated: 'A lock file or generated file, which needs no step',
    'not found': 'There is no such file in the version under review',
    'points at unchanged lines': 'None of the changes in this file is on these lines',
    'all its lines changed': 'Every line it pointed at changed since the agent described the step; it stays where they were',
    'new file': 'A file the plan adds',
  };
  const STEP_STATES = {
    reviewed: ['resolved', 'Reviewed'],
    changed: ['awaitingYou', 'Changed since you reviewed it'],
    unreviewed: ['circle', 'Not reviewed'],
  };
  // What the change does to the code a box or a table cell points at
  const CODE_STATES = {
    new: 'Code the change adds',
    changed: 'Code the change edits',
    unchanged: "Code the change doesn't touch",
    removed: 'Code the change removes',
    generated: 'A lock file or generated file, which needs no step',
    'not found': 'There is no such file in the version under review',
    'new file': 'A file the plan adds',
  };
  const VERDICTS = { better: 'Better', same: 'Same', worse: 'Worse' };
  // The controls the step list moves the focus between with the arrow keys
  const STEP_STOPS = 'button.step-head, button.entry-link:not(:disabled), button.flow-box:not(:disabled), button.sequence-message:not(:disabled)';
  const CHECK_ICONS = { failing: 'x', passed: 'resolved', reported: 'circle', notRun: 'dash', outdated: 'circle', pending: 'outdated', running: 'refresh', neutral: 'dash' };
  const VIEWED = {
    unviewed: ['circle', 'Mark as viewed'],
    viewed: ['resolved', 'Mark as not viewed'],
    updated: ['awaitingYou', 'Changed since you viewed it. Mark as viewed'],
  };
  const saved = vscode.getState() || { resolvedOpen: false };
  // Everything below belongs to the review on show and is reset when another one is opened in the panel
  let reviewId;
  let activeTab;
  const scrollPositions = new Map();
  let seen = new Set();
  let parts = new Map();
  let primed = false;
  let lastJump = null;
  let editing = null;
  let focusTarget = null;
  let filesFocus = null;
  let stepsFocus = null;
  const drafts = new Map();
  let used = new Set();
  let scrolled = false;
  let state = null;
  let composing = false;
  // The walkthrough step shown open: undefined for the first, null for none
  let openStep;
  // The step the tour was on at the last render, to open the one it moves to
  let tourStep;
  // The case followed through a step's picture, by `<step id>:flow` or `<step id>:sequence`
  const followed = new Map();
  // The rows of a step's table whose notes are open, by step id
  const notesOpen = new Map();
  // What a step's flow shows, by step id: the code before the change, after it, or by default both
  const flowModes = new Map();
  // What the map of every change shows: the steps that claim each change, or what the tests ran of it
  let mapMode = 'steps';
  // A thread with new replies counts as read once most of it, or most of the panel for a long one, has been on screen
  // for a moment
  const looking = new Map();
  const visibility = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const id = entry.target.dataset.id;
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
  window.addEventListener('message', (event) => {
    // Back in view: what was on screen while the panel was hidden hasn't been looked at yet
    if (event.data?.type === 'shown') return observeUnread();
    if (event.data?.type !== 'state') return;
    if (event.data.state.reviewId !== reviewId) reset(event.data.state.reviewId);
    state = event.data.state;
    if (!composing) render();
  });
  // Outside a text box, Cmd/Ctrl+Z takes back the last resolve or viewed tick. In one, VS Code undoes the typing.
  window.addEventListener('keydown', (event) => {
    if (!(MAC ? event.metaKey : event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'z') return;
    if (event.target.closest?.('textarea, input')) return;
    post({ type: 'undo' });
  });
  vscode.postMessage({ type: 'ready' });
  setInterval(() => {
    for (const el of app.querySelectorAll('time[datetime]')) el.textContent = ago(el.getAttribute('datetime'));
  }, 30000);
  // A running check's timer ticks here, so the extension doesn't post its state every second
  setInterval(() => {
    for (const el of app.querySelectorAll('[data-started]')) el.textContent = elapsed(Number(el.dataset.started));
  }, 1000);

  // Another review in the same panel: nothing typed, seen or scrolled carries over
  function reset(id) {
    reviewId = id;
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
    followed.clear();
    notesOpen.clear();
    flowModes.clear();
    mapMode = 'steps';
    app.replaceChildren();
    window.scrollTo(0, 0);
  }

  function post(message) {
    vscode.postMessage({ ...message, reviewId });
  }

  // Read out by screen readers, which don't notice changes elsewhere on the page
  function announce(text) {
    live.textContent = '';
    setTimeout(() => (live.textContent = text), 100);
  }

  // Moves the keyboard focus to a control once the page shows the result of what the user did, for example after the
  // thread it was in moved away, unless they moved the focus elsewhere first
  function focusNext(key, reveal = true, done = () => true) {
    focusTarget = { key, reveal, done, from: document.activeElement };
  }

  function observeUnread() {
    visibility.disconnect();
    for (const timer of looking.values()) clearTimeout(timer);
    looking.clear();
    if (activeTab !== 'conversation') return;
    for (const card of app.querySelectorAll('.thread.unread')) visibility.observe(card);
  }

  function threadOf(id) {
    return state.threads.find((t) => t.id === id);
  }

  const UNSAFE_TAGS = 'script, style, link, meta, base, iframe, frame, frameset, object, embed, form, input, button, textarea, select';

  function sanitize(html) {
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

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'html') el.replaceChildren(sanitize(value));
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? '' : value);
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

  function svg(tag, attrs) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
    return el;
  }

  function avatar(mine, small) {
    const kind = mine ? 'reviewer' : 'agent';
    const el = svg('svg', { class: `avatar ${kind}${small ? ' small' : ''}`, viewBox: '0 0 16 16', 'aria-hidden': 'true' });
    el.append(svg('circle', { class: 'bg', cx: 8, cy: 8, r: 7.7 }));
    for (const d of AVATAR_GLYPHS[kind]) el.append(svg('path', { class: 'fg', d }));
    return el;
  }

  function cleanArt() {
    const el = svg('svg', { class: 'clean-art', viewBox: '0 0 120 72', 'aria-hidden': 'true' });
    el.innerHTML =
      '<path class="page" d="M4 14h42a4 4 0 0 1 4 4v36a4 4 0 0 1-4 4H4a4 4 0 0 1-4-4V18a4 4 0 0 1 4-4z"/>' +
      '<path class="page line" d="M12 30h24M12 38h16M12 46h20"/>' +
      '<path class="page" d="M70 14h42a4 4 0 0 1 4 4v36a4 4 0 0 1-4 4H70a4 4 0 0 1-4-4V18a4 4 0 0 1 4-4z"/>' +
      '<path class="page line" d="M78 30h24M78 38h16M78 46h20"/>' +
      '<circle class="badge" cx="60" cy="38" r="13"/>' +
      '<path class="tick" d="M54 38.4l3.6 3.6 8-8.4"/>';
    return el;
  }

  function emptyArt() {
    const el = svg('svg', { class: 'empty-art', viewBox: '0 0 76 56', 'aria-hidden': 'true' });
    el.innerHTML =
      '<path class="you" d="M9 4h30a5 5 0 0 1 5 5v14a5 5 0 0 1-5 5H20l-8 7v-7H9a5 5 0 0 1-5-5V9a5 5 0 0 1 5-5z"/>' +
      '<path class="you line" d="M12 12.5h22M12 19.5h14"/>' +
      '<path class="agent" d="M37 18h30a5 5 0 0 1 5 5v14a5 5 0 0 1-5 5h-3v7l-8-7H37a5 5 0 0 1-5-5V23a5 5 0 0 1 5-5z"/>' +
      '<path class="agent line" d="M40 26.5h24M40 33.5h16"/>';
    return el;
  }

  function icon(name, cls) {
    const el = svg('svg', { class: `icon icon-${name}${cls ? ` ${cls}` : ''}`, viewBox: '0 0 16 16', 'aria-hidden': 'true' });
    el.innerHTML = ICONS[name];
    return el;
  }

  function filePath(file) {
    const slash = file.lastIndexOf('/');
    return [slash >= 0 ? h('span', { class: 'dir' }, file.slice(0, slash + 1)) : null, h('span', { class: 'base' }, file.slice(slash + 1))];
  }

  function button(label, kind, onclick, iconName, key) {
    return h('button', { class: kind, type: 'button', 'data-key': key, onclick }, iconName ? icon(iconName) : null, label);
  }

  function iconButton(name, label, onclick, kind = '', key) {
    return h('button', { class: `icon-button ${kind}`, type: 'button', title: label, 'aria-label': label, 'data-key': key, onclick }, icon(name));
  }

  function keys(...names) {
    return names.map((name) => h('kbd', {}, name));
  }

  function command(name) {
    return () => post({ type: 'command', name });
  }

  function reduceMotion() {
    return document.body.classList.contains('vscode-reduce-motion');
  }

  function plural(n, word) {
    return `${n} ${word}${n === 1 ? '' : 's'}`;
  }

  function ago(iso) {
    const seconds = (Date.now() - Date.parse(iso)) / 1000;
    if (isNaN(seconds)) return '';
    if (seconds < 60) return 'just now';
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
    if (seconds < 7 * 86400) return `${Math.floor(seconds / 86400)}d ago`;
    return new Date(iso).toLocaleDateString();
  }

  const FORMATS = {
    bold: { label: 'Bold', key: 'b', wrap: ['**', '**'] },
    italic: { label: 'Italic', key: 'i', wrap: ['_', '_'] },
    code: { label: 'Code', key: 'e', wrap: ['`', '`'], block: ['```\n', '\n```'] },
    link: { label: 'Link', wrap: ['[', '](url)'] },
    quote: { label: 'Quote', prefix: () => '> ' },
    bullets: { label: 'Bulleted list', prefix: () => '- ' },
    numbers: { label: 'Numbered list', prefix: (i) => `${i + 1}. ` },
  };

  function format(area, name) {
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
  function toolbar(area) {
    const mod = MAC ? '⌘' : 'Ctrl+';
    const bar = h(
      'span',
      { class: 'toolbar', role: 'toolbar', 'aria-label': 'Formatting' },
      Object.entries(FORMATS).map(([name, f], i) => {
        const label = f.key ? `${f.label} (${mod}${f.key.toUpperCase()})` : f.label;
        const el = iconButton(name, label, () => format(area, name));
        el.tabIndex = i ? -1 : 0;
        // Keep the focus and selection in the textarea.
        el.addEventListener('mousedown', (event) => event.preventDefault());
        return el;
      }),
    );
    bar.addEventListener('keydown', (event) => {
      const buttons = [...bar.children];
      const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
      const next = step && buttons[buttons.indexOf(document.activeElement) + step];
      if (!next) return;
      event.preventDefault();
      for (const b of buttons) b.tabIndex = b === next ? 0 : -1;
      next.focus();
    });
    return bar;
  }

  function textarea(key, props, initial = '') {
    const area = h('textarea', { 'data-key': key, ...props });
    area.value = initial;
    const sync = () => area.classList.toggle('filled', area.value.trim() !== '');
    area.addEventListener('input', sync);
    area.addEventListener('keydown', (event) => {
      if (!(MAC ? event.metaKey : event.ctrlKey) || event.shiftKey || event.altKey) return;
      const name = Object.keys(FORMATS).find((n) => FORMATS[n].key === event.key.toLowerCase());
      if (!name) return;
      // Don't let the webview forward the key to VS Code, where Ctrl/Cmd+B toggles the sidebar.
      event.preventDefault();
      event.stopPropagation();
      format(area, name);
    });
    sync();
    return area;
  }

  function onSubmit(area, send) {
    area.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        send();
      }
    });
  }

  // Reuses a part of the page while the data it shows is unchanged, so its scroll position, focus, selection
  // and open <details> survive updates
  function part(key, data, build) {
    used.add(key);
    const sig = JSON.stringify(data);
    const known = parts.get(key);
    if (known && known.sig === sig) return known.el;
    const el = build();
    parts.set(key, { sig, el });
    return el;
  }

  // Puts children in order, moving only the ones that are out of place, as a node that moves loses its focus and the
  // scroll positions inside it. Removing the old children first keeps the ones after them where they are.
  function place(parent, children) {
    children = children.filter(Boolean);
    const keep = new Set(children);
    for (const child of [...parent.childNodes]) if (!keep.has(child)) child.remove();
    children.forEach((child, i) => {
      if (parent.childNodes[i] !== child) parent.insertBefore(child, parent.childNodes[i] ?? null);
    });
    return parent;
  }

  function render() {
    for (const area of app.querySelectorAll('textarea[data-key]')) drafts.set(area.dataset.key, area.value);
    const active = document.activeElement;
    const focused = active instanceof HTMLElement && app.contains(active) && active.dataset.key ? active : null;
    const typing = focused instanceof HTMLTextAreaElement ? { start: focused.selectionStart, end: focused.selectionEnd } : null;
    const before = new Map();
    for (const el of app.querySelectorAll('[data-flip]')) {
      const rect = el.getBoundingClientRect();
      if (rect.height) before.set(el.dataset.flip, rect.top);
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
    ].filter(Boolean);
    if (!activeTab) {
      if (state.plan?.phase === 'draft' && state.walkthrough.state === 'steps') activeTab = 'walkthrough';
      else if (files && !state.plan && !state.description && !state.threads.length) activeTab = state.walkthrough.state === 'steps' ? 'walkthrough' : 'files';
    }
    const previousTab = activeTab;
    if (!panels.some((p) => p.id === activeTab)) activeTab = 'conversation';
    const nav = panels.length > 1 ? tabs(panels) : null;
    place(app, [topbar(), header(), fileProblem(), changesProblem(), sinceReview(), nav, ...panels]);
    showPanel();
    for (const key of parts.keys()) if (!used.has(key)) parts.delete(key);
    primed = true;
    titleObserver.disconnect();
    titleObserver.observe(app.querySelector('.title'));
    app.querySelector('.topbar').classList.toggle('visible', scrolled);

    if (animate) {
      for (const el of app.querySelectorAll('[data-flip]')) {
        const rect = el.getBoundingClientRect();
        if (!rect.height) continue;
        const top = before.get(el.dataset.flip);
        if (top === undefined) {
          el.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 280, easing: 'ease-out' });
        } else if (Math.abs(top - rect.top) > 1) {
          el.animate([{ transform: `translateY(${top - rect.top}px)` }, { transform: 'none' }], { duration: 380, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
        }
      }
    }
    // Text boxes that were rebuilt get back what was typed in them
    for (const area of app.querySelectorAll('textarea[data-key]')) {
      const draft = drafts.get(area.dataset.key);
      if (draft !== undefined && area.value !== draft) {
        area.value = draft;
        area.dispatchEvent(new Event('input'));
      }
    }
    updateFileStops();
    updateStepStops();
    observeUnread();
    const from = focusTarget?.from;
    const moved = focusTarget && active !== from && !(active?.dataset?.key && active.dataset.key === from?.dataset?.key);
    const wanted = focusTarget && !moved && focusTarget.done() ? focusTarget : null;
    if (moved || wanted) focusTarget = null;
    const target = wanted && app.querySelector(`[data-key="${CSS.escape(wanted.key)}"]`);
    if (target && target !== document.activeElement) {
      target.focus({ preventScroll: true });
      if (wanted.reveal) target.scrollIntoView({ block: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' });
    } else if (focused && document.activeElement !== focused) {
      // The control that had the focus was moved or rebuilt: focus it or its new copy, without scrolling the page to it
      const copy = focused.isConnected ? focused : app.querySelector(`[data-key="${CSS.escape(focused.dataset.key)}"]`);
      if (copy) {
        copy.focus({ preventScroll: true });
        if (typing) copy.setSelectionRange(typing.start, typing.end);
      } else if (previousTab !== activeTab) {
        const fallback = app.querySelector('.tab[aria-selected="true"]') ?? app.querySelector('.title');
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
  function panel(id, children) {
    return place(part(`panel:${id}`, 0, () => h('div', { id, class: 'panel' })), children);
  }

  function showPanel() {
    const tabs = app.querySelectorAll('.tabs > button');
    for (const tab of tabs) {
      const selected = tab.getAttribute('aria-controls') === activeTab;
      tab.tabIndex = selected ? 0 : -1;
      tab.setAttribute('aria-selected', String(selected));
    }
    for (const p of app.querySelectorAll('.panel')) {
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

  function selectTab(id) {
    if (activeTab === id) return;
    scrollPositions.set(activeTab, window.scrollY);
    activeTab = id;
    showPanel();
    updateStepStops();
    observeUnread();
    window.scrollTo(0, scrollPositions.get(id) ?? 0);
    document.getElementById(`tab-${id}`).focus({ preventScroll: true });
  }

  function moveInTabs(event) {
    const tabs = [...event.currentTarget.children];
    const at = tabs.indexOf(event.target);
    const next = { ArrowRight: (at + 1) % tabs.length, ArrowLeft: (at + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    selectTab(tabs[next].getAttribute('aria-controls'));
  }

  function header() {
    const s = state;
    // Lines in files not marked as viewed, counting a file changed since then in full
    const unviewed = s.files.filter((f) => f.viewed !== 'viewed');
    const left = unviewed.reduce((n, f) => n + (f.added ?? 0) + (f.deleted ?? 0), 0);
    const [tone, title, text, waiting] = status();
    const ready = tone === 'idle' && s.files.length && s.plan?.phase !== 'draft';
    const data = [tone, title, text, waiting, s.title, s.titleFromAgent, s.base, s.target, s.worktree, s.files.length, s.added, s.deleted, left, unviewed.length, !!s.changesError, s.threads.length, s.plan?.phase];
    return part('header', data, () =>
      h(
        'header',
        { class: 'header' },
        h(
          'div',
          { class: 'header-top' },
          h('h1', { class: s.titleFromAgent ? 'title' : 'title untitled' }, s.title),
          h(
            'div',
            { class: 'actions' },
            s.files.length
              ? h(
                  'button',
                  { type: 'button', class: ready ? 'primary' : 'secondary', 'data-key': 'open-changes', title: 'Open all changes', 'aria-label': 'Open all changes', onclick: command('openAllChanges') },
                  icon('diff'),
                  h('span', {}, 'Open all changes'),
                )
              : null,
            copyButton(ready || !s.threads.length ? 'secondary' : 'primary', 'copy:header'),
            moreActions(),
          ),
        ),
        h(
          'div',
          { class: 'meta' },
          waiting
            ? h(
                'button',
                { class: 'plain topbar-status awaitingYou', type: 'button', title: 'Go to thread', 'data-key': 'go-to-thread', onclick: () => jumpTo(nextWaiting(waiting)) },
                statusIcon(tone),
                text,
                icon('forward'),
              )
            : s.files.length || s.threads.length || s.plan
              ? h('span', { class: `topbar-status ${tone}`, title: text }, statusIcon(tone), title)
              : null,
          s.titleFromAgent
            ? h(
                'span',
                { class: 'branches' },
                h('code', { class: 'branch', title: 'Base' }, icon('branch'), s.base),
                icon('arrow', 'into'),
                h('code', { class: 'branch', title: 'Under review' }, icon('branch'), s.target),
              )
            : null,
          s.worktree ? h('span', { class: 'meta-item', title: `Checked out in ${s.worktree}` }, icon('worktree'), 'In worktree') : null,
          s.files.length
            ? [
                h(
                  'span',
                  { class: 'meta-item diffstat', title: `${s.added} added, ${s.deleted} deleted` },
                  h('span', { class: 'added' }, `+${s.added}`),
                  h('span', { class: 'deleted' }, `−${s.deleted}`),
                ),
                h(
                  'span',
                  { class: 'meta-item', title: 'Added and deleted lines in files not marked as viewed' },
                  unviewed.length ? `${plural(left, 'line')} to review` : [icon('check'), 'All viewed'],
                ),
              ]
            : s.changesError
              ? null
              : s.threads.length || s.plan
                ? h('span', { class: 'meta-item' }, 'No file changes')
                : h('span', { class: 'meta-item in-sync' }, icon('check'), 'In sync'),
        ),
      ),
    );
  }

  const COPY = {
    copyPrompt: ['Copy prompt for agent', 'Copies the review file path with an instruction to address it'],
    copyReviewAgentPrompt: ['Copy prompt for review agent', 'Copies the review file path with an instruction to review the changes'],
    copyWalkthroughPrompt: ['Copy walkthrough prompt', 'Copies the review file path with an instruction to write a walkthrough'],
    copyPlanPrompt: ['Copy plan prompt', 'Copies the review file path with an instruction to plan the change in it, to paste with the task'],
  };

  // Copies what to tell an agent: the review file's path, with an instruction to address it, to review the changes, to
  // write a walkthrough or to plan the change
  function copyButton(kind, key, type = 'copyPrompt') {
    const [label, title] = COPY[type];
    let reset;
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

  function status() {
    const { counts, threads } = state;
    if (counts.awaitingYou) {
      const waiting = threads
        .filter((t) => t.status === 'awaitingYou')
        .sort((a, b) => Number(b.unread > 0) - Number(a.unread > 0))
        .map((t) => t.id);
      const text = `${plural(counts.awaitingYou, 'thread')} ${counts.awaitingYou === 1 ? 'needs' : 'need'} your reply`;
      return ['awaitingYou', 'Your turn', text, waiting];
    }
    if (counts.awaitingAgent) return ['awaitingAgent', "Agent's turn", 'Copy the prompt, or send it to the terminal your agent runs in.'];
    if (state.plan?.phase === 'draft' && state.walkthrough.state === 'steps') {
      return ['idle', 'Plan ready for review', 'Comment on its steps, or approve it so the agent builds it.'];
    }
    if (counts.resolved) return ['resolved', 'All threads resolved', 'Finish the review once you are happy with the changes.'];
    if (!state.files.length && !state.threads.length) {
      return state.changesError ? ['idle', "Couldn't load the changes", state.changesError] : ['resolved', 'In sync', 'The two sides match.'];
    }
    return ['idle', 'Ready for review', 'Open the changes and comment on any line.'];
  }

  function moreActions() {
    const trigger = iconButton('more', 'More review actions', null, 'more', 'more-actions');
    trigger.setAttribute('popovertarget', 'review-actions');
    const menu = h(
      'div',
      { id: 'review-actions', popover: 'auto', class: 'more-actions', onclick: () => menu.hidePopover() },
      button('Send to agent terminal', 'ghost', () => post({ type: 'sendToTerminal' }), 'terminal'),
      !state.files.length ? button('Refresh', 'ghost', command('refresh'), 'refresh') : null,
      button('Finish review', 'ghost danger', command('finishReview'), 'finish'),
    );
    return [trigger, menu];
  }

  function statusIcon(tone) {
    return icon(tone === 'idle' ? 'comment' : tone);
  }

  function topbar() {
    const [tone, title] = status();
    return part('topbar', [tone, title, state.title], () =>
      h(
        'div',
        { class: 'topbar' },
        h(
          'div',
          { class: 'topbar-inner' },
          h('span', { class: `topbar-status ${tone}` }, statusIcon(tone), title),
          h('span', { class: 'topbar-title' }, state.title),
          copyButton('primary', 'copy:topbar'),
        ),
      ),
    );
  }

  function tabs(panels) {
    const { counts, threads, files, walkthrough, checks, plan } = state;
    const nav = part('tabs', 0, () => h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Review', onkeydown: moveInTabs }));
    const tab = (id, name, glyph, summary, segments) =>
      part(`tab:${id}`, [name, glyph, summary, segments], () =>
        h(
          'button',
          {
            id: `tab-${id}`,
            class: 'plain tab',
            type: 'button',
            role: 'tab',
            'aria-controls': id,
            'data-key': `tab:${id}`,
            title: `${name} · ${summary}`,
            onclick: () => selectTab(id),
          },
          h('span', { class: 'tab-label' }, icon(glyph), name),
          h('span', { class: 'tab-summary' }, segments ? meter(segments) : null, h('span', {}, summary)),
        ),
      );
    const items = panels.map(({ id }) => {
      if (id === 'conversation') {
        return tab(id, 'Conversation', 'comment', threads.length ? `${counts.resolved} of ${threads.length} resolved` : 'No threads', [
          [counts.resolved, 'resolved', 'Resolved'],
          [counts.awaitingAgent, 'awaitingAgent', 'Awaiting agent'],
          [counts.awaitingYou, 'awaitingYou', 'Awaiting you'],
        ]);
      }
      if (id === 'files') {
        const viewed = files.filter((f) => f.viewed === 'viewed').length;
        const updated = files.filter((f) => f.viewed === 'updated').length;
        return tab(id, 'Files', 'file', `${viewed} of ${files.length} viewed`, [
          [viewed, 'resolved', 'Viewed'],
          [updated, 'awaitingYou', 'Changed since viewed'],
          [files.length - viewed - updated, 'rest', 'Not viewed'],
        ]);
      }
      if (id === 'checks') {
        const problem = checks.runError || checks.error || checks.unreadable || checks.rows.some((r) => r.tone === 'failing');
        const summary = checks.running ? `Running · ${checks.summary}` : checks.summary;
        return tab(id, 'Checks', problem ? 'x' : checks.running ? 'refresh' : 'checks', summary);
      }
      const label = plan ? 'Plan' : 'Walkthrough';
      if (walkthrough.state !== 'steps') {
        if (walkthrough.state === 'unreadable') return tab(id, label, 'x', 'Unreadable');
        if (walkthrough.state === 'unsafeNames' || state.fileError) return tab(id, label, 'steps', 'Unavailable');
        return tab(id, label, 'steps', plan || walkthrough.asked ? 'Requested' : 'Ask the agent');
      }
      const { reviewed, total } = walkthrough.progress;
      const steps = plural(walkthrough.steps.length, 'step');
      if (plan?.phase === 'draft') return tab(id, label, 'steps', `Draft · ${steps}`);
      if (!total) return tab(id, label, 'steps', steps);
      return tab(id, label, 'steps', `${reviewed} of ${total} reviewed`, [
        [reviewed, 'resolved', 'Reviewed'],
        [total - reviewed, 'rest', 'Not reviewed'],
      ]);
    });
    return place(nav, items);
  }

  function sinceReview() {
    const updated = state.files.filter((f) => f.viewed === 'updated').length;
    const sinceHandoff = state.handoff?.changed ?? 0;
    const stepsChanged = state.handoff?.steps ?? 0;
    if (!updated && !sinceHandoff) return null;
    return part('since', [updated, sinceHandoff, stepsChanged], () =>
      h(
        'div',
        { class: 'since' },
        updated
          ? h(
              'button',
              { class: 'plain since-viewed', type: 'button', 'data-key': 'since-viewed', onclick: () => post({ type: 'command', name: 'openAllSinceViewed' }) },
              icon('history'),
              h('span', {}, `${plural(updated, 'file')} changed since you viewed ${updated === 1 ? 'it' : 'them'}`),
              h('span', { class: 'since-viewed-action' }, 'Show changes'),
            )
          : null,
        sinceHandoff
          ? h(
              'button',
              { class: 'plain since-viewed', type: 'button', 'data-key': 'since-handoff', onclick: () => post({ type: 'command', name: 'openSinceHandoff' }) },
              icon('history'),
              h('span', {}, `${plural(sinceHandoff, 'file')}${stepsChanged ? ` (${plural(stepsChanged, 'step')})` : ''} changed since you handed off`),
              h('span', { class: 'since-viewed-action' }, 'Show changes'),
            )
          : null,
      ),
    );
  }

  // How the agent says it verified the change, and whether that is about the code on screen. Agent text sits in
  // elements of its own, apart from Prereview's status.
  function checksCard() {
    const c = state.checks;
    if (!state.files.length && !state.threads.length && !c.rows.length && !c.unreadable) return null;
    return part('checks', c, () =>
      h(
        'section',
        { class: 'card checks-card', 'aria-label': 'Checks', 'data-flip': 'checks' },
        h('div', { class: 'card-head' }, h('strong', {}, 'Checks'), h('span', { class: 'checks-summary muted' }, c.summary)),
        c.rows.length
          ? h('ul', { class: 'check-list' }, c.rows.map(checkRow))
          : c.unreadable
            ? null
            : h(
                'div',
                { class: 'checks-section muted' },
                'Nothing reported yet. The agent reports the checks it ran and what it tried by hand when it picks up the review, and again after it changes the code.',
              ),
        c.unreadable
          ? h(
              'div',
              { class: 'checks-section unreadable' },
              h('span', { class: 'muted' }, `${plural(c.unreadable, 'check')} in the review file can't be read.`),
              button('Open review file', 'ghost', () => post({ type: 'openReviewFile' })),
            )
          : null,
        c.error ? h('div', { class: 'checks-section muted' }, "Prereview can't tell which code the checks are about: ", h('span', { class: 'agent-text' }, c.error)) : null,
        h(
          'div',
          { class: 'checks-section checks-foot' },
          c.hint ? h('span', { class: 'muted agent-text' }, c.hint) : null,
          c.runError ? h('span', { class: 'muted' }, "Prereview couldn't start the checks: ", h('span', { class: 'agent-text' }, c.runError)) : null,
          h(
            'span',
            { class: 'checks-buttons' },
            button('Pin a check…', 'ghost', () => post({ type: 'pinCheck' }), null, 'pin-check'),
            c.runnable ? button('Run checks', 'secondary', command('runChecks'), null, 'run-checks') : null,
            c.running ? button('Stop', 'secondary', command('stopChecks'), null, 'stop-checks') : null,
          ),
        ),
        c.edits.length
          ? h(
              'div',
              { class: 'checks-section checks-edits' },
              icon('prereview', 'mark'),
              h('span', {}, 'This change edits how checks run:'),
              c.edits.map((e) =>
                h(
                  'button',
                  { class: 'plain check-edit', type: 'button', title: 'Open in diff', onclick: () => post({ type: 'openFile', path: e.file }) },
                  h('span', { class: 'agent-text file-name' }, e.label),
                  e.detail ? h('span', { class: 'agent-text muted' }, `(${e.detail})`) : null,
                ),
              ),
            )
          : null,
      ),
    );
  }

  function checkRow(r) {
    const look = r.look ?? r.tone;
    const hint = state.checks.hint;
    const actions = [
      r.draft ? button('Send to agent', 'ghost', () => addToComposer(r.draft, 'start'), null, `check-send:${r.key}`) : null,
      r.output ? button('Show output', 'ghost', () => post({ type: 'showCheckOutput', key: r.key }), null, `check-output:${r.key}`) : null,
      r.stop ? button('Stop', 'ghost', command('stopChecks'), null, `check-stop:${r.key}`) : null,
      r.run
        ? h(
            'button',
            { class: 'ghost', type: 'button', 'data-key': `check-run:${r.key}`, disabled: !!hint, title: hint, onclick: () => post({ type: 'runCheck', key: r.key }) },
            r.run,
          )
        : null,
      r.pinned
        ? button('Unpin', 'ghost', () => post({ type: 'unpinCheck', key: r.key }), null, `check-pin:${r.key}`)
        : r.command && !r.refusal
          ? button('Pin', 'ghost', () => post({ type: 'pinCheck', key: r.key }), null, `check-pin:${r.key}`)
          : null,
    ].filter(Boolean);
    return h(
      'li',
      { class: `check ${look}` },
      icon(CHECK_ICONS[look], 'check-icon'),
      h('span', { class: 'check-name agent-text' }, r.name),
      r.command ? h('span', { class: 'check-command agent-text' }, r.command) : null,
      h('span', { class: 'check-status' }, r.status, r.started ? [' · ', h('span', { 'data-started': r.started }, elapsed(r.started))] : null),
      actions.length ? h('span', { class: 'check-actions' }, actions) : null,
      r.changed
        ? h(
            'div',
            { class: 'check-detail' },
            r.changed.map((c) =>
              h('button', { class: 'plain check-edit', type: 'button', title: 'Open in diff', onclick: () => post({ type: 'openFile', path: c.file }) }, h('span', { class: 'agent-text file-name' }, c.label)),
            ),
          )
        : null,
      r.note ? h('div', { class: 'check-note' }, '“', h('span', { class: 'agent-text' }, r.note), '”') : null,
      r.refusal ? h('div', { class: 'check-detail muted' }, "Won't run: ", r.refusal) : null,
    );
  }

  function elapsed(start) {
    const s = Math.max(0, Math.round((Date.now() - start) / 1000));
    return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
  }

  function showChecks() {
    selectTab('checks');
    window.scrollTo(0, 0);
  }

  function meter(segments) {
    return h(
      'span',
      { class: 'bar', 'aria-hidden': 'true' },
      segments
        .filter(([n]) => n)
        .map(([n, cls, title]) => {
          const seg = h('span', { class: `seg ${cls}`, title: `${title}: ${n}` });
          seg.style.flexGrow = n;
          return seg;
        }),
    );
  }

  // A thread with new replies not just visited, otherwise the one after the last visited
  function nextWaiting(waiting) {
    lastJump = waiting.find((id) => id !== lastJump && threadOf(id)?.unread > 0) ?? waiting[(waiting.indexOf(lastJump) + 1) % waiting.length];
    return lastJump;
  }

  function jumpTo(id) {
    const card = app.querySelector(`.thread[data-id="${CSS.escape(id)}"]`);
    if (!card) return;
    selectTab('conversation');
    const group = card.closest('details.group');
    if (group) group.open = true;
    card.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'center' });
    card.querySelector('textarea.reply')?.focus({ preventScroll: true });
    card.classList.remove('flash');
    void card.offsetWidth;
    card.classList.add('flash');
  }

  function filesCard() {
    if (!state.files.length) return null;
    const list = part('files', 0, () => {
      const list = h('ul', { class: 'card file-list', 'aria-label': 'Changed files' });
      list.addEventListener('keydown', moveInFiles);
      list.addEventListener('focusin', (event) => {
        filesFocus = event.target.dataset.key ?? filesFocus;
        updateFileStops();
      });
      return list;
    });
    list.classList.toggle('has-updated', state.files.some((f) => f.viewed === 'updated'));
    return place(
      list,
      state.files.map((f) => part(`file:${f.path}`, f, () => fileRow(f))),
    );
  }

  // The file list is one Tab stop: up and down move between files, left and right between a file's controls
  function moveInFiles(event) {
    const rows = [...event.currentTarget.children];
    const row = rows.find((r) => r.contains(document.activeElement));
    if (!row) return;
    const controls = (r) => [...r.querySelectorAll('button')];
    const column = controls(row).indexOf(document.activeElement);
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    let next;
    if (step) {
      const other = rows[rows.indexOf(row) + step];
      next = other && controls(other)[Math.min(column, controls(other).length - 1)];
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      next = controls(row)[column + (event.key === 'ArrowRight' ? 1 : -1)];
    } else if (event.key === 'Home' || event.key === 'End') {
      next = controls(rows[event.key === 'Home' ? 0 : rows.length - 1])[0];
    }
    if (!next) return;
    event.preventDefault();
    next.focus();
  }

  function updateFileStops() {
    const buttons = [...app.querySelectorAll('.file-list button')];
    const current = buttons.find((b) => b.dataset.key === filesFocus) ?? buttons.find((b) => b.classList.contains('file-link'));
    for (const b of buttons) b.tabIndex = b === current ? 0 : -1;
  }

  function fileRow(f) {
    const [iconName, title] = VIEWED[f.viewed];
    const slash = f.path.lastIndexOf('/');
    const steps = f.steps?.length ? `Step${f.steps.length === 1 ? '' : 's'} ${f.steps.join(', ')}` : '';
    const label = `Viewed: ${f.path}${f.viewed === 'updated' ? ', changed since you viewed it' : ''}`;
    return h(
      'li',
      { class: `file-row ${f.viewed}` },
      h(
        'button',
        {
          class: 'view-toggle',
          type: 'button',
          title,
          'aria-label': label,
          'aria-pressed': f.viewed === 'viewed' ? 'true' : 'false',
          'data-key': `viewed:${f.path}`,
          onclick: () => post({ type: 'viewed', path: f.path, viewed: f.viewed !== 'viewed' }),
        },
        icon(iconName),
      ),
      h(
        'button',
        {
          class: 'plain file-link',
          type: 'button',
          title: f.status === 'R' ? `${f.oldPath} → ${f.path}` : f.path,
          'aria-label': `${f.path}, ${FILE_STATUS[f.status].toLowerCase()}${f.open ? `, ${plural(f.open, 'open thread')}` : ''}`,
          'data-key': `file:${f.path}`,
          onclick: () => post({ type: 'openFile', path: f.path }),
        },
        h(
          'span',
          { class: 'file-path' },
          slash >= 0 ? h('span', { class: 'file-dir' }, f.path.slice(0, slash + 1)) : null,
          h('span', { class: `file-name ${f.status}` }, f.path.slice(slash + 1)),
          steps ? h('span', { class: 'file-steps', title: steps }, steps) : null,
        ),
        h('span', { class: 'file-threads', title: f.open ? plural(f.open, 'open thread') : undefined }, f.open ? [icon('comment'), f.open] : null),
        h('span', { class: 'added' }, f.added ? `+${f.added}` : ''),
        h('span', { class: 'deleted' }, f.deleted ? `−${f.deleted}` : ''),
        h('span', { class: `file-status ${f.status}`, title: FILE_STATUS[f.status] }, f.status),
      ),
      f.viewed === 'updated'
        ? iconButton('history', 'Open changes since viewed', () => post({ type: 'sinceViewed', path: f.path }), 'since-viewed-file', `since:${f.path}`)
        : h('span'),
    );
  }

  function fileProblem() {
    if (!state.fileError && !state.unreadable) return null;
    return part('file-problem', [state.fileError, state.unreadable], () =>
      h(
        'div',
        { class: 'notice', role: 'alert', 'data-flip': 'file-error' },
        h('strong', {}, state.fileError ? "The review file can't be read" : `${plural(state.unreadable, 'thread')} in the review file can't be read`),
        h(
          'span',
          { class: 'muted' },
          state.fileError
            ? `${state.fileError} Your comments can't be saved until it is fixed. The agent may still be writing it.`
            : 'They have no comment text Prereview can read, so they are not shown here. They stay in the file.',
        ),
        h('div', { class: 'empty-actions' }, button('Open review file', 'secondary', () => post({ type: 'openReviewFile' }), 'file')),
      ),
    );
  }

  function changesProblem() {
    if (!state.changesError) return null;
    return part('changes-problem', [state.changesError, state.threads.length > 0], () =>
      h(
        'div',
        { class: state.threads.length ? 'notice' : 'empty-state error', 'data-flip': 'error' },
        h('strong', {}, "Couldn't load the changes"),
        h('span', { class: 'muted' }, state.changesError),
        h('div', { class: 'empty-actions' }, button('Refresh', 'secondary', command('refresh'), 'refresh', 'refresh')),
      ),
    );
  }

  function description() {
    if (!state.description) return null;
    const section = part('description', 0, () => h('details', { class: 'description', open: true }));
    return place(section, [
      part('description-head', 0, () =>
        h('summary', { 'data-key': 'description' }, avatar(false, true), h('strong', {}, 'Agent summary'), icon('chevron', 'toggle')),
      ),
      part('description-body', [state.description, state.files.length], () => linkify(h('div', { class: 'markdown', html: state.description }))),
    ]);
  }

  function walkthroughCard(checks) {
    const w = state.walkthrough;
    if (w.state === 'unreadable') {
      return part('walkthrough-row', w.state, () =>
        h(
          'div',
          { class: 'empty-state', 'data-flip': 'walkthrough' },
          h('span', { class: 'muted' }, "The walkthrough in the review file can't be read."),
          button('Open review file', 'ghost', () => post({ type: 'openReviewFile' }), 'file'),
        ),
      );
    }
    if (w.state !== 'steps') {
      // Without changes, the empty state offers the plan prompt.
      if (!state.files.length && !state.plan) return null;
      const text =
        w.state === 'unsafeNames'
          ? "No walkthrough. Prereview doesn't offer the prompt for branch names with characters a shell treats specially."
          : state.plan
            ? 'The steps will appear here when the agent writes the plan.'
            : w.asked
              ? 'The steps will appear here when the agent writes the walkthrough.'
              : 'Ask the agent to explain the change step by step, with links to the code.';
      // While the file can't be read, the prompt couldn't add the skeleton, so it isn't offered
      const offer = w.state === 'none' && !state.fileError && !state.plan;
      return part('walkthrough-row', [w.state, w.asked, offer, !!state.plan], () =>
        h(
          'div',
          { class: 'empty-state', 'data-flip': 'walkthrough' },
          h('strong', {}, state.plan ? 'Waiting for a plan' : w.asked ? 'Walkthrough requested' : 'No walkthrough yet'),
          h('span', { class: 'muted' }, text),
          offer
            ? h(
                'span',
                { class: 'handoff' },
                copyButton('primary', 'copy:walkthrough', 'copyWalkthroughPrompt'),
                iconButton('terminal', 'Send to agent terminal', command('sendWalkthroughPromptToTerminal'), 'terminal-button'),
              )
            : null,
        ),
      );
    }
    // The step the tour moved to, which narrates where it is when notes don't show
    if (w.tour.step !== tourStep && w.tour.step) openStep = w.tour.step;
    tourStep = w.tour.step;
    // The step the reviewer opened, or the first one not reviewed
    const current = w.steps.find((s) => s.counted && s.state !== 'reviewed') ?? w.steps[0];
    const open = openStep === null || w.steps.some((s) => s.id === openStep) ? openStep : current?.id;
    const card = part('walkthrough', 0, () => h('section', { class: 'card walkthrough', 'aria-label': 'Walkthrough', 'data-flip': 'walkthrough' }));
    const plan = state.plan;
    const head = part('walkthrough-head', [w.steps.length, w.budget, plan?.phase, w.tour.next, w.tour.started], () =>
      h(
        'div',
        { class: 'card-head' },
        avatar(false, true),
        h('strong', {}, plural(w.steps.length, 'step')),
        w.budget ? h('span', { class: 'budget' }, icon('prereview', 'mark'), w.budget) : null,
        plan ? h('span', { class: `pill plan-phase ${plan.phase}` }, plan.phase === 'draft' ? 'Draft' : 'Approved') : null,
        h('span', { class: 'spacer' }),
        w.tour.next
          ? h(
              'button',
              { class: 'primary', type: 'button', 'data-key': 'continue-walkthrough', title: `Next: ${w.tour.next}`, onclick: () => post({ type: 'continueWalkthrough' }) },
              icon('forward'),
              w.tour.started ? 'Continue walkthrough' : 'Start walkthrough',
            )
          : null,
      ),
    );
    // Where the plan stands, and approving it or taking the approval back
    const planRow = plan
      ? part('plan', [plan.phase, plan.approvedAt], () =>
          h(
            'div',
            { class: 'walkthrough-section plan-row' },
            plan.phase === 'draft'
              ? [
                  h('span', { class: 'muted' }, 'Comment on the steps or approve the plan so the agent builds it.'),
                  button('Approve plan', 'primary', approvePlan, 'check', 'approve-plan'),
                ]
              : [
                  plan.approvedAt
                    ? h('span', { class: 'muted' }, 'You approved it ', h('time', { datetime: plan.approvedAt }, ago(plan.approvedAt)), '.')
                    : h('span', { class: 'muted' }, "The review file says it is approved, but it wasn't approved in this window, so Prereview can't compare the code with it."),
                  button('Reopen plan', 'ghost', () => post({ type: 'reopenPlan' }), null, 'reopen-plan'),
                ],
          ),
        )
      : null;
    const attention = w.steps.filter((s) => s.attention);
    const list = place(
      part('walkthrough-steps', 0, () => {
        const ol = h('ol', { class: 'steps', 'aria-label': 'Steps' });
        ol.addEventListener('keydown', moveInSteps);
        ol.addEventListener('focusin', (event) => {
          if (!event.target.matches(STEP_STOPS)) return;
          stepsFocus = event.target.dataset.key;
          updateStepStops();
        });
        return ol;
      }),
      w.steps.map((s) =>
        part(
          `step:${s.id}`,
          [s, s.id === open, state.files.length, state.plan?.phase, followed.get(`${s.id}:flow`), followed.get(`${s.id}:sequence`), [...(notesOpen.get(s.id) ?? [])], flowModes.get(s.id)],
          () => stepRow(s, s.id === open),
        ),
      ),
    );
    // How the code holds to the plan approved in this window
    const facts = w.plan;
    const planFacts =
      facts && (facts.summary || facts.files.length || facts.dropped.length)
        ? part('plan-facts', facts, () =>
            h(
              'div',
              { class: 'walkthrough-section plan-facts' },
              facts.summary ? hintFact(facts.summary) : null,
              facts.files.length
                ? hintFact(
                    h('span', {}, `Changed since you approved the plan: ${facts.files.join(', ')}`),
                    button('Show changes since approved', 'ghost', command('openSinceApproved'), 'history', 'since-approved'),
                  )
                : null,
              facts.dropped.length
                ? [
                    h('div', { class: 'section-label' }, 'Dropped from the plan'),
                    h(
                      'ul',
                      { class: 'entries' },
                      facts.dropped.map((d) => h('li', { class: 'entry' }, h('span', { class: 'step-number' }, d.number), h('span', { class: 'entry-note' }, d.title))),
                    ),
                  ]
                : null,
            ),
          )
        : null;
    return place(card, [
      head,
      planRow,
      planFacts,
      w.tour.next && w.tour.notesOff
        ? part('walkthrough-notes-off', 0, () => h('div', { class: 'walkthrough-section muted' }, "Comments are turned off (comments.visible), so the agent's notes don't show in diffs."))
        : null,
      w.map?.length
        ? place(
            part('map-section', 0, () => h('details', { class: 'walkthrough-section map-section' })),
            part('change-map', [w.map, w.tests, mapMode, open, w.steps.map((s) => [s.id, s.number, s.state])], () => changeMap(w, open)),
          )
        : null,
      w.unreadable ? part('walkthrough-unreadable', w.unreadable, () => unreadableRow(`${plural(w.unreadable, 'step')} in the walkthrough can't be read.`)) : null,
      attention.length
        ? part('look-closely', [attention, state.files.length], () =>
            h(
              'div',
              { class: 'walkthrough-section' },
              h('div', { class: 'section-label' }, 'Look closely'),
              attention.map((s) =>
                h(
                  'div',
                  { class: 'attention-row' },
                  h('button', { class: 'plain step-number', type: 'button', title: `Step ${s.number}: ${s.title}`, onclick: () => showStep(s.id) }, s.number),
                  linkify(h('div', { class: 'markdown', html: s.attention })),
                ),
              ),
            ),
          )
        : null,
      list,
      w.decisions || w.unreadableDecisions ? part('decisions', [w.decisions, w.unreadableDecisions], () => decisionsView(w)) : null,
      w.uncovered.length || w.fix
        ? part('uncovered', [w.uncovered, w.fix, state.files.length], () =>
            h(
              'div',
              { class: 'walkthrough-section uncovered' },
              w.uncovered.length ? h('div', { class: 'section-label' }, 'Not in the walkthrough') : null,
              h(
                'ul',
                { class: 'entries' },
                w.uncovered.map((f) =>
                  h(
                    'li',
                    { class: `entry fact${f.current ? ' current' : ''}` },
                    icon('prereview', 'mark'),
                    h(
                      'button',
                      { class: 'plain entry-link', type: 'button', title: 'Open in diff', onclick: () => post({ type: 'openStop', key: f.key, path: f.path, line: f.line }) },
                      filePath(f.path),
                      f.lines ? h('span', { class: 'entry-lines' }, f.lines) : null,
                    ),
                    h('span', { class: 'added' }, f.added ? `+${f.added}` : ''),
                    h('span', { class: 'deleted' }, f.deleted ? `−${f.deleted}` : ''),
                  ),
                ),
              ),
              // It drafts a comment, so it needs the comment box
              w.fix && state.files.length
                ? h(
                    'div',
                    { class: 'fix' },
                    button('Ask the agent to fix the walkthrough', 'secondary', () => addToComposer(w.fix, 'end'), null, 'fix-walkthrough'),
                  )
                : null,
            ),
          )
        : null,
      w.callers?.list.length ? part('callers', [w.callers, w.steps.map((s) => [s.id, s.number])], () => callersView(w)) : null,
      w.untested?.length ? part('untested', [w.untested, w.tests, w.steps.map((s) => [s.id, s.number])], () => untestedView(w)) : null,
      checks && part('verification', state.checks.summary, () =>
        h(
          'button',
          { class: 'plain walkthrough-section verification', type: 'button', title: 'Show the checks', onclick: showChecks },
          icon('prereview', 'mark'),
          h('span', { class: 'section-label' }, 'Verification'),
          h('span', { class: 'verification-summary' }, state.checks.summary),
          h('span', { class: 'verification-link' }, 'Checks', icon('chevron')),
        ),
      ),
    ]);
  }

  // The step list is one Tab stop: up and down move between steps, right and left through a step's entries
  function moveInSteps(event) {
    const active = document.activeElement;
    if (!active?.matches(STEP_STOPS)) return;
    const rows = [...event.currentTarget.children];
    const row = rows.find((r) => r.contains(active));
    // Not the boxes a flow hides as the code was before or after the change
    const controls = [...row.querySelectorAll(STEP_STOPS)].filter((el) => el.checkVisibility({ visibilityProperty: true }));
    const step = { ArrowDown: 1, ArrowUp: -1, ArrowRight: 1, ArrowLeft: -1 }[event.key];
    // Space on a step marks it reviewed, or takes the mark back
    if (event.key === ' ' && active.matches('.step-head')) {
      event.preventDefault();
      const s = state.walkthrough.steps.find((x) => x.id === row.dataset.step);
      if (s && state.plan?.phase !== 'draft') toggleReviewed(s);
      return;
    }
    let next;
    if (event.key === 'ArrowRight' && !row.classList.contains('open')) {
      // Right on a collapsed step opens it
      openStep = row.dataset.step;
      render();
      const opened = app.querySelector(`.step[data-step="${CSS.escape(openStep)}"]`);
      next = opened?.querySelector('.entry-link:not(:disabled)') ?? opened?.querySelector('.step-head');
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') next = rows[rows.indexOf(row) + step]?.querySelector('.step-head');
    else if (step) next = controls[controls.indexOf(active) + step];
    else if (event.key === 'Home' || event.key === 'End') next = rows[event.key === 'Home' ? 0 : rows.length - 1]?.querySelector('.step-head');
    if (!next) return;
    event.preventDefault();
    next.focus();
  }

  function updateStepStops() {
    const buttons = [...app.querySelectorAll('.steps button.step-head, .steps button.entry-link, .steps button.flow-box, .steps button.sequence-message')];
    // Not a box a flow hides as the code was before or after the change
    const current = buttons.find((b) => b.dataset.key === stepsFocus && !b.disabled && b.checkVisibility({ visibilityProperty: true })) ?? buttons[0];
    for (const b of buttons) b.tabIndex = b === current ? 0 : -1;
  }

  function stepRow(s, expanded) {
    const fact = (...children) => h('div', { class: 'entry fact' }, icon('prereview', 'mark'), ...children);
    return h(
      'li',
      { class: `step${expanded ? ' open' : ''} ${s.state}`, 'data-step': s.id },
      h(
        'button',
        {
          class: 'plain step-head',
          type: 'button',
          'aria-expanded': expanded ? 'true' : 'false',
          'data-key': `step:${s.id}`,
          onclick: () => {
            openStep = expanded ? null : s.id;
            render();
          },
        },
        h('span', { class: 'step-state', title: STEP_STATES[s.state][1] }, icon(STEP_STATES[s.state][0])),
        h('span', { class: 'step-number' }, s.number),
        h('span', { class: 'step-title' }, s.title),
        s.attention ? h('span', { class: 'pill attention' }, 'Look closely') : null,
        s.answers ? h('span', { class: 'pill', title: 'Added to answer a question' }, 'Answer') : null,
        s.mechanical ? h('span', { class: 'pill', title: 'The agent says this step only renames, moves, reformats or regenerates code' }, 'Mechanical') : null,
        s.checked && s.checked.looks === s.checked.total
          ? h('span', { class: 'pill fact', title: "Each change looks like only the declared renames or whitespace to Prereview, a hint that doesn't replace reading it" }, icon('prereview', 'mark'), 'Looks mechanical')
          : null,
        s.large ? h('span', { class: 'pill fact', title: 'Over 400 changed lines to read' }, icon('prereview', 'mark'), 'Large step') : null,
        s.change === 'stale'
          ? h('span', { class: 'pill fact', title: "Code this step points at changed since the agent described it, and the agent didn't update the step" }, icon('prereview', 'mark'), 'Changed since described')
          : null,
        s.change === 'rewritten' ? h('span', { class: 'pill fact', title: 'The agent rewrote this step since you handed off' }, icon('prereview', 'mark'), 'Note updated') : null,
        s.plan?.notBuilt ? h('span', { class: 'pill fact', title: 'No code under this step changed since you approved the plan' }, icon('prereview', 'mark'), 'Not built') : null,
        s.plan?.changed ? h('span', { class: 'pill fact', title: 'What this step says changed since you approved the plan' }, icon('prereview', 'mark'), 'Changed since approved') : null,
        s.plan?.added ? h('span', { class: 'pill fact', title: "The plan you approved didn't have this step" }, icon('prereview', 'mark'), 'Not in the approved plan') : null,
        s.state === 'changed'
          ? h('span', { class: 'pill fact', title: 'The step or the code it points at changed since you marked it reviewed' }, icon('prereview', 'mark'), 'Changed since reviewed')
          : null,
        s.files ? h('span', { class: 'step-files' }, plural(s.files, 'file')) : null,
        s.added || s.deleted
          ? h('span', { class: 'step-size' }, s.added ? h('span', { class: 'added' }, `+${s.added}`) : null, s.deleted ? h('span', { class: 'deleted' }, `−${s.deleted}`) : null)
          : null,
        s.open ? h('span', { class: 'step-open', title: plural(s.open, 'open thread') }, icon('comment'), s.open) : null,
      ),
      expanded && s.checked ? mechanicalChecks(s.checked) : null,
      expanded && s.same ? sameEdit(s.same) : null,
      expanded && s.moved ? movedChanges(s.moved) : null,
      expanded
        ? h(
            'div',
            { class: 'step-body' },
            s.answers
              ? h(
                  'div',
                  { class: 'step-answers' },
                  icon('comment'),
                  h('span', {}, h('strong', {}, 'Added to answer a question'), ` · ${s.answers.text}`),
                  button('Go to thread', 'ghost', () => jumpTo(s.answers.id)),
                )
              : null,
            s.body ? linkify(h('div', { class: 'markdown', html: s.body })) : null,
            s.flow ? flowView(s) : null,
            s.sequence ? sequenceView(s) : null,
            s.table ? tableView(s) : null,
            s.plan?.changed
              ? h(
                  'div',
                  { class: 'suggestion' },
                  h('div', { class: 'suggestion-head' }, icon('prereview', 'mark'), h('span', { class: 'muted' }, 'Changed since you approved the plan: what it said then, and what it says now')),
                  miniDiff(s.plan.changed.removed, s.plan.changed.added, s.plan.changed.more),
                )
              : null,
            s.nothing ? fact(h('span', {}, 'Nothing changes here any more.')) : null,
            s.changedFiles
              ? fact(
                  h('span', {}, `Changed since the agent described it: ${s.changedFiles.join(', ')}`),
                  button('Show what changed since', 'ghost', () => post({ type: 'stepSinceHandoff', id: s.id })),
                )
              : null,
            s.code.length
              ? h(
                  'ul',
                  { class: 'entries' },
                  s.code.map((c, k) =>
                    h(
                      'li',
                      { class: `entry${c.current ? ' current' : ''}` },
                      h(
                        'button',
                        {
                          class: 'plain entry-link',
                          type: 'button',
                          title: c.flag === 'not found' || c.flag === 'new file' ? undefined : 'Open beside',
                          disabled: c.flag === 'not found' || c.flag === 'new file',
                          'data-key': `entry:${s.id}:${k}`,
                          onclick: () => post({ type: 'openStop', key: c.key, path: c.file, line: c.line }),
                        },
                        filePath(c.file),
                        c.lines ? h('span', { class: 'entry-lines' }, c.lines) : null,
                      ),
                      c.claims ? h('span', { class: 'entry-claims', title: 'How many of the changes in this file the entry covers' }, c.claims) : null,
                      c.note ? h('span', { class: 'entry-note' }, c.note) : null,
                      c.flag ? h('span', { class: 'pill fact', title: FLAGS[c.flag] }, icon('prereview', 'mark'), c.flag) : null,
                      c.values ? h('dl', { class: 'entry-values' }, Object.entries(c.values).flatMap(([name, value]) => [h('dt', {}, name), h('dd', {}, value)])) : null,
                    ),
                  ),
                )
              : null,
            s.recorded && s.code.some((c) => c.values) ? h('div', { class: 'entry-recorded muted' }, 'Values recorded in a run of', codeLink(s.recorded, `recorded:${s.id}`)) : null,
            s.unreadable ? unreadableRow(`${s.unreadable} ${s.unreadable === 1 ? 'entry' : 'entries'} of this step can't be read.`) : null,
            s.threads.length
              ? h(
                  'ul',
                  { class: 'step-threads' },
                  s.threads.map((t) =>
                    h(
                      'li',
                      {},
                      h(
                        'button',
                        { class: 'plain step-thread', type: 'button', title: 'Go to thread', onclick: () => jumpTo(t.id) },
                        icon(t.status),
                        h('span', { class: 'author' }, `${t.author}:`),
                        h('span', { class: 'step-thread-text' }, t.text),
                      ),
                      t.answeredIn && t.answeredIn.id !== s.id
                        ? h('button', { class: 'plain step-answered', type: 'button', onclick: () => showStep(t.answeredIn.id) }, `Answered in step ${t.answeredIn.number}`)
                        : null,
                    ),
                  ),
                )
              : null,
            stepComment(s),
            h(
              'div',
              { class: 'step-actions' },
              s.canOpen ? button('Open step', 'secondary', () => post({ type: 'openStep', id: s.id }), 'diff') : null,
              // A draft plan has no code to review yet
              state.plan?.phase === 'draft' ? null : button(s.state === 'reviewed' ? 'Mark not reviewed' : 'Mark reviewed', 'secondary', () => toggleReviewed(s), 'check'),
              s.since ? button('Show changes since reviewed', 'ghost', () => post({ type: 'stepSinceReviewed', id: s.id }), 'history') : null,
            ),
          )
        : null,
    );
  }

  // Every change as a cell, by file in the reading order: those of the open step, those only in steps reviewed, those in
  // other steps and those in none. A cell opens its change in the diff, as the tour's stop for it.
  function changeMap(w, open) {
    const steps = new Map(w.steps.map((s) => [s.id, s]));
    const opened = steps.get(open);
    const tests = w.tests && mapMode === 'tests';
    const kindOf = (c) =>
      tests
        ? `tested-${c.tests.tested}`
        : !c.steps.length
          ? 'none'
          : opened && c.steps.includes(opened.id)
            ? 'here'
            : c.steps.every((id) => steps.get(id)?.state === 'reviewed')
              ? 'reviewed'
              : 'other';
    const all = w.map.flatMap((f) => f.changes);
    const count = (kind) => all.filter((c) => kindOf(c) === kind).length;
    const summary = tests
      ? testsSummary(w.tests)
      : [plural(all.length, 'change'), opened ? `${count('here')} in step ${opened.number}` : null, count('none') ? `${count('none')} in no step` : null]
          .filter(Boolean)
          .join(' · ');
    const cells = h('div', { class: 'change-map', role: 'group', 'aria-label': `Every change: ${summary}`, onkeydown: moveInMap });
    for (const f of w.map) {
      cells.append(
        h(
          'div',
          { class: 'change-map-file' },
          h(
            'div',
            { class: 'change-map-cells' },
            f.changes.map((c, i) => {
              const where = c.steps.length ? c.steps.map((id) => `step ${steps.get(id)?.number}`).join(', ') : 'in no step';
              const label = `${f.path}${c.lines ? `:${c.lines}` : ''} · ${where}${tests ? ` · ${testedText(c.tests)}` : ''}`;
              return h('button', {
                class: `change-cell ${kindOf(c)}${c.current ? ' current' : ''}`,
                type: 'button',
                tabindex: -1,
                title: label,
                'aria-label': label,
                'data-key': `change:${f.path}:${i}`,
                onclick: () => post({ type: 'openStop', key: c.key, path: f.path, line: c.line, at: c.line }),
              });
            }),
          ),
          h('span', { class: 'change-map-name', title: f.path }, f.path.slice(f.path.lastIndexOf('/') + 1)),
        ),
      );
    }
    const first = cells.querySelector('.change-cell.current') ?? cells.querySelector('.change-cell.here') ?? cells.querySelector('.change-cell');
    if (first) first.tabIndex = 0;
    const legend = (
      tests
        ? [
            ['tested-all', 'Tests ran every line'],
            ['tested-some', 'Some lines'],
            ['tested-none', 'No line'],
            ['tested-unmeasured', 'Not measured'],
          ]
        : [
            ['here', opened && `Step ${opened.number}`],
            ['reviewed', 'Steps reviewed'],
            ['other', 'Other steps'],
            ['none', 'No step'],
          ]
    )
      .filter(([kind, text]) => text && count(kind))
      .map(([kind, text]) => h('span', { class: 'change-map-key' }, h('span', { class: `change-cell ${kind}`, 'aria-hidden': 'true' }), text));
    const mode = (id, text) =>
      h(
        'button',
        {
          class: 'case-button',
          type: 'button',
          'aria-pressed': mapMode === id ? 'true' : 'false',
          'data-key': `map-mode:${id}`,
          onclick: () => {
            mapMode = id;
            render();
          },
        },
        text,
      );
    return [
      h(
        'summary',
        { class: 'change-map-head', 'data-key': 'change-map' },
        icon('chevron', 'toggle'),
        h('strong', {}, 'Every change'),
        h('span', { class: 'muted' }, summary),
      ),
      w.tests ? h('div', { class: 'map-modes', role: 'group', 'aria-label': 'Show on the map' }, mode('steps', 'Steps'), mode('tests', 'Tests')) : null,
      cells,
      h('div', { class: 'change-map-legend muted' }, icon('prereview', 'mark'), legend),
    ];
  }

  // What the tests ran of the changed lines they measure, by the checks that measured it
  function testsSummary(t) {
    const by = t.names.length === 1 ? t.names[0] : 'Tests';
    const text = t.measured ? `${by} ran ${t.ran} of ${t.measured} changed lines of code` : `${by} measured none of the changed lines`;
    return t.older ? `${text} · on older code` : text;
  }

  function testedText(t) {
    if (t.tested === 'unmeasured') return 'not measured';
    const lines = t.measured === 1 ? 'its line' : `its ${t.measured} lines`;
    if (t.tested === 'all') return `tests ran ${lines}`;
    if (t.tested === 'none') return `no test ran ${lines}`;
    return `tests ran ${t.ran} of ${lines}, not ${t.untested}`;
  }

  // Code the change doesn't touch that calls a function it changes, as the language's call hierarchy finds it
  function callersView(w) {
    const steps = new Map(w.steps.map((s) => [s.id, s]));
    const { list, more } = w.callers;
    return h(
      'div',
      { class: 'walkthrough-section found' },
      h('div', { class: 'section-label' }, 'Unchanged code that calls what changed', h('span', { class: 'muted' }, `${list.length + more}`)),
      h(
        'ul',
        { class: 'entries' },
        list.map((c) =>
          h(
            'li',
            { class: 'entry fact' },
            icon('prereview', 'mark'),
            h(
              'button',
              { class: 'plain entry-link', type: 'button', title: 'Open', onclick: () => post({ type: 'openStop', key: '', path: c.file, line: c.line }) },
              filePath(c.file),
              h('span', { class: 'entry-lines' }, `${c.line}`),
            ),
            h(
              'span',
              { class: 'entry-note' },
              h('code', {}, c.from),
              ' calls ',
              h('code', {}, c.to),
              c.steps.length ? ` · ${c.steps.map((id) => `step ${steps.get(id)?.number}`).join(', ')}` : '',
            ),
          ),
        ),
      ),
      more ? h('div', { class: 'muted found-more' }, `And ${plural(more, 'more caller')}`) : null,
    );
  }

  // The changed lines no test ran, by the coverage of the checks that measure it
  function untestedView(w) {
    const steps = new Map(w.steps.map((s) => [s.id, s]));
    return h(
      'div',
      { class: 'walkthrough-section found' },
      h(
        'div',
        { class: 'section-label' },
        'Changed lines no test runs',
        h('span', { class: 'muted' }, [plural(w.tests.measured - w.tests.ran, 'line'), w.tests.older ? 'on older code' : null].filter(Boolean).join(' · ')),
      ),
      h(
        'ul',
        { class: 'entries' },
        w.untested.map((u) =>
          h(
            'li',
            { class: 'entry fact' },
            icon('prereview', 'mark'),
            h(
              'button',
              { class: 'plain entry-link', type: 'button', title: 'Open in diff', onclick: () => post({ type: 'openStop', key: u.key, path: u.path, line: u.line, at: u.line }) },
              filePath(u.path),
              h('span', { class: 'entry-lines' }, u.lines),
            ),
            h('span', { class: 'entry-note' }, u.steps.length ? u.steps.map((id) => `step ${steps.get(id)?.number}`).join(', ') : 'in no step'),
          ),
        ),
      ),
    );
  }

  // The map is one Tab stop: the arrow keys, Home and End move between its cells
  function moveInMap(event) {
    const cells = [...event.currentTarget.querySelectorAll('.change-cell')];
    const at = cells.indexOf(document.activeElement);
    const to = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: cells.length - 1 }[event.key];
    if (at < 0 || to === undefined || !cells[to]) return;
    event.preventDefault();
    cells[at].tabIndex = -1;
    cells[to].tabIndex = 0;
    cells[to].focus();
  }

  // A step's flow: its boxes in the rows Prereview laid them out in, each with code opening it beside, and arrows drawn
  // between them once they are on screen, which a list spells out for screen readers. The case followed lights the
  // boxes it goes through, numbered in its order, and the arrows between them.
  function flowView(s) {
    const f = s.flow;
    if (f === 'unreadable') return unreadableRow("This step's flow can't be read.");
    const nodes = f.layers.flat();
    const labels = new Map(nodes.map((n) => [n.id, n.label]));
    // Where the change adds or removes boxes or arrows, the flow shows the code before it, after it or both. Before it,
    // what only the code after it has keeps its place, hidden, and the other way round, and so do the arrows of a box.
    const changes = new Map(nodes.map((n) => [n.id, n.change]));
    const mode = nodes.some((n) => n.change) || f.edges.some((e) => e.change) ? (flowModes.get(s.id) ?? 'diff') : undefined;
    const hidden = { before: 'added', after: 'removed' }[mode];
    const edges = f.edges
      .filter((e) => !hidden || ![e.change, changes.get(e.from), changes.get(e.to)].includes(hidden))
      .map((e) => ({ ...e, change: mode === 'diff' ? (e.change ?? changes.get(e.from) ?? changes.get(e.to)) : undefined }));
    const path = f.cases?.[followed.get(`${s.id}:flow`)];
    const order = new Map();
    path?.nodes.forEach((id, i) => order.set(id, [...(order.get(id) ?? []), i + 1]));
    const lit = new Set(path?.nodes.slice(1).flatMap((id, i) => [`${path.nodes[i]}\n${id}`, `${id}\n${path.nodes[i]}`]));
    const boxes = new Map();
    const rows = f.layers.map((layer) =>
      h(
        'div',
        { class: 'flow-row' },
        layer.map((n) => {
          const box = n.code ? codeBox(n, `flow:${s.id}:${n.id}`) : h('div', { class: 'flow-box outside' }, h('span', { class: 'flow-label' }, n.label));
          if (n.change) box.classList.add(n.change === 'added' ? 'only-after' : 'only-before');
          if (order.has(n.id)) {
            box.classList.add('on');
            box.prepend(h('span', { class: 'case-order', 'aria-hidden': 'true' }, order.get(n.id).join(', ')));
          }
          boxes.set(n.id, box);
          return box;
        }),
      ),
    );
    const arrows = svg('svg', { class: 'flow-arrows', 'aria-hidden': 'true' });
    const canvas = h('div', { class: `flow-canvas${path ? ' following' : ''}${mode ? ` ${mode}` : ''}` }, rows, arrows);
    const observer = new ResizeObserver(() => {
      if (!canvas.isConnected) return observer.disconnect();
      drawArrows(canvas, arrows, boxes, edges, lit);
    });
    observer.observe(canvas);
    const caption = [
      nodes.some((n) => n.code?.state) && 'Prereview marks each box with what the change does to its code.',
      mode === 'diff' && 'Dashed boxes and arrows are gone after the change, and green arrows are new.',
    ]
      .filter(Boolean)
      .join(' ');
    return h(
      'figure',
      { class: 'flow', 'aria-label': `Flow of step ${s.number}` },
      mode ? flowModeButtons(s, mode) : null,
      f.cases ? caseButtons(s, 'flow', f.cases) : null,
      canvas,
      edges.length || path
        ? h(
            'ul',
            { class: 'visually-hidden' },
            edges.map((e) => h('li', {}, `${labels.get(e.from)} to ${labels.get(e.to)}${e.label ? `: ${e.label}` : ''}${e.change ? `, ${e.change} by the change` : ''}`)),
            path ? h('li', {}, `${path.label}: ${path.nodes.map((id) => labels.get(id)).join(', then ')}`) : null,
          )
        : null,
      caption ? h('figcaption', { class: 'entry fact' }, icon('prereview', 'mark'), h('span', {}, caption)) : null,
      f.unreadable ? unreadableRow(`${plural(f.unreadable, 'part')} of this flow can't be read.`) : null,
    );
  }

  // A box of a flow or a participant of a sequence that stands for code, opening it beside
  function codeBox(n, key) {
    const c = n.code;
    return h(
      'button',
      {
        class: `plain flow-box${c.state ? ` ${stateClass(c.state)}` : ''}${c.current ? ' current' : ''}`,
        type: 'button',
        title: codeTitle(c),
        disabled: c.state === 'not found' || c.state === 'new file',
        'data-key': key,
        onclick: () => post({ type: 'openStop', key: c.key, path: c.file, line: c.line, at: c.line }),
      },
      h('span', { class: 'flow-label' }, n.label),
      h('span', { class: 'flow-code' }, c.file.slice(c.file.lastIndexOf('/') + 1), c.lines ? `:${c.lines}` : ''),
      c.state ? h('span', { class: `code-state ${stateClass(c.state)}` }, c.state) : null,
    );
  }

  let flowArrows = 0;

  // Draws a flow's arrows where its boxes are: down to a box in a lower row, sideways to one in the same row, and around
  // the right side to one it goes back up to, to the box itself or past boxes in the way. Those the case followed goes
  // along are lit, and in the diff, the others the change adds or removes are marked so.
  function drawArrows(canvas, arrows, boxes, edges, lit) {
    const origin = canvas.getBoundingClientRect();
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      const [left, top] = [r.left - origin.left, r.top - origin.top];
      return { left, top, right: left + r.width, bottom: top + r.height, x: left + r.width / 2, y: top + r.height / 2 };
    };
    arrows.setAttribute('viewBox', `0 0 ${origin.width} ${origin.height}`);
    arrows.dataset.marker ??= `flow-arrow-${++flowArrows}`;
    const marker = (id, head) => {
      const m = svg('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerUnits: 'userSpaceOnUse', markerWidth: 9, markerHeight: 9, orient: 'auto-start-reverse' });
      m.append(svg('path', { class: head, d: 'M0 1 10 5 0 9z' }));
      return m;
    };
    const defs = svg('defs', {});
    defs.append(
      marker(arrows.dataset.marker, 'flow-head'),
      marker(`${arrows.dataset.marker}-on`, 'flow-head on'),
      marker(`${arrows.dataset.marker}-added`, 'flow-head added'),
      marker(`${arrows.dataset.marker}-removed`, 'flow-head removed'),
    );
    const drawn = [defs];
    for (const e of edges) {
      const [a, b] = [rect(boxes.get(e.from)), rect(boxes.get(e.to))];
      const on = lit.has(`${e.from}\n${e.to}`);
      let p;
      // A path past boxes in the way, and where its label goes, beside it
      let d, beside;
      if (e.from === e.to) p = [[a.right, a.y - 6], [a.right + 28, a.y - 20], [a.right + 28, a.y + 20], [a.right, a.y + 6]];
      else if (b.top >= a.bottom - 1) {
        const middle = (a.bottom + b.top) / 2;
        // The boxes in the rows between the two, which an arrow with one in its way goes down the right side of
        const between = [...boxes.values()]
          .filter((el) => el.checkVisibility({ visibilityProperty: true }))
          .map(rect)
          .filter((r) => r.top < b.top && r.bottom > a.bottom);
        if (between.some((r) => r.left < Math.max(a.x, b.x) && r.right > Math.min(a.x, b.x))) {
          const side = Math.max(a.right, b.right, ...between.map((r) => r.right)) + 24;
          const bend = Math.min(24, (b.y - a.y) / 2);
          d = `M${a.right},${a.y} Q${side},${a.y} ${side},${a.y + bend} V${b.y - bend} Q${side},${b.y} ${b.right},${b.y}`;
          beside = [side + 6, (a.y + b.y) / 2];
        } else p = [[a.x, a.bottom], [a.x, middle], [b.x, middle], [b.x, b.top]];
      } else if (b.bottom <= a.top + 1) {
        const side = Math.max(a.right, b.right) + 24;
        p = [[a.right, a.y], [side, a.y], [side, b.y], [b.right, b.y]];
      } else if (b.left >= a.right) p = [[a.right, a.y], [(a.right + b.left) / 2, a.y], [(a.right + b.left) / 2, b.y], [b.left, b.y]];
      else p = [[a.left, a.y], [(a.left + b.right) / 2, a.y], [(a.left + b.right) / 2, b.y], [b.right, b.y]];
      const look = on ? 'on' : e.change;
      drawn.push(svg('path', { class: `flow-edge${e.change ? ` ${e.change}` : ''}${on ? ' on' : ''}`, d: d ?? `M${p[0]} C${p[1]} ${p[2]} ${p[3]}`, 'marker-end': `url(#${arrows.dataset.marker}${look ? `-${look}` : ''})` }));
      if (!e.label) continue;
      // The middle of the curve
      const at = beside ?? [0, 1].map((i) => (p[0][i] + 3 * p[1][i] + 3 * p[2][i] + p[3][i]) / 8);
      const text = svg('text', { class: `flow-edge-label${beside ? ' beside' : ''}${on ? ' on' : ''}`, x: at[0], y: at[1] });
      // In full in the list for screen readers
      text.textContent = e.label.length > 48 ? `${e.label.slice(0, 47)}…` : e.label;
      drawn.push(text);
    }
    arrows.replaceChildren(...drawn);
  }

  // A step's sequence: its participants as columns over their lifelines, and its messages in order as arrows from one
  // lifeline to another, each with code opening it beside, which a list spells out for screen readers. The case followed
  // lights the messages it goes through.
  function sequenceView(s) {
    const q = s.sequence;
    if (q === 'unreadable') return unreadableRow("This step's sequence can't be read.");
    const column = new Map(q.participants.map((p, i) => [p.id, i + 1]));
    const names = new Map(q.participants.map((p) => [p.id, p.label]));
    const path = q.cases?.[followed.get(`${s.id}:sequence`)];
    const grid = h('div', { class: `sequence-grid${path ? ' following' : ''}` });
    grid.style.setProperty('--participants', String(q.participants.length));
    q.participants.forEach((p, i) => {
      const head = p.code ? codeBox(p, `sequence:${s.id}:${p.id}`) : h('div', { class: 'flow-box outside' }, h('span', { class: 'flow-label' }, p.label));
      head.classList.add('sequence-head');
      head.style.gridColumn = String(i + 1);
      const line = h('div', { class: 'sequence-lifeline', 'aria-hidden': 'true' });
      line.style.gridColumn = String(i + 1);
      line.style.gridRow = `2 / span ${Math.max(q.messages.length, 1)}`;
      grid.append(head, line);
    });
    q.messages.forEach((m, i) => {
      const [a, b] = [column.get(m.from), column.get(m.to)];
      const c = m.code;
      const el = h(
        c ? 'button' : 'div',
        {
          class: `sequence-message${c ? ' plain' : ''}${b < a ? ' leftward' : ''}${a === b ? ' self' : ''}${m.event ? ' event' : ''}${c?.state ? ` ${stateClass(c.state)}` : ''}${c?.current ? ' current' : ''}${path?.messages.includes(i + 1) ? ' on' : ''}`,
          ...(c
            ? {
                type: 'button',
                title: codeTitle(c),
                disabled: c.state === 'not found' || c.state === 'new file',
                'data-key': `message:${s.id}:${i}`,
                onclick: () => post({ type: 'openStop', key: c.key, path: c.file, line: c.line, at: c.line }),
              }
            : {}),
        },
        h('span', { class: 'sequence-label' }, h('span', { class: 'sequence-number' }, `${i + 1}.`), m.label ?? '', c?.state ? h('span', { class: `code-state ${stateClass(c.state)}` }, c.state) : null),
        h('span', { class: 'sequence-arrow', 'aria-hidden': 'true' }),
      );
      // A message to itself also has the next column for its label
      const [left, right] = a === b ? [a, Math.min(a + 1, q.participants.length)] : [Math.min(a, b), Math.max(a, b)];
      el.style.gridColumn = `${left} / ${right + 1}`;
      el.style.gridRow = String(i + 2);
      el.style.setProperty('--span', String(right - left + 1));
      grid.append(el);
    });
    const coded = [...q.participants, ...q.messages].some((p) => p.code?.state);
    return h(
      'figure',
      { class: 'sequence', 'aria-label': `Sequence of step ${s.number}` },
      q.cases ? caseButtons(s, 'sequence', q.cases) : null,
      h('div', { class: 'sequence-scroll' }, grid),
      q.messages.length
        ? h(
            'ol',
            { class: 'visually-hidden' },
            q.messages.map((m, i) => h('li', {}, `${names.get(m.from)} to ${names.get(m.to)}${m.label ? `: ${m.label}` : ''}${m.event ? ', an event' : ''}${path?.messages.includes(i + 1) ? `, in ${path.label}` : ''}`)),
          )
        : null,
      coded || q.messages.some((m) => m.event)
        ? h(
            'figcaption',
            { class: 'entry fact' },
            icon('prereview', 'mark'),
            h('span', {}, [coded ? 'Prereview marks each part with what the change does to its code.' : '', q.messages.some((m) => m.event) ? 'Dashed arrows are events the receiver listens for.' : ''].filter(Boolean).join(' ')),
          )
        : null,
      q.unreadable ? unreadableRow(`${plural(q.unreadable, 'part')} of this sequence can't be read.`) : null,
    );
  }

  // Whether a step's flow shows the code before the change, after it or both
  function flowModeButtons(s, mode) {
    const choice = (id, text) =>
      h(
        'button',
        {
          class: 'case-button',
          type: 'button',
          'aria-pressed': mode === id ? 'true' : 'false',
          'data-key': `flow-mode:${s.id}:${id}`,
          onclick: () => {
            flowModes.set(s.id, id);
            render();
          },
        },
        text,
      );
    return h('div', { class: 'picture-cases', role: 'group', 'aria-label': 'Show the code as it was, as it is, or both' }, choice('before', 'Before'), choice('after', 'After'), choice('diff', 'Diff'));
  }

  // The cases that go through a step's flow or sequence, to follow one
  function caseButtons(s, picture, cases) {
    const key = `${s.id}:${picture}`;
    const at = followed.get(key);
    const choice = (i, text) =>
      h(
        'button',
        {
          class: 'case-button',
          type: 'button',
          'aria-pressed': at === i ? 'true' : 'false',
          'data-key': `case:${key}:${i ?? 'all'}`,
          onclick: () => {
            if (i === undefined) followed.delete(key);
            else followed.set(key, i);
            render();
          },
        },
        text,
      );
    return h('div', { class: 'picture-cases', role: 'group', 'aria-label': 'Follow a case' }, h('span', { class: 'muted' }, 'Follow'), choice(undefined, 'All'), cases.map((c, i) => choice(i, c.label)));
  }

  // A step's table, its cells that are only a reference to code opening it beside. A row the agent judged shows its
  // verdict, and the test that pins it or that none does, and a row with a note opens to show it under the row.
  function tableView(s) {
    const t = s.table;
    if (t === 'unreadable') return unreadableRow("This step's table can't be read.");
    const width = Math.max(t.columns.length, ...t.rows.map((r) => r.cells.length));
    const full = (cells) => [...cells, ...Array(width - cells.length).fill(null)];
    const judged = t.rows.filter((r) => r.verdict);
    const tests = judged.length > 0 || t.rows.some((r) => r.test);
    const notes = t.rows.some((r) => r.note);
    const open = notesOpen.get(s.id) ?? new Set();
    const untested = judged.filter((r) => !r.test).length;
    const tally = [
      ...Object.keys(VERDICTS).flatMap((v) => {
        const n = judged.filter((r) => r.verdict === v).length;
        return n ? [h('span', { class: `verdict-count ${v}` }, `${n} ${v}`)] : [];
      }),
      untested ? h('span', {}, `${untested} without a test`) : null,
    ].filter(Boolean);
    const content = (c, key) => (!c ? null : c.code ? codeLink(c.code, key) : linkify(h('div', { class: 'markdown', html: c.html })));
    const rows = t.rows.flatMap((r, i) => {
      const cells = full(r.cells).map((c, k) => content(c, `cell:${s.id}:${i}:${k}`));
      const shown = open.has(i);
      const toggle = () => {
        const next = new Set(open);
        if (shown) next.delete(i);
        else next.add(i);
        notesOpen.set(s.id, next);
        render();
      };
      const row = h(
        'tr',
        { class: shown ? 'open' : '' },
        notes
          ? h(
              'td',
              { class: 'row-toggle' },
              r.note
                ? h(
                    'button',
                    {
                      class: 'icon-button',
                      type: 'button',
                      'aria-expanded': shown ? 'true' : 'false',
                      'aria-label': `Note on ${cells[0]?.textContent.trim() || `row ${i + 1}`}`,
                      title: shown ? 'Hide the note' : 'Show the note',
                      'data-key': `note:${s.id}:${i}`,
                      onclick: toggle,
                    },
                    icon('chevron', 'toggle'),
                  )
                : null,
            )
          : null,
        cells.map((c, k) => h('td', {}, k === 0 && r.verdict ? h('span', { class: `verdict ${r.verdict}` }, VERDICTS[r.verdict]) : null, c)),
        tests ? h('td', {}, r.test ? codeLink(r.test, `test:${s.id}:${i}`) : r.verdict ? h('span', { class: 'muted' }, 'No test') : null) : null,
      );
      if (!shown) return [row];
      return [row, h('tr', { class: 'row-note' }, h('td', {}), h('td', { colspan: width + (tests ? 1 : 0) }, linkify(h('div', { class: 'markdown', html: r.note }))))];
    });
    return h(
      'div',
      { class: 'step-table' },
      tally.length ? h('div', { class: 'table-tally' }, tally.flatMap((fact, i) => (i ? [' · ', fact] : [fact]))) : null,
      h(
        'table',
        {},
        t.columns.length
          ? h('thead', {}, h('tr', {}, notes ? h('td', {}) : null, full(t.columns).map((c) => h('th', { scope: 'col' }, c ?? '')), tests ? h('th', { scope: 'col' }, 'Test') : null))
          : null,
        h('tbody', {}, rows),
      ),
      t.unreadable ? unreadableRow(`${plural(t.unreadable, 'part')} of this table can't be read.`) : null,
    );
  }

  function codeLink(c, key) {
    return h(
      'span',
      { class: 'code-link' },
      h(
        'button',
        {
          class: 'plain entry-link',
          type: 'button',
          title: codeTitle(c),
          disabled: c.state === 'not found' || c.state === 'new file',
          'data-key': key,
          onclick: () => post({ type: 'openStop', key: c.key, path: c.file, line: c.line, at: c.line }),
        },
        filePath(c.file),
        c.lines ? h('span', { class: 'entry-lines' }, c.lines) : null,
      ),
      c.state ? h('span', { class: `code-state ${stateClass(c.state)}` }, c.state) : null,
    );
  }

  function codeTitle(c) {
    const what = c.state ? `${CODE_STATES[c.state]}. ` : '';
    return c.state === 'not found' || c.state === 'new file' ? CODE_STATES[c.state] : `${what}Open ${c.file}${c.lines ? `:${c.lines}` : ''} beside`;
  }

  function stateClass(state) {
    return state.replace(' ', '-');
  }

  // What Prereview made of a mechanical step's changes, as hints, with the ones that need reading most as diffs
  function mechanicalChecks(c) {
    return h(
      'div',
      { class: 'step-hints' },
      hintFact(`${c.looks} of ${plural(c.total, 'change')} look mechanical.`),
      c.shown.map((d) => hunkDiff(d)),
      c.others ? hintFact(`Can't tell for ${plural(c.others, 'other change')}.`) : null,
    );
  }

  // A step's changes that make the same edit, as a hint: the edit once, and the changes that differ as diffs
  function sameEdit(c) {
    const differ = c.differing;
    return h(
      'div',
      { class: 'step-hints' },
      hintFact(differ ? `${c.count} changes are the same edit; ${differ} ${differ === 1 ? 'differs' : 'differ'}.` : `All ${c.count} changes are the same edit.`),
      hunkDiff(c.edit),
      c.differ.map((d) => hunkDiff(d)),
      differ > c.differ.length ? hintFact(`And ${differ - c.differ.length} more that differ, each a stop in the tour.`) : null,
    );
  }

  // A step's changes that look moved, as hints, each opening at its stop
  function movedChanges(list) {
    return h(
      'div',
      { class: 'step-hints' },
      list.map((d) => hintFact(hunkLink(d), h('span', { class: 'muted' }, d.text))),
    );
  }

  function hintFact(...children) {
    return h('div', { class: 'entry fact' }, icon('prereview', 'mark'), ...children.map((c) => (typeof c === 'string' ? h('span', {}, c) : c)));
  }

  function hunkLink(d) {
    return h(
      'button',
      // Keyed by the change, as several of an entry's changes can be listed, so focus comes back to the one clicked
      { class: 'plain entry-link', type: 'button', title: 'Open in diff', 'data-key': `hunk:${d.path}:${d.line}`, onclick: () => post({ type: 'openStop', key: d.key, path: d.path, line: d.line, at: d.line }) },
      filePath(d.path),
      d.lines ? h('span', { class: 'entry-lines' }, d.lines) : null,
    );
  }

  // A change with its label, as a mini-diff whose head opens it in its diff
  function hunkDiff(d) {
    return h('div', { class: 'suggestion' }, h('div', { class: 'suggestion-head' }, hunkLink(d), h('span', { class: 'muted' }, d.text)), miniDiff(d.removed, d.added, d.more));
  }

  // Approves the plan on screen, which Prereview refuses if the agent changed it since
  function approvePlan() {
    post({ type: 'approvePlan', hash: state.plan.hash });
  }

  function toggleReviewed(s) {
    post({ type: 'stepReviewed', id: s.id, reviewed: s.state !== 'reviewed' });
  }

  // The choices the agent leaves to you: an option you choose goes to the agent as a comment on the decision's code
  function decisionsView(w) {
    const decisions = w.decisions ?? [];
    const decided = decisions.filter((d) => d.chosen !== undefined).length;
    return h(
      'div',
      { class: 'walkthrough-section decisions' },
      h('div', { class: 'section-label' }, 'Decide', decisions.length ? h('span', { class: 'muted' }, `${decided} of ${decisions.length} decided`) : null),
      decisions.map((d) =>
        h(
          'div',
          { class: 'decision' },
          h('div', { class: 'decision-head' }, h('span', { class: 'decision-title' }, d.title), d.code ? codeLink(d.code, `decision:${d.id}`) : null),
          d.body ? linkify(h('div', { class: 'markdown', html: d.body })) : null,
          h(
            'div',
            { class: 'decision-options', role: 'group', 'aria-label': `Your decision: ${d.title}` },
            d.options.map((o, k) =>
              h(
                'button',
                {
                  class: 'case-button',
                  type: 'button',
                  'aria-pressed': d.chosen === k ? 'true' : 'false',
                  'data-key': `decide:${d.id}:${k}`,
                  onclick: () => {
                    if (d.chosen !== k) post({ type: 'decide', id: d.id, option: o });
                  },
                },
                o,
              ),
            ),
          ),
          d.chosen !== undefined
            ? h(
                'div',
                { class: 'decision-sent muted' },
                h('span', {}, `Added as a comment for the agent${d.code ? ` on ${d.code.file}${d.code.lines ? `:${d.code.lines}` : ''}` : ''}.`),
                d.thread ? button('Go to thread', 'ghost', () => jumpTo(d.thread)) : null,
              )
            : null,
        ),
      ),
      w.unreadableDecisions ? unreadableRow(`${plural(w.unreadableDecisions, 'decision')} in the walkthrough can't be read.`) : null,
    );
  }

  // A comment on a step, or a question the agent answers in the walkthrough
  function stepComment(s) {
    const area = textarea(`step-comment:${s.id}`, { class: 'reply', rows: 1, placeholder: 'Comment on this step, or ask about it…', 'aria-label': `Comment on step ${s.number}` });
    const send = (explain) => {
      const body = area.value.trim();
      if (!body) return;
      post({ type: 'comment', body, step: s.id, explain });
      area.value = '';
      area.dispatchEvent(new Event('input'));
    };
    onSubmit(area, () => send(false));
    const ask = button('Ask', 'secondary', () => send(true));
    ask.title = 'Ask the agent to answer with a step of the walkthrough';
    return h('div', { class: 'step-comment' }, area, button('Comment', 'secondary', () => send(false)), ask);
  }

  function unreadableRow(text) {
    return h('div', { class: 'walkthrough-section unreadable' }, h('span', { class: 'muted' }, text), button('Open review file', 'ghost', () => post({ type: 'openReviewFile' })));
  }

  // Opens a step in the walkthrough and scrolls to it, as from a thread about it
  function showStep(id) {
    openStep = id;
    selectTab('walkthrough');
    render();
    const row = app.querySelector(`.step[data-step="${CSS.escape(id)}"]`);
    if (!row) return;
    row.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'nearest' });
    row.querySelector('.step-head')?.focus({ preventScroll: true });
    row.classList.remove('flash');
    void row.offsetWidth;
    row.classList.add('flash');
  }

  function emptyComments() {
    // A review agent would flag every step of a draft plan that isn't built yet
    const draft = state.plan?.phase === 'draft';
    return part('empty', draft, () =>
      h(
        'div',
        { class: 'empty-state', 'data-flip': 'empty' },
        emptyArt(),
        h('strong', {}, 'No comments yet'),
        h('span', { class: 'muted' }, draft ? 'Comment on lines in the diff, on a step of the plan, or leave a general comment below.' : 'Comment on lines in the diff, leave a general comment below, or have an agent review the changes first.'),
        draft
          ? null
          : h(
              'span',
              { class: 'handoff' },
              copyButton('secondary', 'copy:review-agent', 'copyReviewAgentPrompt'),
              iconButton('terminal', 'Send to review agent terminal', () => post({ type: 'sendToReviewAgentTerminal' }), 'terminal-button'),
            ),
      ),
    );
  }

  // A plan before any code: comments go on its steps, or in the comment box, as the task can
  function emptyPlanComments() {
    const written = state.walkthrough.state === 'steps';
    return part('empty-plan', written, () =>
      h(
        'div',
        { class: 'empty-state', 'data-flip': 'empty' },
        emptyArt(),
        h('strong', {}, 'No comments yet'),
        h(
          'span',
          { class: 'muted' },
          written ? 'Comment on a step of the plan, or leave a general comment below.' : 'The agent writes its plan here. Meanwhile you can leave a general comment below, such as the task.',
        ),
      ),
    );
  }

  function cleanState() {
    // Before the agent changes anything, it can plan the change here, for you to review before any code
    const offer = state.walkthrough.state === 'none' && !state.fileError;
    return part('clean', [state.base, state.target, offer], () =>
      h(
        'div',
        { class: 'empty-state clean', 'data-flip': 'empty' },
        cleanArt(),
        h('strong', {}, 'No changes'),
        h(
          'span',
          { class: 'clean-pair' },
          h('code', { class: 'branch' }, icon('branch'), state.base),
          icon('arrow', 'into'),
          h('code', { class: 'branch' }, icon('branch'), state.target),
        ),
        h('span', { class: 'muted' }, offer ? 'These two match. To review the approach before any code, ask the agent for a plan first.' : 'These two match, so there is nothing to comment on yet.'),
        h(
          'div',
          { class: 'empty-actions' },
          offer
            ? h('span', { class: 'handoff' }, copyButton('secondary', 'copy:plan', 'copyPlanPrompt'), iconButton('terminal', 'Send to agent terminal', command('sendPlanPromptToTerminal'), 'terminal-button'))
            : null,
          button('Refresh', 'secondary', command('refresh'), 'refresh', 'refresh'),
        ),
      ),
    );
  }

  function groups() {
    if (!state.threads.length) return [state.changesError ? null : state.files.length ? emptyComments() : state.plan ? emptyPlanComments() : cleanState()];
    return GROUPS.map(([status, label]) => {
      const threads = state.threads.filter((t) => t.status === status);
      if (!threads.length) return null;
      const heading = () =>
        h(
          'h2',
          { class: `group-head ${status}`, 'data-flip': `group:${status}` },
          icon(status),
          h('span', {}, label),
          h('span', { class: 'count' }, threads.length),
          h('span', { class: 'rule' }),
          status === 'resolved' ? icon('chevron', 'toggle') : null,
        );
      if (status !== 'resolved') {
        const group = part(`group:${status}`, 0, () => h('section', { class: 'group', 'aria-label': label }));
        return place(group, [part(`group-head:${status}`, threads.length, heading), ...threads.map(thread)]);
      }
      const group = part('group:resolved', 0, () =>
        h('details', {
          class: 'group',
          open: saved.resolvedOpen,
          ontoggle: (event) => {
            saved.resolvedOpen = event.target.open;
            vscode.setState(saved);
          },
        }),
      );
      const summary = part('group-head:resolved', threads.length, () => h('summary', { 'data-key': 'resolved' }, heading()));
      return place(group, [summary, ...threads.map(thread)]);
    });
  }

  // The control that leads a thread, for moving the focus to it
  function leadKey(t) {
    return t.file ? `open:${t.id}` : `resolve:${t.id}`;
  }

  // After a thread leaves the place it was in, the focus goes to the thread after it
  function focusAfter(t, done) {
    const shown = [...app.querySelectorAll('.thread')].filter((card) => card.offsetParent !== null).map((card) => card.dataset.id);
    const i = shown.indexOf(t.id);
    const next = threadOf(shown[i + 1] ?? shown[i - 1]);
    focusNext(next ? leadKey(next) : 'new', true, done);
  }

  function thread(t) {
    const editingId = editing && editing.id === t.id ? editing.commentId : null;
    return part(`thread:${t.id}`, [t, editingId, state.files.length], () => buildThread(t));
  }

  function buildThread(t) {
    const resolved = t.status === 'resolved';
    const where = t.file ? `${t.file}${t.where ? `, ${t.where}` : ''}` : (t.step?.label ?? 'General comment');
    return h(
      'article',
      { class: `card thread ${t.status}${t.unread ? ' unread' : ''}`, 'data-id': t.id, 'data-flip': `${t.id}:${t.status}`, 'aria-label': `${where}, ${t.status === 'awaitingYou' ? 'awaiting you' : t.status === 'awaitingAgent' ? 'awaiting agent' : 'resolved'}` },
      h(
        'div',
        { class: 'card-head' },
        t.file
          ? h(
              'button',
              { class: 'plain location', type: 'button', title: 'Open in diff', 'data-key': `open:${t.id}`, onclick: () => post({ type: 'open', id: t.id }) },
              icon('file', 'kind'),
              filePath(t.file),
            )
          : t.step?.id
            ? h(
                'button',
                { class: 'plain location general', type: 'button', title: 'Show in the walkthrough', 'data-key': `step-thread:${t.id}`, onclick: () => showStep(t.step.id) },
                icon('comment', 'kind'),
                t.step.label,
              )
            : h('span', { class: 'location general' }, icon('comment', 'kind'), t.step?.label ?? 'General comment'),
        t.where ? h('span', { class: 'where' }, t.where) : null,
        h(
          'span',
          { class: 'head-actions' },
          t.unread ? h('span', { class: 'pill new' }, `${t.unread} new`) : null,
          t.kind ? h('span', { class: `pill comment-kind ${t.kind}` }, KINDS[t.kind]) : null,
          t.sinceComment
            ? iconButton('history', 'Show what changed since your comment', () => post({ type: 'sinceComment', id: t.id }), '', `since-comment:${t.id}`)
            : null,
          t.outdated
            ? h('span', { class: 'pill outdated', title: 'The code this comment was left on has changed' }, icon('outdated'), 'Outdated')
            : null,
          button(
            resolved ? 'Reopen' : 'Resolve',
            'ghost',
            () => {
              const done = () => (threadOf(t.id)?.status === 'resolved') !== resolved;
              if (resolved) focusNext(`resolve:${t.id}`, true, done);
              else focusAfter(t, done);
              post({ type: 'resolve', id: t.id, resolved: !resolved });
            },
            resolved ? 'reopen' : 'check',
            `resolve:${t.id}`,
          ),
        ),
      ),
      t.snippet ? snippet(t) : null,
      h(
        'div',
        { class: 'comments' },
        t.comments.map((c) => comment(t, c)),
        t.unreadable
          ? h(
              'div',
              { class: 'unreadable' },
              h('span', { class: 'muted' }, `${plural(t.unreadable, 'comment')} in this thread can't be read.`),
              button('Open review file', 'ghost', () => post({ type: 'openReviewFile' })),
            )
          : null,
      ),
      replyBox(t, where),
    );
  }

  function snippet(t) {
    return h(
      'div',
      { class: `snippet${t.base ? ' base' : ''}${t.snippet.lines.length > t.snippet.focus[1] - t.snippet.focus[0] + 1 ? ' context' : ''}` },
      t.snippet.lines.map((line, i) => {
        const n = t.snippet.start + i;
        const focus = n >= t.snippet.focus[0] && n <= t.snippet.focus[1];
        return h('div', { class: focus ? 'line focus' : 'line' }, h('span', { class: 'ln' }, n), h('span', { class: 'code', html: line || ' ' }));
      }),
    );
  }

  // A suggested change as a diff of the lines it replaces, with a button to apply it to the file
  function suggestion(t, c) {
    const { removed, added } = c.suggestion;
    const apply = t.canApply && t.status !== 'resolved';
    return h(
      'div',
      { class: 'suggestion' },
      h(
        'div',
        { class: 'suggestion-head' },
        h('span', {}, 'Suggested change'),
        h('span', { class: 'spacer' }),
        apply
          ? button(
              'Apply suggestion',
              'secondary',
              () => {
                focusAfter(t, () => threadOf(t.id)?.status === 'resolved');
                post({ type: 'applySuggestion', id: t.id, commentId: c.id });
              },
              undefined,
              `apply:${t.id}:${c.id}`,
            )
          : null,
      ),
      miniDiff(removed, added),
    );
  }

  // Removed and added lines as a diff, and how many more there are
  function miniDiff(removed, added, more) {
    const line = (sign, text) => h('div', { class: `line ${sign === '+' ? 'added' : 'removed'}` }, h('span', { class: 'ln' }, sign), h('span', { class: 'code' }, text || ' '));
    return h(
      'div',
      { class: 'snippet' },
      removed.map((text) => line('-', text)),
      added.map((text) => line('+', text)),
      more ? h('div', { class: 'line more muted' }, `${plural(more, 'more line')}`) : null,
    );
  }

  // Turns mentions of changed files in inline code, like `src/a.ts:12`, into links to their diffs
  function linkify(el) {
    const files = new Set(state.files.map((f) => f.path));
    for (const code of el.querySelectorAll(':not(pre) > code')) {
      const match = /^([^\s:]+)(?::(\d+)(?:-\d+)?)?$/.exec(code.textContent);
      if (!match || !files.has(match[1])) continue;
      const line = match[2] ? Number(match[2]) : undefined;
      const link = h('button', { class: 'plain mention', type: 'button', title: 'Open in diff', onclick: () => post({ type: 'openPath', path: match[1], line }) });
      code.replaceWith(link);
      link.append(code);
    }
    return el;
  }

  function comment(t, c) {
    const isEditing = editing && editing.id === t.id && editing.commentId === c.id;
    const key = `${t.id}:${c.id}`;
    const fresh = primed && !seen.has(key);
    seen.add(key);
    return h(
      'div',
      { class: `comment ${c.mine ? 'mine' : 'theirs'}${fresh ? ' fresh' : ''}` },
      avatar(c.mine),
      h(
        'div',
        { class: 'comment-main' },
        h(
          'div',
          { class: 'comment-head' },
          h('span', { class: 'author' }, c.author),
          c.time ? h('time', { class: 'time', datetime: c.time, title: new Date(c.time).toLocaleString() }, ago(c.time)) : null,
          c.isNew ? h('span', { class: 'pill new' }, 'New') : null,
          h('span', { class: 'spacer' }),
          isEditing
            ? null
            : h(
                'span',
                { class: 'comment-actions' },
                c.mine
                  ? iconButton(
                      'edit',
                      'Edit',
                      () => {
                        editing = { id: t.id, commentId: c.id };
                        focusNext(`edit:${t.id}:${c.id}`, false);
                        drafts.delete(`edit:${t.id}:${c.id}`);
                        render();
                      },
                      '',
                      `edit-button:${t.id}:${c.id}`,
                    )
                  : null,
                iconButton(
                  'trash',
                  'Delete',
                  () => {
                    const done = () => !threadOf(t.id)?.comments.some((x) => x.id === c.id);
                    if (t.comments.length === 1) focusAfter(t, done);
                    else focusNext(`reply:${t.id}`, false, done);
                    post({ type: 'delete', id: t.id, commentId: c.id });
                  },
                  'danger',
                  `delete:${t.id}:${c.id}`,
                ),
              ),
        ),
        isEditing ? editBox(t, c) : linkify(h('div', { class: 'markdown', html: c.html })),
        !isEditing && c.suggestion ? suggestion(t, c) : null,
      ),
    );
  }

  function editBox(t, c) {
    const area = textarea(`edit:${t.id}:${c.id}`, { rows: 4, 'aria-label': 'Edit your comment' }, c.body);
    const done = () => {
      editing = null;
      focusNext(`edit-button:${t.id}:${c.id}`, false);
    };
    const cancel = () => {
      done();
      render();
    };
    const save = () => {
      const body = area.value.trim();
      if (!body) return;
      post({ type: 'edit', id: t.id, commentId: c.id, body });
      done();
      // An unchanged comment brings no new state, so leave edit mode here
      render();
    };
    onSubmit(area, save);
    area.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') cancel();
    });
    return h(
      'div',
      { class: 'editor' },
      area,
      h('div', { class: 'buttons' }, toolbar(area), button('Cancel', 'ghost', cancel), button('Save', 'primary', save)),
    );
  }

  function replyBox(t, where) {
    const area = textarea(`reply:${t.id}`, { class: 'reply', rows: 1, placeholder: 'Reply…', 'aria-label': `Reply to ${where}` });
    const canResolve = t.status !== 'resolved';
    const send = (resolve) => {
      const body = area.value.trim();
      if (!body) return;
      const done = () => threadOf(t.id)?.comments.length !== t.comments.length;
      if (resolve) focusAfter(t, done);
      else focusNext(`reply:${t.id}`, false, done);
      post({ type: 'reply', id: t.id, body, resolve });
      area.value = '';
      area.dispatchEvent(new Event('input'));
    };
    area.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        send(canResolve && event.shiftKey);
      }
    });
    const resolveButton = canResolve ? button('Reply and resolve', 'secondary', () => send(true), 'check', `reply-resolve:${t.id}`) : null;
    resolveButton?.setAttribute('title', `${MAC ? '⇧⌘' : 'Ctrl+Shift+'}Enter`);
    return h(
      'div',
      { class: 'reply-box' },
      avatar(true),
      h(
        'div',
        { class: 'reply-main' },
        area,
        h(
          'div',
          { class: 'buttons' },
          toolbar(area),
          h('span', { class: 'hint' }, keys(MAC ? '⌘' : 'Ctrl', 'Enter'), ' to send'),
          resolveButton,
          button('Reply', 'primary', () => send(false)),
        ),
      ),
    );
  }

  // Adds a draft to the general comment box, at the 'start' or 'end' of what is typed there, and focuses it
  function addToComposer(text, at) {
    const area = app.querySelector('textarea[data-key="new"]');
    if (!area) return;
    selectTab('conversation');
    const typed = area.value.trim();
    area.value = !typed ? text : at === 'start' ? `${text}\n\n${area.value}` : `${area.value.trimEnd()}\n\n${text}`;
    area.dispatchEvent(new Event('input'));
    const caret = typed && at === 'start' ? text.length : area.value.length;
    area.focus({ preventScroll: true });
    area.setSelectionRange(caret, caret);
    area.scrollIntoView({ block: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' });
  }

  function composer() {
    return part('composer', 0, () => {
      const area = textarea('new', { rows: 3, placeholder: 'Leave a general comment for the agent…', 'aria-label': 'General comment for the agent' });
      const send = () => {
        const body = area.value.trim();
        if (!body) return;
        post({ type: 'comment', body });
        area.value = '';
        area.dispatchEvent(new Event('input'));
      };
      onSubmit(area, send);
      return h(
        'section',
        { class: 'new-comment', 'data-flip': 'composer' },
        avatar(true),
        h(
          'div',
          { class: 'composer' },
          area,
          h(
            'div',
            { class: 'composer-foot' },
            toolbar(area),
            h('span', { class: 'hint' }, keys(MAC ? '⌘' : 'Ctrl', 'Enter'), ' to send'),
            button('Comment', 'primary', send),
          ),
        ),
      );
    });
  }
})();
