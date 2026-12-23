// The Conversation tab: the agent's summary, the threads and the box for a general comment

type ThreadStatus = import('./protocol').ThreadStatus;
type ThreadView = import('./protocol').ThreadView;
type CommentView = import('./protocol').CommentView;

const GROUPS: [ThreadStatus, string][] = [
  ['awaitingYou', 'Awaiting you'],
  ['awaitingAgent', 'Awaiting agent'],
  ['resolved', 'Resolved'],
];

const KINDS = { nit: 'Nit', question: 'Question', blocking: 'Blocking' };

function cleanArt(): SVGElement {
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

function emptyArt(): SVGElement {
  const el = svg('svg', { class: 'empty-art', viewBox: '0 0 76 56', 'aria-hidden': 'true' });
  el.innerHTML =
    '<path class="you" d="M9 4h30a5 5 0 0 1 5 5v14a5 5 0 0 1-5 5H20l-8 7v-7H9a5 5 0 0 1-5-5V9a5 5 0 0 1 5-5z"/>' +
    '<path class="you line" d="M12 12.5h22M12 19.5h14"/>' +
    '<path class="agent" d="M37 18h30a5 5 0 0 1 5 5v14a5 5 0 0 1-5 5h-3v7l-8-7H37a5 5 0 0 1-5-5V23a5 5 0 0 1 5-5z"/>' +
    '<path class="agent line" d="M40 26.5h24M40 33.5h16"/>';
  return el;
}

// A thread with new replies not just visited, otherwise the one after the last visited
function nextWaiting(waiting: string[]): string {
  lastJump = waiting.find((id) => id !== lastJump && threadOf(id)?.unread) ?? waiting[(waiting.indexOf(lastJump ?? '') + 1) % waiting.length];
  return lastJump;
}

function jumpTo(id: string): void {
  const card = app.querySelector<HTMLElement>(`.thread[data-id="${CSS.escape(id)}"]`);
  if (!card) return;
  selectTab('conversation');
  const group = card.closest<HTMLDetailsElement>('details.group');
  if (group) group.open = true;
  card.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'center' });
  card.querySelector<HTMLElement>('textarea.reply')?.focus({ preventScroll: true });
  card.classList.remove('flash');
  void card.offsetWidth;
  card.classList.add('flash');
}

function description(): HTMLElement | null {
  if (!state.description) return null;
  const section = part('description', 0, () => h('details', { class: 'description', open: true }));
  return place(section, [
    part('description-head', 0, () =>
      h('summary', { 'data-key': 'description' }, avatar(false, true), h('strong', {}, 'Agent summary'), icon('chevron', 'toggle')),
    ),
    part('description-body', [state.description, state.files.length], () => linkify(h('div', { class: 'markdown', html: state.description }))),
  ]);
}

function emptyComments(): HTMLElement {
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
function emptyPlanComments(): HTMLElement {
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

function cleanState(): HTMLElement {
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

function groups(): (HTMLElement | null)[] {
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
function leadKey(t: ThreadView): string {
  return t.file ? `open:${t.id}` : `resolve:${t.id}`;
}

// After a thread leaves the place it was in, the focus goes to the thread after it
function focusAfter(t: ThreadView, done: () => boolean): void {
  const shown = [...app.querySelectorAll<HTMLElement>('.thread')].filter((card) => card.offsetParent !== null).map((card) => card.dataset.id!);
  const i = shown.indexOf(t.id);
  const next = threadOf(shown[i + 1] ?? shown[i - 1]);
  focusNext(next ? leadKey(next) : 'new', true, done);
}

function thread(t: ThreadView): HTMLElement {
  const editingId = editing && editing.id === t.id ? editing.commentId : null;
  return part(`thread:${t.id}`, [t, editingId, state.files.length], () => buildThread(t));
}

function buildThread(t: ThreadView): HTMLElement {
  const resolved = t.status === 'resolved';
  const where = t.file ? `${t.file}${t.where ? `, ${t.where}` : ''}` : (t.step?.label ?? 'General comment');
  const step = t.step?.id;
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
        : step
          ? h(
              'button',
              { class: 'plain location general', type: 'button', title: 'Show in the walkthrough', 'data-key': `step-thread:${t.id}`, onclick: () => showStep(step) },
              icon('comment', 'kind'),
              where,
            )
          : h('span', { class: 'location general' }, icon('comment', 'kind'), where),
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
            click({ type: 'resolve', id: t.id, resolved: !resolved });
          },
          resolved ? 'reopen' : 'check',
          `resolve:${t.id}`,
        ),
      ),
    ),
    t.snippet ? snippet(t.snippet, t.base) : null,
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

function snippet({ start, focus: [first, last], lines }: NonNullable<ThreadView['snippet']>, base: boolean): HTMLElement {
  return h(
    'div',
    { class: `snippet${base ? ' base' : ''}${lines.length > last - first + 1 ? ' context' : ''}` },
    lines.map((line, i) => {
      const n = start + i;
      const focus = n >= first && n <= last;
      return h('div', { class: focus ? 'line focus' : 'line' }, h('span', { class: 'ln' }, n), h('span', { class: 'code', html: line || ' ' }));
    }),
  );
}

// A suggested change as a diff of the lines it replaces, with a button to apply it to the file
function suggestion(t: ThreadView, c: CommentView): HTMLElement {
  const { removed, added } = c.suggestion!;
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

function comment(t: ThreadView, c: CommentView): HTMLElement {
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
                      focusNext(editKey(editing), false);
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

function editBox(t: ThreadView, c: CommentView): HTMLElement {
  const area = textarea(editKey(editing!), { rows: 4, 'aria-label': 'Edit your comment' }, c.body);
  const leave = () => focusNext(`edit-button:${t.id}:${c.id}`, false, () => !editing);
  const cancel = () => {
    leave();
    editing = null;
    render();
    drafts.delete(area.dataset.key!);
  };
  const save = () => {
    if (send(area, { type: 'edit', id: t.id, commentId: c.id })) leave();
  };
  onSubmit(area, save);
  area.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') cancel();
  });
  return h(
    'div',
    { class: 'editor' },
    area,
    h('div', { class: 'buttons' }, formatBar(area), button('Cancel', 'ghost', cancel), button('Save', 'primary', save)),
  );
}

function replyBox(t: ThreadView, where: string): HTMLElement {
  const area = textarea(`reply:${t.id}`, { class: 'reply', rows: 1, placeholder: 'Reply…', 'aria-label': `Reply to ${where}` });
  const canResolve = t.status !== 'resolved';
  const reply = (resolve: boolean) => {
    if (!send(area, { type: 'reply', id: t.id, resolve })) return;
    const done = () => threadOf(t.id)?.comments.length !== t.comments.length;
    if (resolve) focusAfter(t, done);
    else focusNext(`reply:${t.id}`, false, done);
  };
  area.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      reply(canResolve && event.shiftKey);
    }
  });
  const resolveButton = canResolve ? button('Reply and resolve', 'secondary', () => reply(true), 'check', `reply-resolve:${t.id}`) : null;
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
        formatBar(area),
        h('span', { class: 'hint' }, keys(MAC ? '⌘' : 'Ctrl', 'Enter'), ' to send'),
        resolveButton,
        button('Reply', 'primary', () => reply(false)),
      ),
    ),
  );
}

// Adds a draft to the general comment box, at the 'start' or 'end' of what is typed there, and focuses it
function addToComposer(text: string, at: 'start' | 'end'): void {
  const area = app.querySelector<HTMLTextAreaElement>('textarea[data-key="new"]');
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

function composer(): HTMLElement {
  return part('composer', 0, () => {
    const area = textarea('new', { rows: 3, placeholder: 'Leave a general comment for the agent…', 'aria-label': 'General comment for the agent' });
    const comment = () => send(area, { type: 'comment' });
    onSubmit(area, comment);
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
          formatBar(area),
          h('span', { class: 'hint' }, keys(MAC ? '⌘' : 'Ctrl', 'Enter'), ' to send'),
          button('Comment', 'primary', comment),
        ),
      ),
    );
  });
}
