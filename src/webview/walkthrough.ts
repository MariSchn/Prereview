// The Walkthrough tab: the card, its steps and what Prereview found out about them

type WalkthroughView = import('./protocol').WalkthroughView;
type StepView = import('./protocol').StepView;
type HunkLink = import('./protocol').HunkLink;
type HunkView = import('./protocol').HunkView;

const FLAGS = {
  context: 'The file is unchanged; the step points at it for context',
  generated: 'A lock file or generated file, which needs no step',
  'not found': 'There is no such file in the version under review',
  'points at unchanged lines': 'None of the changes in this file is on these lines',
  'all its lines changed': 'Every line it pointed at changed since the agent described the step; it stays where they were',
  'new file': 'A file the plan adds',
};
const STEP_STATES: Record<StepView['state'], [Icon, string]> = {
  reviewed: ['resolved', 'Reviewed'],
  changed: ['awaitingYou', 'Changed since you reviewed it'],
  unreviewed: ['circle', 'Not reviewed'],
};

// The controls the step list moves the focus between with the arrow keys
const STEP_STOPS = 'button.step-head, button.entry-link:not(:disabled), button.flow-box:not(:disabled), button.sequence-message:not(:disabled)';

function walkthroughCard(checks: HTMLElement | null): HTMLElement | null {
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
        const target = event.target as HTMLElement;
        if (!target.matches(STEP_STOPS)) return;
        stepsFocus = target.dataset.key!;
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
    w.unreadable ? part('walkthrough-unreadable', w.unreadable, () => unreadableRow(`${plural(w.unreadable!, 'step')} in the walkthrough can't be read.`)) : null,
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
                  button('Ask the agent to fix the walkthrough', 'secondary', () => addToComposer(w.fix!, 'end'), null, 'fix-walkthrough'),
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
function moveInSteps(event: KeyboardEvent): void {
  const active = document.activeElement;
  if (!active?.matches(STEP_STOPS)) return;
  const rows = [...(event.currentTarget as HTMLElement).children] as HTMLElement[];
  const row = rows.find((r) => r.contains(active))!;
  // Not the boxes a flow hides as the code was before or after the change
  const controls = [...row.querySelectorAll<HTMLElement>(STEP_STOPS)].filter((el) => el.checkVisibility({ visibilityProperty: true }));
  const step = ({ ArrowDown: 1, ArrowUp: -1, ArrowRight: 1, ArrowLeft: -1 } as Record<string, number>)[event.key];
  // Space on a step marks it reviewed, or takes the mark back
  if (event.key === ' ' && active.matches('.step-head')) {
    event.preventDefault();
    const { walkthrough } = state;
    const s = walkthrough.state === 'steps' && walkthrough.steps.find((x) => x.id === row.dataset.step);
    if (s && state.plan?.phase !== 'draft') toggleReviewed(s);
    return;
  }
  let next: HTMLElement | null | undefined;
  if (event.key === 'ArrowRight' && !row.classList.contains('open')) {
    // Right on a collapsed step opens it
    openStep = row.dataset.step!;
    render();
    const opened = app.querySelector(`.step[data-step="${CSS.escape(openStep)}"]`);
    next = opened?.querySelector<HTMLElement>('.entry-link:not(:disabled)') ?? opened?.querySelector<HTMLElement>('.step-head');
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') next = rows[rows.indexOf(row) + step]?.querySelector('.step-head');
  else if (step) next = controls[controls.indexOf(active as HTMLElement) + step];
  else if (event.key === 'Home' || event.key === 'End') next = rows[event.key === 'Home' ? 0 : rows.length - 1]?.querySelector('.step-head');
  if (!next) return;
  event.preventDefault();
  next.focus();
}

function updateStepStops(): void {
  const buttons = [...app.querySelectorAll<HTMLButtonElement>('.steps button.step-head, .steps button.entry-link, .steps button.flow-box, .steps button.sequence-message')];
  // Not a box a flow hides as the code was before or after the change
  const current = buttons.find((b) => b.dataset.key === stepsFocus && !b.disabled && b.checkVisibility({ visibilityProperty: true })) ?? buttons[0];
  for (const b of buttons) b.tabIndex = b === current ? 0 : -1;
}

function stepRow(s: StepView, expanded: boolean): HTMLElement {
  const fact = (...children: Child[]) => h('div', { class: 'entry fact' }, icon('prereview', 'mark'), ...children);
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
                button('Go to thread', 'ghost', () => jumpTo(s.answers!.id)),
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
                      ? h('button', { class: 'plain step-answered', type: 'button', onclick: () => showStep(t.answeredIn!.id) }, `Answered in step ${t.answeredIn.number}`)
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

// Code the change doesn't touch that calls a function it changes, as the language's call hierarchy finds it
function callersView(w: WalkthroughView): HTMLElement {
  const steps = new Map(w.steps.map((s) => [s.id, s]));
  const { list, more } = w.callers!;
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
function untestedView(w: WalkthroughView): HTMLElement {
  const steps = new Map(w.steps.map((s) => [s.id, s]));
  const tests = w.tests!;
  return h(
    'div',
    { class: 'walkthrough-section found' },
    h(
      'div',
      { class: 'section-label' },
      'Changed lines no test runs',
      h('span', { class: 'muted' }, [plural(tests.measured - tests.ran, 'line'), tests.older ? 'on older code' : null].filter(Boolean).join(' · ')),
    ),
    h(
      'ul',
      { class: 'entries' },
      w.untested!.map((u) =>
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

// What Prereview made of a mechanical step's changes, as hints, with the ones that need reading most as diffs
function mechanicalChecks(c: NonNullable<StepView['checked']>): HTMLElement {
  return h(
    'div',
    { class: 'step-hints' },
    hintFact(`${c.looks} of ${plural(c.total, 'change')} look mechanical.`),
    c.shown.map((d) => hunkDiff(d)),
    c.others ? hintFact(`Can't tell for ${plural(c.others, 'other change')}.`) : null,
  );
}

// A step's changes that make the same edit, as a hint: the edit once, and the changes that differ as diffs
function sameEdit(c: NonNullable<StepView['same']>): HTMLElement {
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
function movedChanges(list: HunkLink[]): HTMLElement {
  return h(
    'div',
    { class: 'step-hints' },
    list.map((d) => hintFact(hunkLink(d), h('span', { class: 'muted' }, d.text))),
  );
}

function hintFact(...children: (Node | string)[]): HTMLElement {
  return h('div', { class: 'entry fact' }, icon('prereview', 'mark'), ...children.map((c) => (typeof c === 'string' ? h('span', {}, c) : c)));
}

function hunkLink(d: HunkLink): HTMLElement {
  return h(
    'button',
    // Keyed by the change, as several of an entry's changes can be listed, so focus comes back to the one clicked
    { class: 'plain entry-link', type: 'button', title: 'Open in diff', 'data-key': `hunk:${d.path}:${d.line}`, onclick: () => post({ type: 'openStop', key: d.key, path: d.path, line: d.line, at: d.line }) },
    filePath(d.path),
    d.lines ? h('span', { class: 'entry-lines' }, d.lines) : null,
  );
}

// A change with its label, as a mini-diff whose head opens it in its diff
function hunkDiff(d: HunkView): HTMLElement {
  return h('div', { class: 'suggestion' }, h('div', { class: 'suggestion-head' }, hunkLink(d), h('span', { class: 'muted' }, d.text)), miniDiff(d.removed, d.added, d.more));
}

// Approves the plan on screen, which Prereview refuses if the agent changed it since
function approvePlan(): void {
  post({ type: 'approvePlan', hash: state.plan!.hash });
}

function toggleReviewed(s: StepView): void {
  click({ type: 'stepReviewed', id: s.id, reviewed: s.state !== 'reviewed' });
}

// The choices the agent leaves to you: an option you choose goes to the agent as a comment on the decision's code
function decisionsView(w: WalkthroughView): HTMLElement {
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
              d.thread ? button('Go to thread', 'ghost', () => jumpTo(d.thread!)) : null,
            )
          : null,
      ),
    ),
    w.unreadableDecisions ? unreadableRow(`${plural(w.unreadableDecisions, 'decision')} in the walkthrough can't be read.`) : null,
  );
}

// A comment on a step, or a question the agent answers in the walkthrough
function stepComment(s: StepView): HTMLElement {
  const area = textarea(`step-comment:${s.id}`, { class: 'reply', rows: 1, placeholder: 'Comment on this step, or ask about it…', 'aria-label': `Comment on step ${s.number}` });
  const comment = (explain: boolean) => send(area, { type: 'comment', step: s.id, explain });
  onSubmit(area, () => comment(false));
  const ask = button('Ask', 'secondary', () => comment(true));
  ask.title = 'Ask the agent to answer with a step of the walkthrough';
  return h('div', { class: 'step-comment' }, area, button('Comment', 'secondary', () => comment(false)), ask);
}

// Opens a step in the walkthrough and scrolls to it, as from a thread about it
function showStep(id: string): void {
  openStep = id;
  selectTab('walkthrough');
  render();
  const row = app.querySelector<HTMLElement>(`.step[data-step="${CSS.escape(id)}"]`);
  if (!row) return;
  row.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'nearest' });
  row.querySelector<HTMLElement>('.step-head')?.focus({ preventScroll: true });
  row.classList.remove('flash');
  void row.offsetWidth;
  row.classList.add('flash');
}
