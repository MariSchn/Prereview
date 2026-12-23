import './stubVscode';
import { removeDir, tempDir } from './temp';
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { test } from 'node:test';
import * as fake from './fakeVscode';
import { CommentsController, ReviewComment, WalkthroughNotes } from '../comments';
import { Controller } from '../controller';
import { git } from '../git';
import { Review, createReview } from '../review';
import { stopKeys, steps } from '../walkthrough';

test('a review change redraws only the threads it changed, and an edit survives new replies', async () => {
  const root = tempDir();
  try {
    await git(root, ['init', '-q', '-b', 'main']);
    await git(root, ['config', 'user.email', 't@t']);
    await git(root, ['config', 'user.name', 't']);
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\n');
    await git(root, ['add', '.']);
    await git(root, ['commit', '-qm', 'base']);
    fs.mkdirSync(path.join(root, '.prereview'));
    fs.writeFileSync(path.join(root, '.prereview', '.gitignore'), '*\n');
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\nthree\n');
    const review = await Review.open(root, 'main', null, new fake.Memento());
    await review.addThread({ file: 'a.ts', startLine: 1, endLine: 1 }, 'first, like `a.ts:2`');
    await review.addThread({ file: 'a.ts', startLine: 2, endLine: 2 }, 'second');
    const controller = new CommentsController(fake.Uri.file('/media') as any);
    controller.setReview(review);
    const [one, two] = fake.commentThreads.slice(-2);
    const before = [one.commentUpdates, two.commentUpdates];
    await review.reply(review.data.threads[0].id, 'more');
    controller.render();
    controller.render();
    assert.deepStrictEqual([one.commentUpdates, two.commentUpdates], [before[0] + 1, before[1]]);

    const editing: ReviewComment = one.comments[0];
    const body = () => (editing.body as { value: string }).value;
    assert.match(body(), /command:prereview\.openPath/);
    controller.editComment(editing);
    // The edit box gets the comment as written, without the link added to the mention
    assert.strictEqual(body(), 'first, like `a.ts:2`');
    const data = JSON.parse(fs.readFileSync(review.filePath, 'utf8'));
    data.threads[0].comments.push({ author: 'agent', body: 'answer' });
    fs.writeFileSync(review.filePath, JSON.stringify(data));
    await review.refresh();
    controller.render();
    assert.strictEqual(one.comments[0], editing);
    assert.strictEqual(editing.mode, fake.CommentMode.Editing);
    assert.deepStrictEqual(one.comments.map((c: ReviewComment) => c.source.body), ['first, like `a.ts:2`', 'more', 'answer']);
    controller.cancelEdit(editing);
    assert.strictEqual(one.comments[0].mode, fake.CommentMode.Preview);
    // Saving an edit without changing anything still leaves edit mode
    const unchanged: ReviewComment = one.comments[0];
    controller.editComment(unchanged);
    await controller.saveComment(unchanged);
    assert.strictEqual(one.comments[0].mode, fake.CommentMode.Preview);
    // One that can't be saved is edited again with what was typed, as a comment VS Code opens another edit box for
    const failing: ReviewComment = one.comments[0];
    controller.editComment(failing);
    failing.body = new fake.MarkdownString('typed') as any;
    const file = fs.readFileSync(review.filePath, 'utf8');
    fs.writeFileSync(review.filePath, '{');
    await assert.rejects(controller.saveComment(failing), /so the change was not saved/);
    const again: ReviewComment = one.comments[0];
    assert.notStrictEqual(again, failing);
    assert.deepStrictEqual([again.mode, (again.body as { value: string }).value], [fake.CommentMode.Editing, 'typed']);
    fs.writeFileSync(review.filePath, file);
    await controller.saveComment(again);
    assert.deepStrictEqual([one.comments[0].mode, review.data.threads[0].comments[0].body], [fake.CommentMode.Preview, 'typed']);
    // A comment that can't be saved fails, as VS Code then keeps the box and what is typed in it
    const draft = (uri: unknown) => ({ thread: { uri, range: undefined, dispose: () => assert.fail('the box was closed') }, text: 'lost?' }) as any;
    await assert.rejects(controller.createThread(draft(fake.Uri.file(path.join(root, 'gone.ts')))), /isn't in the review any more/);
    await assert.rejects(controller.reply(draft(fake.Uri.file(path.join(root, 'a.ts')))), /isn't in the review any more/);
    controller.dispose();
    review.dispose();
    await review.idle();
  } finally {
    removeDir(root);
  }
});

test('offers comments on a changed file while its review diff is on show, and sets them again only when review diff tabs change', async () => {
  const root = tempDir();
  try {
    await git(root, ['init', '-q', '-b', 'main']);
    await git(root, ['config', 'user.email', 't@t']);
    await git(root, ['config', 'user.name', 't']);
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\n');
    await git(root, ['add', '.']);
    await git(root, ['commit', '-qm', 'base']);
    fs.mkdirSync(path.join(root, '.prereview'));
    fs.writeFileSync(path.join(root, '.prereview', '.gitignore'), '*\n');
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\n');
    const review = await Review.open(root, 'main', null, new fake.Memento());
    const controller = new CommentsController(fake.Uri.file('/media') as any);
    controller.setReview(review);
    const comments = fake.commentControllers[fake.commentControllers.length - 1];
    const [base, head] = review.diffUris(review.files[0]);
    const offered = () => !!comments.commentingRangeProvider.provideCommentingRanges({ uri: head, lineCount: 2 });
    let updates = comments.rangeUpdates;
    assert.strictEqual(offered(), false);

    fake.showTabs(new fake.TabInputTextDiff(base as any, head as any));
    fake.showEditors(base as any, head as any);
    assert.strictEqual(comments.rangeUpdates, ++updates);
    assert.strictEqual(offered(), true);
    // Setting the ranges rebuilds the comment widgets, whose text boxes are editors: that must not set them again
    fake.showEditors(base as any, head as any, fake.Uri.from({ scheme: 'comment', path: '/commentinput-1.md' }));
    fake.showTabs(new fake.TabInputTextDiff(base as any, head as any));
    assert.strictEqual(comments.rangeUpdates, updates);
    // In a diff of several files, whose tab doesn't tell the files, comments go where its editors show a review diff
    fake.showTabs({});
    assert.strictEqual(comments.rangeUpdates, ++updates);
    assert.strictEqual(offered(), true);
    fake.showEditors();
    assert.strictEqual(offered(), false);

    fake.showTabs();
    assert.strictEqual(comments.rangeUpdates, updates);
    controller.dispose();
    review.dispose();
    await review.idle();
  } finally {
    removeDir(root);
  }
});

test("the tour's notes sit above their code without a reply box, link mentions to the tour, and are made anew when the stop changes", async () => {
  const root = tempDir();
  try {
    await git(root, ['init', '-q', '-b', 'main']);
    await git(root, ['config', 'user.email', 't@t']);
    await git(root, ['config', 'user.name', 't']);
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\n');
    await git(root, ['add', '.']);
    await git(root, ['commit', '-qm', 'base']);
    fs.mkdirSync(path.join(root, '.prereview'));
    fs.writeFileSync(path.join(root, '.prereview', '.gitignore'), '*\n');
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\nthree\n');
    fs.writeFileSync(path.join(root, 'new.ts'), 'x\n');
    const review = await Review.open(root, 'main', null, new fake.Memento());
    const data = JSON.parse(fs.readFileSync(review.filePath, 'utf8'));
    const code = [{ file: 'a.ts', startLine: 3, endLine: 3, note: 'Adds three, used in `new.ts:1`' }, { file: 'new.ts', values: { x: 'x', count: 3 } }];
    fs.writeFileSync(
      review.filePath,
      JSON.stringify({ ...data, walkthrough: { steps: [{ id: 'c', title: 'Count', body: 'Counts to three.', attention: 'Off by one?', recorded: 'a.ts:3', code }] } }),
    );
    await review.refresh();
    const [step] = await review.progress.tourSteps();
    const notes = new WalkthroughNotes(fake.Uri.file('/media') as any);
    const before = fake.commentThreads.length;
    notes.show(review, step, 1, step.stops[0].key);
    const [three, added]: any[] = fake.commentThreads.slice(before);
    assert.deepStrictEqual([three.range?.start.line, added.range], [1, undefined]);
    assert.deepStrictEqual([three.canReply, three.label, three.collapsibleState, added.collapsibleState], [false, 'Step 1 of 1 · Count', fake.CommentThreadCollapsibleState.Expanded, fake.CommentThreadCollapsibleState.Collapsed]);
    // Next and Previous Stop show only on the current stop's note
    assert.deepStrictEqual([three.contextValue, added.contextValue], ['current', undefined]);
    const [agent] = three.comments;
    assert.strictEqual(agent.label, '1 of 2');
    assert.match(agent.body.value, /^Counts to three\.\n\nHere: Adds three, used in \[`new\.ts:1`\]\(command:prereview\.openNoteLink\?.*\)\n\nLook closely: Off by one\?$/);
    assert.deepStrictEqual(agent.body.isTrusted, { enabledCommands: ['prereview.openNoteLink'] });
    assert.match(added.comments[0].body.value, /^Here: \[`new\.ts`\]\(command:[^)]*\)\n\nRecorded in a run of \[`a\.ts:3`\]\(command:[^)]*\):\n\n- `x`: `x`\n- `count`: `3`$/);
    // Shown again unchanged, the notes stay; at another stop, they are made anew with that one open
    notes.show(review, step, 1, step.stops[0].key);
    assert.strictEqual(fake.commentThreads.length, before + 2);
    notes.show(review, step, 1, step.stops[1].key);
    const [, next]: any[] = fake.commentThreads.slice(before + 2);
    assert.deepStrictEqual([three.disposed, added.disposed, next.collapsibleState], [true, true, fake.CommentThreadCollapsibleState.Expanded]);
    notes.dispose();
    review.dispose();
    await review.idle();
  } finally {
    removeDir(root);
  }
});

test("hints in a review diff name each entry's step, and the changes no step claims, except where the tour shows notes", async () => {
  const root = tempDir();
  const numbered = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  try {
    await git(root, ['init', '-q', '-b', 'main']);
    await git(root, ['config', 'user.email', 't@t']);
    await git(root, ['config', 'user.name', 't']);
    fs.writeFileSync(path.join(root, 'a.ts'), numbered.join('\n') + '\n');
    await git(root, ['add', '.']);
    await git(root, ['commit', '-qm', 'base']);
    fs.mkdirSync(path.join(root, '.prereview'));
    fs.writeFileSync(path.join(root, '.prereview', '.gitignore'), '*\n');
    fs.writeFileSync(path.join(root, 'a.ts'), numbered.map((l, i) => (i === 2 || i === 14 ? l.toUpperCase() : l)).join('\n') + '\n');
    const review = await Review.open(root, 'main', null, new fake.Memento());
    const data = JSON.parse(fs.readFileSync(review.filePath, 'utf8'));
    fs.writeFileSync(review.filePath, JSON.stringify({ ...data, walkthrough: { steps: [{ id: 'one', title: 'One', code: [{ file: 'a.ts', startLine: 3, endLine: 3, note: 'Shouts' }] }] } }));
    await review.refresh();
    for (let i = 0; i < 100 && !review.progress.coverage(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    const controller = new CommentsController(fake.Uri.file('/media') as any);
    controller.setReview(review);
    // The file on disk shows hints only while its review diff is on show
    fake.showEditors(review.headUri('a.ts'));
    const hints = (editor: any) =>
      [...editor.decorations].flatMap(([type, list]: [any, any[]]) =>
        type.options.after?.color.id === 'prereview.walkthroughHintForeground' ? list.map((d) => [d.range.start.line + 1, d.renderOptions.after.contentText]) : [],
      );
    assert.deepStrictEqual(hints(fake.window.visibleTextEditors[0]), []);
    fake.showEditors(review.baseUri('a.ts'), review.headUri('a.ts'));
    const [base, head] = fake.window.visibleTextEditors;
    assert.deepStrictEqual([hints(base), hints(head)], [[], [[3, 'Step 1 · One: Shouts'], [15, 'Not in the walkthrough']]]);
    // Where the tour shows a note there's no hint
    controller.showTourStops(new Set([JSON.stringify(['a.ts', 3])]));
    assert.deepStrictEqual(hints(head), [[15, 'Not in the walkthrough']]);
    controller.showTourStops(new Set([JSON.stringify(['a.ts', 15])]));
    assert.deepStrictEqual(hints(head), [[3, 'Step 1 · One: Shouts']]);
    controller.dispose();
    fake.showEditors();
    review.dispose();
    await review.idle();
  } finally {
    removeDir(root);
  }
});

test('VS Code is only told about context keys whose value changed', async () => {
  const root = tempDir();
  try {
    await git(root, ['init', '-q', '-b', 'main']);
    await git(root, ['config', 'user.email', 't@t']);
    await git(root, ['config', 'user.name', 't']);
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\n');
    await git(root, ['add', '.']);
    await git(root, ['commit', '-qm', 'base']);
    fs.mkdirSync(path.join(root, '.prereview'));
    fs.writeFileSync(path.join(root, '.prereview', '.gitignore'), '*\n');
    fs.writeFileSync(path.join(root, 'a.ts'), 'two\n');
    fake.workspace.workspaceFolders = [{ uri: fake.Uri.file(root) }];
    const state = new fake.Memento();
    const filePath = await createReview(root, 'main', null, state);
    const sent: [string, unknown][] = [];
    const listener = fake.commands.registerCommand('setContext', (key: string, value: unknown) => sent.push([key, value]));
    const controller = new Controller({ workspaceState: state, extensionUri: fake.Uri.file(root) } as any);
    await controller.restored;
    const review = (await controller.open(filePath))!;
    await review.idle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(sent.some(([key, value]) => key === 'prereview.active' && value === true));
    sent.length = 0;
    // A general comment changes no context key; a viewed tick changes the ones about viewed files
    await review.addThread({}, 'general');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepStrictEqual(sent.slice(), []);
    await review.setViewed(review.files, true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(sent.length > 0);
    assert.ok(sent.every(([key]) => /viewed|Viewed|Updated|updated|canUndo/.test(key)), JSON.stringify(sent));
    listener.dispose();
    controller.dispose();
    await review.idle();
  } finally {
    fake.workspace.workspaceFolders = undefined;
    removeDir(root);
  }
});

test('grouped by step, the tour selects its file under the current step, also when the next stop is in the same diff', async () => {
  const root = tempDir();
  const numbered = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  try {
    await git(root, ['init', '-q', '-b', 'main']);
    await git(root, ['config', 'user.email', 't@t']);
    await git(root, ['config', 'user.name', 't']);
    fs.writeFileSync(path.join(root, 'a.ts'), numbered.join('\n') + '\n');
    await git(root, ['add', '.']);
    await git(root, ['commit', '-qm', 'base']);
    fs.mkdirSync(path.join(root, '.prereview'));
    fs.writeFileSync(path.join(root, '.prereview', '.gitignore'), '*\n');
    fs.writeFileSync(path.join(root, 'a.ts'), numbered.map((l, i) => ([2, 9, 17].includes(i) ? l.toUpperCase() : l)).join('\n') + '\n');
    fake.workspace.workspaceFolders = [{ uri: fake.Uri.file(root) }];
    const state = new fake.Memento();
    const filePath = await createReview(root, 'main', null, state);
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const walkthrough = { steps: [{ id: 'one', title: 'One', code: ['a.ts:3'] }, { id: 'two', title: 'Two', code: ['a.ts:10'] }] };
    fs.writeFileSync(filePath, JSON.stringify({ ...data, walkthrough }));
    const contexts: Record<string, unknown> = {};
    const listeners = [
      fake.commands.registerCommand('setContext', (key: string, value: unknown) => (contexts[key] = value)),
      fake.commands.registerCommand('vscode.diff', () => undefined),
    ];
    let controller = new Controller({ workspaceState: state, extensionUri: fake.Uri.file(root) } as any);
    await controller.restored;
    const review = (await controller.open(filePath))!;
    for (let i = 0; i < 100 && !review.progress.coverage(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    const { tree, files } = controller as any;
    const revealed: string[] = [];
    tree.visible = true;
    tree.reveal = async (node: any) => {
      while (files.getParent(node)) node = files.getParent(node);
      revealed.push(node.name);
    };
    await fake.commands.executeCommand('prereview.groupByStep');
    assert.deepStrictEqual([contexts['prereview.grouping'], files.grouping], ['step', 'step']);
    // Each stop is in the diff already open, so only the tour moving on reveals its file
    await fake.commands.executeCommand('prereview.continueWalkthrough');
    await fake.commands.executeCommand('prereview.nextStop');
    await fake.commands.executeCommand('prereview.nextStop');
    assert.deepStrictEqual(revealed, ['Step 1 · One', 'Step 2 · Two', 'Not in the walkthrough']);
    controller.dispose();
    await review.idle();
    // The grouping is kept for the workspace
    controller = new Controller({ workspaceState: state, extensionUri: fake.Uri.file(root) } as any);
    await controller.restored;
    assert.strictEqual((controller as any).files.grouping, 'step');
    const reopened = (controller as any).review;
    controller.dispose();
    await reopened?.idle();
    for (const listener of listeners) listener.dispose();
  } finally {
    fake.workspace.workspaceFolders = undefined;
    removeDir(root);
  }
});

test('V on a stop walks the tour: a step is reviewed once each of its stops was visited, then come the changes no step claims', async () => {
  const root = tempDir();
  const numbered = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  const write = (file: string, lines: string[]) => fs.writeFileSync(path.join(root, file), lines.join('\n') + '\n');
  try {
    await git(root, ['init', '-q', '-b', 'main']);
    await git(root, ['config', 'user.email', 't@t']);
    await git(root, ['config', 'user.name', 't']);
    for (const file of ['a.ts', 'b.ts', 'promo.ts']) write(file, numbered);
    await git(root, ['add', '.']);
    await git(root, ['commit', '-qm', 'base']);
    fs.mkdirSync(path.join(root, '.prereview'));
    fs.writeFileSync(path.join(root, '.prereview', '.gitignore'), '*\n');
    for (const file of ['a.ts', 'b.ts', 'promo.ts']) write(file, numbered.map((l, i) => (i === 2 || (file !== 'promo.ts' && i === 14) ? l.toUpperCase() : l)));
    fake.workspace.workspaceFolders = [{ uri: fake.Uri.file(root) }];
    const state = new fake.Memento();
    const filePath = await createReview(root, 'main', null, state);
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const walkthrough = { steps: [{ id: 'one', title: 'One', code: ['a.ts:3', 'b.ts'] }, { id: 'two', title: 'Two', code: ['a.ts:15'] }] };
    fs.writeFileSync(filePath, JSON.stringify({ ...data, walkthrough }));
    const contexts: Record<string, unknown> = {};
    const opened: string[] = [];
    const listeners = [
      fake.commands.registerCommand('setContext', (key: string, value: unknown) => (contexts[key] = value)),
      fake.commands.registerCommand('vscode.diff', (_left: unknown, right: fake.Uri, _title: string, options: { selection: fake.Range }) =>
        opened.push(`${path.basename(right.path)}:${options.selection.start.line + 1}`),
      ),
    ];
    const controller = new Controller({ workspaceState: state, extensionUri: fake.Uri.file(root) } as any);
    await controller.restored;
    const review = (await controller.open(filePath))!;
    for (let i = 0; i < 100 && !review.progress.coverage(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    const step = (id: string) => steps(review.data).find((s) => s.id === id)!;
    const viewed = () => review.files.filter((f) => review.viewState(f) === 'viewed').map((f) => f.path);
    const run = (command: string) => fake.commands.executeCommand(`prereview.${command}`);
    const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

    await run('continueWalkthrough');
    await settled();
    assert.deepStrictEqual(opened, ['a.ts:3']);
    assert.ok((contexts['prereview.inStep'] as string[]).includes(review.diffUris(review.files[0])[1].toString()));
    const notes = fake.commentThreads.filter((t) => !t.disposed && t.label === 'Step 1 of 2 · One');
    assert.deepStrictEqual(notes.map((t) => [t.range?.start.line, t.collapsibleState]), [[1, fake.CommentThreadCollapsibleState.Expanded], [1, fake.CommentThreadCollapsibleState.Collapsed]]);
    // Skipping the first stop, V at the step's last one goes back to it
    await (controller as any).openStopByKey(stopKeys(step('one'))[1], 'b.ts');
    // The agent rewriting the current entry's note keeps it the current stop
    fs.writeFileSync(filePath, JSON.stringify({ ...data, walkthrough: { steps: [{ ...walkthrough.steps[0], code: ['a.ts:3', { file: 'b.ts', note: 'Clarified' }] }, walkthrough.steps[1]] } }));
    await review.refresh();
    await settled();
    assert.strictEqual(fake.commentThreads.filter((t) => !t.disposed && t.label === 'Step 1 of 2 · One').length, 2);
    await run('nextStop');
    assert.deepStrictEqual(opened.slice(1), ['b.ts:3', 'a.ts:3']);
    assert.strictEqual(review.progress.stepState(step('one')), 'unreviewed');
    await run('nextStop');
    await run('nextStop');
    // Visited throughout, step one is reviewed and ticks b.ts, which no other step has changes in, and step two is next
    assert.deepStrictEqual([review.progress.stepState(step('one')), viewed(), opened.slice(3)], ['reviewed', ['b.ts'], ['b.ts:3', 'a.ts:15']]);
    await run('nextStop');
    assert.deepStrictEqual([viewed(), opened.at(-1)], [['a.ts', 'b.ts'], 'promo.ts:3']);
    await run('nextStop');
    assert.deepStrictEqual(viewed(), ['a.ts', 'b.ts', 'promo.ts']);
    // Undo takes back finishing the changes no step claims at once: its visits and the ticks
    await review.undo();
    assert.deepStrictEqual([viewed(), (await review.progress.tourSteps()).find((t) => !t.step)?.reviewed], [['a.ts', 'b.ts'], false]);
    // Opening a file from Changed Files leaves the tour
    await run('openDiff');
    await settled();
    assert.deepStrictEqual([contexts['prereview.inStep'], fake.commentThreads.filter((t) => !t.disposed && t.label?.startsWith('Step')).length], [[], 0]);
    // A change shown on the step's card opens its entry's stop at the change's line, the entry itself at the stop's
    await (controller as any).openStopByKey(stopKeys(step('one'))[1], 'b.ts', undefined, 15);
    await (controller as any).openStopByKey(stopKeys(step('one'))[1], 'b.ts');
    assert.deepStrictEqual(opened.slice(-2), ['b.ts:15', 'b.ts:3']);
    for (const listener of listeners) listener.dispose();
    controller.dispose();
  } finally {
    fake.workspace.workspaceFolders = undefined;
    removeDir(root);
  }
});
