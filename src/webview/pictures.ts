// The pictures of the Walkthrough tab: the map of every change, and a step's flow, sequence and table

type CodeView = import('./protocol').CodeView;
type BoxView = import('./protocol').BoxView;
type ChangeView = import('./protocol').ChangeView;
type FlowView = import('./protocol').FlowView;
type TestsView = NonNullable<WalkthroughView['tests']>;
type Point = [x: number, y: number];

// What the change does to the code a box or a table cell points at
const CODE_STATES: Record<NonNullable<CodeView['state']>, string> = {
  new: 'Code the change adds',
  changed: 'Code the change edits',
  unchanged: "Code the change doesn't touch",
  removed: 'Code the change removes',
  generated: 'A lock file or generated file, which needs no step',
  'not found': 'There is no such file in the version under review',
  'new file': 'A file the plan adds',
};
const VERDICTS = { better: 'Better', same: 'Same', worse: 'Worse' };

// Every change as a cell, by file in the reading order: those of the open step, those only in steps reviewed, those in
// other steps and those in none. A cell opens its change in the diff, as the tour's stop for it.
function changeMap(w: WalkthroughView, open: string | null | undefined): (HTMLElement | null)[] {
  const map = w.map!;
  const steps = new Map(w.steps.map((s) => [s.id, s]));
  const opened = open ? steps.get(open) : undefined;
  const tests = mapMode === 'tests' ? w.tests : undefined;
  const kindOf = (c: ChangeView) =>
    tests
      ? `tested-${c.tests!.tested}`
      : !c.steps.length
        ? 'none'
        : opened && c.steps.includes(opened.id)
          ? 'here'
          : c.steps.every((id) => steps.get(id)?.state === 'reviewed')
            ? 'reviewed'
            : 'other';
  const all = map.flatMap((f) => f.changes);
  const count = (kind: string) => all.filter((c) => kindOf(c) === kind).length;
  const summary = tests
    ? testsSummary(tests)
    : [plural(all.length, 'change'), opened ? `${count('here')} in step ${opened.number}` : null, count('none') ? `${count('none')} in no step` : null]
        .filter(Boolean)
        .join(' · ');
  const cells = h('div', { class: 'change-map', role: 'group', 'aria-label': `Every change: ${summary}`, onkeydown: moveInMap });
  for (const f of map) {
    cells.append(
      h(
        'div',
        { class: 'change-map-file' },
        h(
          'div',
          { class: 'change-map-cells' },
          f.changes.map((c, i) => {
            const where = c.steps.length ? c.steps.map((id) => `step ${steps.get(id)?.number}`).join(', ') : 'in no step';
            const label = `${f.path}${c.lines ? `:${c.lines}` : ''} · ${where}${tests ? ` · ${testedText(c.tests!)}` : ''}`;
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
  const first = cells.querySelector<HTMLElement>('.change-cell.current') ?? cells.querySelector<HTMLElement>('.change-cell.here') ?? cells.querySelector<HTMLElement>('.change-cell');
  if (first) first.tabIndex = 0;
  const kinds: [kind: string, text?: string][] = tests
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
      ];
  const legend = kinds
    .filter(([kind, text]) => text && count(kind))
    .map(([kind, text]) => h('span', { class: 'change-map-key' }, h('span', { class: `change-cell ${kind}`, 'aria-hidden': 'true' }), text));
  const mode = (id: typeof mapMode, text: string) =>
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
function testsSummary(t: TestsView): string {
  const by = t.names.length === 1 ? t.names[0] : 'Tests';
  const text = t.measured ? `${by} ran ${t.ran} of ${t.measured} changed lines of code` : `${by} measured none of the changed lines`;
  return t.older ? `${text} · on older code` : text;
}

function testedText(t: NonNullable<ChangeView['tests']>): string {
  if (t.tested === 'unmeasured') return 'not measured';
  const lines = t.measured === 1 ? 'its line' : `its ${t.measured} lines`;
  if (t.tested === 'all') return `tests ran ${lines}`;
  if (t.tested === 'none') return `no test ran ${lines}`;
  return `tests ran ${t.ran} of ${lines}, not ${t.untested}`;
}

// The map is one Tab stop: the arrow keys, Home and End move between its cells
function moveInMap(event: KeyboardEvent): void {
  const cells = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('.change-cell')];
  const at = cells.indexOf(document.activeElement as HTMLElement);
  const to = ({ ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: cells.length - 1 } as Record<string, number>)[event.key];
  if (at < 0 || to === undefined || !cells[to]) return;
  event.preventDefault();
  cells[at].tabIndex = -1;
  cells[to].tabIndex = 0;
  cells[to].focus();
}

// A step's flow: its boxes in the rows Prereview laid them out in, each with code opening it beside, and arrows drawn
// between them once they are on screen, which a list spells out for screen readers. The case followed lights the
// boxes it goes through, numbered in its order, and the arrows between them.
function flowView(s: StepView): HTMLElement {
  const f = s.flow!;
  if (f === 'unreadable') return unreadableRow("This step's flow can't be read.");
  const nodes = f.layers.flat();
  const labels = new Map(nodes.map((n) => [n.id, n.label]));
  // Where the change adds or removes boxes or arrows, the flow shows the code before it, after it or both. Before it,
  // what only the code after it has keeps its place, hidden, and the other way round, and so do the arrows of a box.
  const changes = new Map(nodes.map((n) => [n.id, n.change]));
  const mode = nodes.some((n) => n.change) || f.edges.some((e) => e.change) ? (flowModes.get(s.id) ?? 'diff') : undefined;
  const hidden = mode === 'before' ? 'added' : mode === 'after' ? 'removed' : undefined;
  const edges = f.edges
    .filter((e) => !hidden || ![e.change, changes.get(e.from), changes.get(e.to)].includes(hidden))
    .map((e) => ({ ...e, change: mode === 'diff' ? (e.change ?? changes.get(e.from) ?? changes.get(e.to)) : undefined }));
  const path = f.cases?.[followed.get(`${s.id}:flow`) ?? -1];
  const order = new Map<string, number[]>();
  path?.nodes.forEach((id, i) => order.set(id, [...(order.get(id) ?? []), i + 1]));
  const lit = new Set(path?.nodes.slice(1).flatMap((id, i) => [`${path.nodes[i]}\n${id}`, `${id}\n${path.nodes[i]}`]));
  const boxes = new Map<string, HTMLElement>();
  const rows = f.layers.map((layer) =>
    h(
      'div',
      { class: 'flow-row' },
      layer.map((n) => {
        const box = n.code ? codeBox(n, `flow:${s.id}:${n.id}`) : h('div', { class: 'flow-box outside' }, h('span', { class: 'flow-label' }, n.label));
        if (n.change) box.classList.add(n.change === 'added' ? 'only-after' : 'only-before');
        if (order.has(n.id)) {
          box.classList.add('on');
          box.prepend(h('span', { class: 'case-order', 'aria-hidden': 'true' }, order.get(n.id)!.join(', ')));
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
function codeBox(n: BoxView, key: string): HTMLElement {
  const c = n.code!;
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
function drawArrows(canvas: HTMLElement, arrows: SVGSVGElement, boxes: Map<string, HTMLElement>, edges: FlowView['edges'], lit: Set<string>): void {
  const origin = canvas.getBoundingClientRect();
  const rect = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    const [left, top] = [r.left - origin.left, r.top - origin.top];
    return { left, top, right: left + r.width, bottom: top + r.height, x: left + r.width / 2, y: top + r.height / 2 };
  };
  arrows.setAttribute('viewBox', `0 0 ${origin.width} ${origin.height}`);
  arrows.dataset.marker ??= `flow-arrow-${++flowArrows}`;
  const marker = (id: string, head: string) => {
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
  const drawn: SVGElement[] = [defs];
  for (const e of edges) {
    const [a, b] = [rect(boxes.get(e.from)!), rect(boxes.get(e.to)!)];
    const on = lit.has(`${e.from}\n${e.to}`);
    // The points of its curve or, past boxes in the way, its path and where its label goes, beside it
    let p!: Point[];
    let d: string | undefined;
    let beside: Point | undefined;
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
function sequenceView(s: StepView): HTMLElement {
  const q = s.sequence!;
  if (q === 'unreadable') return unreadableRow("This step's sequence can't be read.");
  const column = new Map(q.participants.map((p, i) => [p.id, i + 1]));
  const names = new Map(q.participants.map((p) => [p.id, p.label]));
  const path = q.cases?.[followed.get(`${s.id}:sequence`) ?? -1];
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
    const [a, b] = [column.get(m.from)!, column.get(m.to)!];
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
function flowModeButtons(s: StepView, mode: FlowMode): HTMLElement {
  const choice = (id: FlowMode, text: string) =>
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
function caseButtons(s: StepView, picture: 'flow' | 'sequence', cases: { label: string }[]): HTMLElement {
  const key = `${s.id}:${picture}`;
  const at = followed.get(key);
  const choice = (i: number | undefined, text: string) =>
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
function tableView(s: StepView): HTMLElement {
  const t = s.table!;
  if (t === 'unreadable') return unreadableRow("This step's table can't be read.");
  const width = Math.max(t.columns.length, ...t.rows.map((r) => r.cells.length));
  const full = <T>(cells: T[]): (T | null)[] => [...cells, ...Array(width - cells.length).fill(null)];
  const judged = t.rows.filter((r) => r.verdict);
  const tests = judged.length > 0 || t.rows.some((r) => r.test);
  const notes = t.rows.some((r) => r.note);
  const open = notesOpen.get(s.id) ?? new Set<number>();
  const untested = judged.filter((r) => !r.test).length;
  const tally = [
    ...Object.keys(VERDICTS).flatMap((v) => {
      const n = judged.filter((r) => r.verdict === v).length;
      return n ? [h('span', { class: `verdict-count ${v}` }, `${n} ${v}`)] : [];
    }),
    untested ? h('span', {}, `${untested} without a test`) : null,
  ].filter(Boolean);
  const content = (c: (typeof t.rows)[number]['cells'][number] | null, key: string) => (!c ? null : 'code' in c ? codeLink(c.code, key) : linkify(h('div', { class: 'markdown', html: c.html })));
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

function codeLink(c: CodeView, key: string): HTMLElement {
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

function codeTitle(c: CodeView): string {
  const what = c.state ? `${CODE_STATES[c.state]}. ` : '';
  return c.state === 'not found' || c.state === 'new file' ? CODE_STATES[c.state] : `${what}Open ${c.file}${c.lines ? `:${c.lines}` : ''} beside`;
}

function stateClass(state: string): string {
  return state.replace(' ', '-');
}
