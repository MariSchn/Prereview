// What is above the tabs, and the tabs

type Tone = ThreadStatus | 'idle';

function header(): HTMLElement {
  const s = state;
  // Lines in files not marked as viewed, counting a file changed since then in full
  const unviewed = s.files.filter((f) => f.viewed !== 'viewed');
  const left = unviewed.reduce((n, f) => n + (f.added ?? 0) + (f.deleted ?? 0), 0);
  const [tone, title, text, waiting] = turn();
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

// Whose turn it is, as a tone, a title and a sentence, with the threads that await you
function turn(): [tone: Tone, title: string, text: string, waiting?: string[]] {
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

function moreActions(): HTMLElement[] {
  const trigger = iconButton('more', 'More review actions', null, 'more', 'more-actions');
  trigger.setAttribute('popovertarget', 'review-actions');
  const menu: HTMLElement = h(
    'div',
    { id: 'review-actions', popover: 'auto', class: 'more-actions', onclick: () => menu.hidePopover() },
    button('Send to agent terminal', 'ghost', () => post({ type: 'sendToTerminal' }), 'terminal'),
    !state.files.length ? button('Refresh', 'ghost', command('refresh'), 'refresh') : null,
    button('Finish review', 'ghost danger', command('finishReview'), 'finish'),
  );
  return [trigger, menu];
}

function statusIcon(tone: Tone): SVGElement {
  return icon(tone === 'idle' ? 'comment' : tone);
}

function topbar(): HTMLElement {
  const [tone, title] = turn();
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

function tabs(ids: Tab[]): HTMLElement {
  const { counts, threads, files, walkthrough, checks, plan } = state;
  const nav = part('tabs', 0, () => h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Review', onkeydown: moveInTabs }));
  const tab = (id: Tab, name: string, glyph: Icon, summary: string, segments?: [number, string, string][]) =>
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
  const items = ids.map((id) => {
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

function sinceReview(): HTMLElement | null {
  const updated = state.files.filter((f) => f.viewed === 'updated').length;
  const { changed: sinceHandoff, steps: stepsChanged } = state.handoff;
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

function fileProblem(): HTMLElement | null {
  const { fileError, unreadable = 0 } = state;
  if (!fileError && !unreadable) return null;
  return part('file-problem', [fileError, unreadable], () =>
    h(
      'div',
      { class: 'notice', role: 'alert', 'data-flip': 'file-error' },
      h('strong', {}, fileError ? "The review file can't be read" : `${plural(unreadable, 'thread')} in the review file can't be read`),
      h(
        'span',
        { class: 'muted' },
        fileError
          ? `${fileError} Your comments can't be saved until it is fixed. The agent may still be writing it.`
          : 'They have no comment text Prereview can read, so they are not shown here. They stay in the file.',
      ),
      h('div', { class: 'empty-actions' }, button('Open review file', 'secondary', () => post({ type: 'openReviewFile' }), 'file')),
    ),
  );
}

function changesProblem(): HTMLElement | null {
  if (!state.changesError) return null;
  const loaded = state.files.length > 0;
  return part('changes-problem', [state.changesError, state.threads.length > 0, loaded], () =>
    h(
      'div',
      { class: loaded || state.threads.length ? 'notice' : 'empty-state error', 'data-flip': 'error' },
      h('strong', {}, loaded ? "Couldn't load the latest changes" : "Couldn't load the changes"),
      h('span', { class: 'muted' }, state.changesError),
      h('div', { class: 'empty-actions' }, button('Refresh', 'secondary', command('refresh'), 'refresh', 'refresh')),
    ),
  );
}
