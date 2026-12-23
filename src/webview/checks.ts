// The Checks tab

type CheckRow = import('./protocol').CheckRow;

const CHECK_ICONS: Record<CheckRow['tone'] | NonNullable<CheckRow['look']>, Icon> = { failing: 'x', passed: 'resolved', reported: 'circle', notRun: 'dash', outdated: 'circle', pending: 'outdated', running: 'refresh', neutral: 'dash' };

// How the agent says it verified the change, and whether that is about the code on screen. Agent text sits in
// elements of its own, apart from Prereview's status.
function checksCard(): HTMLElement | null {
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

function checkRow(r: CheckRow): HTMLElement {
  const look = r.look ?? r.tone;
  const hint = state.checks.hint;
  const actions = [
    r.draft ? button('Send to agent', 'ghost', () => addToComposer(r.draft!, 'start'), null, `check-send:${r.key}`) : null,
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
  ].filter((b) => !!b);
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

// How long ago it started, in ms since the epoch
function elapsed(start: number): string {
  const s = Math.max(0, Math.round((Date.now() - start) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

function showChecks(): void {
  selectTab('checks');
  window.scrollTo(0, 0);
}
