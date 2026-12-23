import './stubVscode';
import { removeDir, tempDir } from './temp';
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { test } from 'node:test';
import * as fake from './fakeVscode';
import { Controller } from '../controller';
import * as gitModule from '../git';
import { git } from '../git';
import { REVIEWER } from '../model';
import { createReview } from '../review';
import { Page } from './page';

// VS Code renders comments; this stands in for its Markdown, with code blocks, inline code, and HTML as written
let rendered = 0;
fake.commands.registerCommand('markdown.api.render', (text: string) => {
  rendered++;
  return text.startsWith('```') ? `<pre><code>${text.replace(/^```.*\n|```$/g, '')}</code></pre>` : `<p>${text.replace(/`([^`]+)`/g, '<code>$1</code>')}</p>`;
});

// The language features stand in too: each file is one function, and the one in a `main.ts` calls the one in `b.ts`
const whole = new fake.Range(0, 0, 999, 0);
const f = (uri: fake.Uri) => ({ name: path.parse(uri.fsPath).name, uri, range: whole, selectionRange: whole, children: [] });
fake.commands.registerCommand('vscode.executeDocumentSymbolProvider', (uri: fake.Uri) => [f(uri)]);
fake.commands.registerCommand('vscode.prepareCallHierarchy', (uri: fake.Uri) => [f(uri)]);
fake.commands.registerCommand('vscode.provideIncomingCalls', ({ name, uri }: ReturnType<typeof f>) =>
  name === 'b' ? [{ from: f(fake.Uri.file(path.join(path.dirname(uri.fsPath), 'main.ts'))), fromRanges: [new fake.Range(0, 0, 0, 1)] }] : [],
);

// A working-tree review open in a controller, and the overview's page: `base` is committed, `now` is what the files
// are changed to, and `data` goes into the review file
async function open(base: Record<string, string>, now: Record<string, string>, data: object = {}) {
  // As VS Code gives it, with a small drive letter on Windows
  const root = fake.Uri.file(tempDir()).fsPath;
  const write = (files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
  };
  write(base);
  await git(root, ['init', '-q', '-b', 'main']);
  await git(root, ['config', 'user.email', 't@t']);
  await git(root, ['config', 'user.name', 't']);
  await git(root, ['add', '.']);
  await git(root, ['commit', '-qm', 'base']);
  write(now);
  const state = new fake.Memento();
  const filePath = await createReview(root, 'main', null, state);
  const onDisk = () => JSON.parse(fs.readFileSync(filePath, 'utf8'));
  fs.writeFileSync(filePath, JSON.stringify({ ...onDisk(), ...data }));
  fake.workspace.workspaceFolders = [{ uri: fake.Uri.file(root) }];
  const controller = new Controller({ workspaceState: state, extensionUri: fake.Uri.file(path.join(__dirname, '..', '..')) } as any);
  await controller.restored;
  const review = (await controller.open(filePath, root))!;
  await fake.commands.executeCommand('prereview.openOverview');
  const page = new Page(fake.window.panels.at(-1)!);
  await page.until(() => !!page.document.querySelector('.title'));
  const opened: { command: string; args: any[] }[] = [];
  const recorded = ['vscode.diff', 'vscode.changes'].map((command) => fake.commands.registerCommand(command, (...args) => void opened.push({ command, args })));
  return {
    root,
    write,
    state,
    review,
    controller,
    page,
    onDisk,
    // The diffs opened from the page
    opened,
    close: async () => {
      page.close();
      controller.dispose();
      await review.idle();
      for (const command of recorded) command.dispose();
      fake.workspace.workspaceFolders = undefined;
      removeDir(root);
    },
  };
}

const lines = (...l: string[]) => l.join('\n') + '\n';

test('the overview groups threads by whose turn it is, and what you do there goes to the review file', async () => {
  const o = await open({ 'a.ts': lines('one', 'two', 'three') }, { 'a.ts': lines('one', 'two', 'three', 'four') }, {
    title: 'Count further',
    description: 'Counts to **four**.',
    threads: [
      { id: 't1', file: 'a.ts', startLine: 2, endLine: 2, snippet: 'two', comments: [{ id: 'c1', author: 'agent', body: 'See `a.ts:4` and `b.ts`' }] },
      { id: 't2', comments: [{ id: 'c1', author: REVIEWER, body: 'nit: why four?' }] },
      { id: 't3', resolved: true, comments: [{ id: 'c1', author: 'agent', body: 'Done' }, { author: 'agent' }] },
      { id: 't4', file: 'a.ts', startLine: 3, endLine: 3, snippet: 'gone', comments: [{ id: 'c1', author: 'agent', body: 'Old' }] },
    ],
  });
  try {
    const { page } = o;
    assert.deepStrictEqual(page.texts('.title'), ['Count further']);
    assert.deepStrictEqual(page.texts('.tab-summary'), ['1 of 4 resolved', 'Ask the agent', '0 of 1 viewed', 'Nothing reported yet']);
    assert.deepStrictEqual(page.texts('.group-head').map((t) => t.replace(/\s+/g, ' ')), ['Awaiting you2', 'Awaiting agent1', 'Resolved1']);
    assert.deepStrictEqual(page.texts('.thread[data-id="t1"] .line.focus'), ['2two']);
    assert.deepStrictEqual([page.texts('.thread[data-id="t2"] .comment-kind'), page.texts('.thread[data-id="t4"] .outdated')], [['Nit'], ['Outdated']]);
    assert.deepStrictEqual(page.texts('.thread .unreadable .muted'), ["1 comment in this thread can't be read."]);
    // Only a changed file is linked
    assert.deepStrictEqual(page.texts('.mention'), ['a.ts:4']);
    page.click('a.ts:4');
    await page.until(() => o.opened.length === 1);
    assert.strictEqual(o.opened[0].args[3].selection.start.line, 3);

    page.type('.thread[data-id="t1"] textarea', 'Thanks');
    page.click('Reply', '.thread[data-id="t1"]');
    await page.until(() => page.texts('.group-head .count').join() === '1,2,1');
    assert.deepStrictEqual(o.onDisk().threads[0].comments.map((c: any) => [c.author, c.body]), [['agent', 'See `a.ts:4` and `b.ts`'], [REVIEWER, 'Thanks']]);
    assert.strictEqual(page.find('.thread[data-id="t1"] textarea').value, '');

    // The focus goes on to the next thread, and Cmd/Ctrl+Z takes the resolve back
    page.button('Resolve', '.thread[data-id="t1"]').focus();
    page.click('Resolve', '.thread[data-id="t1"]');
    assert.strictEqual(page.texts('.group-head .count').join(), '1,1,2');
    await page.handled();
    assert.strictEqual(o.onDisk().threads[0].resolved, true);
    assert.strictEqual(page.document.activeElement.dataset.key, 'resolve:t2');
    page.key('z', { ctrlKey: true, metaKey: true });
    page.key('z', { ctrlKey: true });
    await page.until(() => page.texts('.group-head .count').join() === '1,2,1');
    assert.strictEqual(o.onDisk().threads[0].resolved, false);

    page.click('Edit', '.thread[data-id="t2"]');
    assert.strictEqual(page.document.activeElement.value, 'nit: why four?');
    page.type('.editor textarea', 'Why four?');
    page.click('Save');
    await page.until(() => page.texts('.thread[data-id="t2"] .markdown').join() === 'Why four?');
    page.click('Edit', '.thread[data-id="t2"]');
    page.type('.editor textarea', 'Never mind');
    page.key('Escape');
    assert.deepStrictEqual([page.texts('.thread[data-id="t2"] .markdown'), o.onDisk().threads[1].comments[0].body], [['Why four?'], 'Why four?']);

    page.type('.new-comment textarea', 'Looks good');
    page.key('Enter', { ctrlKey: true });
    await page.until(() => page.document.querySelectorAll('.thread').length === 5);
    assert.deepStrictEqual([o.onDisk().threads[4].comments[0].body, page.find('.new-comment textarea').value], ['Looks good', '']);

    fake.answers.push('Delete');
    page.click('Delete', '.thread[data-id="t2"]');
    await page.until(() => page.document.querySelectorAll('.thread').length === 4);
    assert.ok(!o.onDisk().threads.some((t: any) => t.id === 't2'));
  } finally {
    await o.close();
  }
});

test('what is typed stays in its box until it is saved, and is there to send again when that fails', async () => {
  const o = await open({ 'a.ts': lines('one') }, { 'a.ts': lines('two') }, { threads: [{ id: 't1', comments: [{ id: 'c1', author: REVIEWER, body: 'Why?' }] }] });
  try {
    const { page, review } = o;
    const file = fs.readFileSync(review.filePath, 'utf8');
    const send = async (selector: string, name: string, within: string) => {
      page.click(name, within);
      const box = page.find(selector);
      assert.strictEqual(box.readOnly, true);
      // Sent once, however often it is clicked meanwhile
      const sent = page.sent.length;
      page.click(name, within);
      assert.deepStrictEqual([page.sent.length, box.value], [sent, 'Typed']);
      await page.until(() => !page.document.querySelector('textarea[readonly]'));
    };
    page.click('Edit', '.thread');
    for (const [selector, name, within] of [
      ['.new-comment textarea', 'Comment', '.new-comment'],
      ['.reply-box textarea', 'Reply', '.thread'],
      ['.editor textarea', 'Save', '.thread'],
    ]) {
      fake.warnings.length = 0;
      page.type(selector, 'Typed');
      fs.writeFileSync(review.filePath, '{');
      await send(selector, name, within);
      assert.deepStrictEqual([page.find(selector).value, fake.warnings.length], ['Typed', 1]);
      assert.match(fake.warnings[0], /so the change was not saved/);
      fs.writeFileSync(review.filePath, file);
      await review.refresh();
      page.click(name, within);
      await page.until(() => !page.document.querySelector('textarea[readonly]'));
      assert.notStrictEqual(page.document.querySelector(selector)?.value, 'Typed');
    }
    assert.deepStrictEqual(o.onDisk().threads.map((t: any) => t.comments.map((c: any) => c.body)), [['Typed']]);
    // VS Code's own comment boxes keep their text only when the command fails too
    fake.warnings.length = 0;
    await assert.rejects(async () => fake.commands.executeCommand('prereview.reply', { thread: {}, text: 'Typed' }));
    assert.strictEqual(fake.warnings.length, 1);
  } finally {
    await o.close();
  }
});

test("an agent's text can't put scripts, styles, forms or handlers on the page", async () => {
  const body = '<img src="x" onerror="alert(1)" style="color:red" id="app" class="hljs-tag topbar" data-key="new"><script>alert(1)</script><a href=" java\nscript:alert(1)">a</a><form><button>Approve plan</button></form>';
  const o = await open({ 'a.ts': lines('one') }, { 'a.ts': lines('two') }, { threads: [{ id: 't1', comments: [{ author: 'agent', body }] }] });
  try {
    assert.strictEqual(o.page.find('.comment .markdown').innerHTML, '<p><img src="x" class="hljs-tag"><a>a</a></p><p></p>');
  } finally {
    await o.close();
  }
});

test('over a stalled connection the page shows clicks at once, and the extension then handles them in order', async () => {
  const comment = (author: string) => ({ id: 'c1', author, body: 'Why?' });
  const o = await open({ 'a.ts': lines('one'), 'b.ts': lines('one') }, { 'a.ts': lines('two'), 'b.ts': lines('two') }, {
    threads: [{ id: 't1', comments: [comment('agent')] }, { id: 't2', comments: [comment(REVIEWER)] }],
    walkthrough: { steps: [{ id: 's1', title: 'One', code: ['a.ts'] }, { id: 's2', title: 'Two', code: ['b.ts'] }] },
  });
  try {
    const { page, review } = o;
    const shown = () => [page.texts('.group-head .count').join(), ...page.texts('.tab-summary').slice(0, 3)];
    // The callers come last
    await page.until(() => !!page.document.querySelector('.found'));
    assert.deepStrictEqual(shown(), ['1,1', '0 of 2 resolved', '0 of 2 reviewed', '0 of 2 viewed']);
    page.stall();
    page.click('Resolve', '.thread[data-id="t1"]');
    page.click('Resolve', '.thread[data-id="t2"]');
    page.find('details.group').open = true;
    page.click('Reopen', '.thread[data-id="t2"]');
    page.openTab('Files');
    page.click('Viewed: b.ts');
    page.openTab('Walkthrough');
    page.click('Mark reviewed');
    // Ticking its only file reviews the second step too, which only the extension works out
    assert.deepStrictEqual(shown(), ['1,1', '1 of 2 resolved', '1 of 2 reviewed', '1 of 2 viewed']);
    // What the agent does meanwhile doesn't take the clicks back
    const { threads, ...data } = o.onDisk();
    fs.writeFileSync(review.filePath, JSON.stringify({ ...data, threads: [...threads, { id: 't3', comments: [comment('agent')] }] }));
    await review.refresh();
    await page.until(() => page.states.at(-1).threads.length === 3);
    assert.deepStrictEqual([shown(), o.onDisk().threads.map((t: any) => !!t.resolved)], [['1,1,1', '1 of 3 resolved', '1 of 2 reviewed', '1 of 2 viewed'], [false, false, false]]);

    const sent = page.states.length;
    page.resume();
    await page.handled();
    assert.deepStrictEqual([shown(), o.onDisk().threads.map((t: any) => !!t.resolved)], [['1,1,1', '1 of 3 resolved', '2 of 2 reviewed', '2 of 2 viewed'], [true, false, false]]);
    // The page got the result of all five clicks at once
    assert.strictEqual(page.states.length, sent + 1);

    // An undo right after a click takes back that click, also when they arrive together
    page.openTab('Conversation');
    page.stall();
    page.click('Reopen', '.thread[data-id="t1"]');
    page.key('z', { ctrlKey: true, metaKey: true });
    page.key('z', { ctrlKey: true });
    page.resume();
    await page.handled();
    await page.until(() => page.states.at(-1).counts.resolved === 1);
    assert.deepStrictEqual([shown()[0], o.onDisk().threads[0].resolved], ['1,1,1', true]);

    // A click that can't be saved is taken back
    fake.warnings.length = 0;
    const file = fs.readFileSync(review.filePath, 'utf8');
    fs.writeFileSync(review.filePath, '{');
    page.click('Resolve', '.thread[data-id="t3"]');
    assert.strictEqual(shown()[0], '1,2');
    await page.handled();
    assert.deepStrictEqual([shown()[0], fake.warnings.length], ['1,1,1', 1]);
    fs.writeFileSync(review.filePath, file);

    // An undo also takes back a resolve sent with a reply
    page.stall();
    page.click('Resolve', '.thread[data-id="t2"]');
    page.type('.thread[data-id="t3"] textarea', 'Because');
    page.click('Reply and resolve', '.thread[data-id="t3"]');
    page.document.activeElement.blur();
    page.key('z', { ctrlKey: true, metaKey: true });
    page.resume();
    await page.handled();
    await page.until(() => page.states.at(-1).threads[2].comments.length === 2);
    assert.deepStrictEqual(o.onDisk().threads.map((t: any) => !!t.resolved), [true, true, false]);
  } finally {
    await o.close();
  }
});

test('text that was rendered is not rendered again, also when updates overlap', async () => {
  const comments = ['One', 'Two', 'Three'].map((body, i) => ({ id: `c${i}`, author: 'agent', body }));
  const o = await open({ 'a.ts': lines('one') }, { 'a.ts': lines('two') }, { description: 'Four', threads: [{ id: 't1', comments }] });
  try {
    const { overview } = o.controller as any;
    const before = rendered;
    for (let i = 0; i < 2; i++) await Promise.all([overview.update(), overview.update(), overview.update()]);
    assert.strictEqual(rendered, before);
  } finally {
    await o.close();
  }
});

test('the review that was open and its overview come back while VS Code still looks for repositories', async () => {
  const o = await open({ 'a.ts': lines('one') }, { 'a.ts': lines('two') }, { checks: [{ name: 'Tests', command: 'npm test', result: 'passed' }] });
  const { getExtension } = fake.extensions;
  let found!: () => void;
  const looking = new Promise<void>((resolve) => (found = resolve));
  let controller: Controller | undefined;
  let page: Page | undefined;
  try {
    o.controller.dispose();
    (fake.extensions as any).getExtension = (id: string) => ({ activate: () => looking.then(() => getExtension(id)!.activate()) });
    controller = new Controller({ workspaceState: o.state, extensionUri: fake.Uri.file(path.join(__dirname, '..', '..')) } as any);
    const panel = new fake.WebviewPanel();
    await fake.serializers.at(-1)!.deserializeWebviewPanel(panel);
    assert.strictEqual(controller.review?.filePath, o.review.filePath);
    page = new Page(panel);
    await page.until(() => page!.texts('.file-link').length === 1);
    const { reviews } = controller as any;
    assert.deepStrictEqual(reviews.entries, []);
    found();
    await controller.restored;
    assert.deepStrictEqual(reviews.entries.map((e: any) => e.filePath), [o.review.filePath]);
  } finally {
    fake.extensions.getExtension = getExtension;
    page?.close();
    controller?.dispose();
    await controller?.review?.idle();
    await o.close();
  }
});

test('a suggestion shows as a diff and is applied from the overview', async () => {
  const o = await open({ 'a.ts': lines('one', 'two') }, { 'a.ts': lines('one', 'too') }, {
    threads: [{ id: 't1', file: 'a.ts', startLine: 2, endLine: 2, snippet: 'too', comments: [{ id: 'c1', author: REVIEWER, body: 'Typo\n```suggestion\ntwo\n```' }] }],
  });
  try {
    assert.deepStrictEqual(o.page.texts('.suggestion .line'), ['-too', '+two']);
    o.page.click('Apply suggestion');
    await o.page.until(() => o.page.texts('.group-head .count').join() === '1' && o.onDisk().threads[0].resolved);
    assert.strictEqual(fs.readFileSync(path.join(o.root, 'a.ts'), 'utf8'), lines('one', 'two'));
  } finally {
    await o.close();
  }
});

test('the file list opens and ticks files, and is one Tab stop the arrow keys move in', async () => {
  const o = await open({ 'src/a.ts': lines('one'), 'src/b.ts': lines('one') }, { 'src/a.ts': lines('two'), 'src/b.ts': lines('one', 'two'), 'c.ts': lines('new') });
  try {
    const { page } = o;
    // Without threads or a description, the files come first
    assert.strictEqual(page.tab, 'Files');
    assert.deepStrictEqual(page.texts('.file-link'), ['src/a.ts+1−1M', 'src/b.ts+1M', 'c.ts+1A']);
    assert.strictEqual(page.document.querySelectorAll('.file-list button[tabindex="0"]').length, 1);
    page.find('.file-list button[tabindex="0"]').focus();
    page.key('ArrowDown');
    assert.strictEqual(page.document.activeElement.dataset.key, 'file:src/b.ts');
    page.key('ArrowLeft');
    page.document.activeElement.click();
    assert.strictEqual(page.texts('.tab-summary')[2], '1 of 3 viewed');
    assert.strictEqual(page.document.activeElement.dataset.key, 'viewed:src/b.ts');
    await page.handled();
    page.key('End');
    page.key('ArrowRight');
    page.document.activeElement.click();
    await page.until(() => o.opened.length === 1);
    assert.strictEqual(o.opened[0].args[2], 'c.ts (main ↔ working tree)');

    o.write({ 'src/b.ts': lines('one', 'two', 'three') });
    await o.review.refresh();
    await page.until(() => page.texts('.since-viewed').length === 1);
    assert.deepStrictEqual(page.texts('.since-viewed'), ['1 file changed since you viewed itShow changes']);
    page.click('Open changes since viewed');
    page.find('.since-viewed').click();
    await page.until(() => o.opened.length === 3);
    assert.deepStrictEqual([o.opened[1].args[2], o.opened[2].command], ['b.ts (since viewed)', 'vscode.changes']);
    // The tabs move with the arrow keys too
    page.find('.tab[aria-selected="true"]').focus();
    page.key('Home');
    assert.deepStrictEqual([page.tab, page.texts('.panel:not([hidden]) strong')], ['Conversation', ['No comments yet']]);
  } finally {
    await o.close();
  }
});

test("the checks card runs what the agent reported and takes a failure to the comment box", async () => {
  const o = await open({ 'a.ts': lines('one') }, { 'a.ts': lines('two') }, {
    checks: [
      { name: 'Tests', command: 'npm test', result: 'passed', note: 'All of them' },
      { name: 'By hand', result: 'passed' },
      { name: 'Deploy', command: 'npm run deploy | tee', result: 'not run' },
      { nothing: true },
    ],
  });
  try {
    const { page } = o;
    page.openTab('Checks');
    assert.deepStrictEqual(page.texts('.check-name'), ['Tests', 'By hand', 'Deploy']);
    assert.deepStrictEqual(page.texts('.check-note'), ['“All of them”']);
    assert.deepStrictEqual(page.texts('.checks-section.unreadable .muted'), ["1 check in the review file can't be read."]);
    assert.match(page.texts('.check-detail').join(), /^Won't run: /);
    fake.answers.push('Run');
    page.click('Run', '.check');
    await page.until(() => fake.tasks.executed.length === 1);
    const [run] = fake.tasks.executed;
    fake.startTask(run, 101);
    await page.until(() => page.texts('.check.running .check-name').join() === 'Tests');
    fake.endTask(run, 1);
    await page.until(() => page.texts('.check.failing .check-name').join() === 'Tests');
    page.click('Send to agent', '.check');
    assert.strictEqual(page.tab, 'Conversation');
    assert.match(page.find('.new-comment textarea').value, /npm test/);
    page.openTab('Checks');
    page.click('Pin', '.check');
    await page.until(() => page.texts('.check button').includes('Unpin'));
    page.click('Unpin', '.check');
    await page.until(() => !page.texts('.check button').includes('Unpin'));
  } finally {
    await o.close();
  }
});

// A change with a picture of each kind, decisions, an unexplained change and coverage
const WALKTHROUGH = {
  walkthrough: {
    steps: [
      {
        id: 'add',
        title: 'Add',
        body: 'Adds in `a.ts:2`.',
        attention: 'Overflow?',
        code: [{ file: 'a.ts', startLine: 2, endLine: 2, note: 'The sum', values: { n: 2 } }, 'gone.ts'],
        recorded: 'a.ts:2',
        flow: {
          nodes: [{ id: 'user', label: 'User' }, { id: 'add', label: 'Add', code: 'a.ts:2' }, { id: 'old', label: 'Old', code: 'a.ts:1', removed: true }, { id: 'log', label: 'Log', added: true }],
          edges: [{ from: 'user', to: 'add', label: 'clicks' }, { from: 'add', to: 'add' }, { from: 'add', to: 'user' }, { from: 'user', to: 'old' }, { from: 'add', to: 'log' }, { from: 'user', to: 'log' }],
          cases: [{ label: 'Happy', nodes: ['user', 'add'] }],
        },
        sequence: {
          participants: [{ id: 'a', label: 'A', code: 'a.ts:2' }, { id: 'b', label: 'B' }],
          messages: [{ from: 'a', to: 'b', label: 'asks', code: 'a.ts:2' }, { from: 'b', to: 'a', label: 'answers', event: true }, { from: 'b', to: 'b' }],
          cases: [{ label: 'First', messages: [1] }],
        },
        table: {
          columns: ['Case', 'Now'],
          rows: [{ cells: ['Two', 'a.ts:2'], verdict: 'better', note: 'Was wrong' }, { cells: ['One'], verdict: 'same', test: 'a.ts:2' }],
        },
      },
      { id: 'rename', title: 'Rename', mechanical: true, renames: { foo: 'bar' }, code: ['b.ts'] },
      'not a step',
    ],
    decisions: [{ id: 'd1', title: 'Which one?', body: 'Either works.', code: 'a.ts:2', options: ['This', 'That'] }, { title: 'No options' }],
  },
  checks: [{ name: 'Tests', command: 'npm test', result: 'passed', coverage: 'lcov.info' }],
};

test('the walkthrough card opens steps, follows cases, shows notes and sends comments, questions and choices', async () => {
  const o = await open(
    { 'a.ts': lines('one', 'x', 'three'), 'b.ts': lines('const foo = 1;'), 'c.ts': lines('one'), '.gitignore': lines('lcov.info') },
    { 'a.ts': lines('one', 'two', 'three'), 'b.ts': lines('const bar = 1;'), 'c.ts': lines('two'), 'lcov.info': lines('SF:a.ts', 'DA:2,1', 'end_of_record', 'SF:c.ts', 'DA:1,0', 'end_of_record') },
    WALKTHROUGH,
  );
  try {
    const { page } = o;
    const step = (id: string) => `.step[data-step="${id}"]`;
    await page.until(() => page.texts('.tab-summary')[1] === '0 of 3 reviewed');
    page.openTab('Walkthrough');
    assert.deepStrictEqual(page.texts('.step-title'), ['Add', 'Rename']);
    assert.deepStrictEqual(page.texts('.unreadable .muted'), ["1 step in the walkthrough can't be read.", "1 decision in the walkthrough can't be read."]);
    assert.deepStrictEqual(page.texts('.step.open .step-title'), ['Add']);
    assert.deepStrictEqual(page.texts(`${step('add')} .entry .pill`), ['not found']);
    assert.deepStrictEqual(page.texts(`${step('add')} .entry-values`), ['n2']);
    assert.deepStrictEqual(page.texts('.uncovered .entry-link'), ['c.ts']);
    assert.deepStrictEqual(page.texts('.attention-row .markdown'), ['Overflow?']);
    await page.until(() => page.texts('.found .entry-note')[0] === 'main calls b · step 2');

    // The pictures: cases light what they go through, and the flow shows the code before, after or both
    page.click('Happy');
    assert.deepStrictEqual(page.texts('.flow-box.on .flow-label'), ['User', 'Add']);
    page.click('Before');
    assert.strictEqual(page.button('Before').getAttribute('aria-pressed'), 'true');
    assert.ok(!page.texts('.flow .visually-hidden li').some((t) => t.includes('Log')));
    page.click('First');
    assert.deepStrictEqual(page.texts('.sequence-message.on .sequence-number'), ['1.']);
    page.click('All', '.sequence');
    assert.deepStrictEqual(page.texts('.sequence-message.on'), []);
    page.click('Note on Two');
    assert.deepStrictEqual(page.texts('.row-note'), ['Was wrong']);
    assert.deepStrictEqual(page.texts('.table-tally'), ['1 better · 1 same · 1 without a test']);

    // The map of every change, by step or by what the tests ran
    assert.deepStrictEqual(page.texts('.change-map-head .muted'), ['3 changes · 1 in step 1 · 1 in no step']);
    page.find('.change-map-head').click();
    page.click('Tests', '.map-modes');
    assert.deepStrictEqual(page.texts('.change-map-head .muted'), ['Tests ran 1 of 2 changed lines of code · on older code']);
    assert.strictEqual(page.button('a.ts:2 · step 1 · tests ran its line').classList.contains('tested-all'), true);
    assert.deepStrictEqual(page.texts('.found .entry-link'), ['main.ts1', 'c.ts1']);
    page.find('.change-cell[tabindex="0"]').focus();
    page.key('End');
    page.key('ArrowLeft');
    assert.strictEqual(page.document.activeElement.title, 'c.ts:1 · in no step · no test ran its line');
    page.document.activeElement.click();
    await page.until(() => o.opened.length === 1);
    assert.strictEqual(o.opened[0].args[2], 'c.ts (main ↔ working tree)');

    // The list of steps is one Tab stop: right opens a step and goes through its entries, space marks it reviewed
    page.find('.step-head[tabindex="0"]').focus();
    page.key('ArrowDown');
    page.key('ArrowRight');
    assert.deepStrictEqual([page.texts('.step.open .step-title'), page.document.activeElement.dataset.key], [['Rename'], 'entry:rename:0']);
    assert.deepStrictEqual(page.texts(`${step('rename')} .step-head .pill`), ['Mechanical', 'Looks mechanical']);
    page.key('Home');
    page.key('ArrowDown');
    page.key(' ');
    assert.strictEqual(page.texts('.tab-summary')[1], '1 of 3 reviewed');
    // The extension adds the files that ticks
    await page.handled();
    assert.deepStrictEqual([o.review.progress.stepState(o.review.progress.placedSteps()[1]), page.texts('.tab-summary').slice(1, 3)], ['reviewed', ['1 of 3 reviewed', '1 of 3 viewed']]);
    page.click('Mark not reviewed');
    assert.strictEqual(page.texts('.tab-summary')[1], '0 of 3 reviewed');
    await page.handled();
    assert.deepStrictEqual(page.texts('.tab-summary').slice(1, 3), ['0 of 3 reviewed', '0 of 3 viewed']);

    page.type(`${step('rename')} .step-comment textarea`, 'Why bar?');
    page.click('Ask', step('rename'));
    await page.until(() => page.texts('.step-thread').length === 1);
    const [asked] = o.onDisk().threads;
    assert.deepStrictEqual([asked.step, asked.explain, asked.comments[0].body], ['rename', true, 'Why bar?']);
    assert.strictEqual(page.find(`${step('rename')} .step-comment textarea`).value, '');
    page.click('This', '.decision');
    await page.until(() => page.texts('.decisions .section-label')[0] === 'Decide1 of 1 decided');
    assert.deepStrictEqual([o.onDisk().threads[1].decision, o.onDisk().threads[1].file], ['d1', 'a.ts']);
    page.click('Go to thread', '.decision');
    assert.deepStrictEqual([page.tab, page.document.activeElement.dataset.key], ['Conversation', `reply:${o.onDisk().threads[1].id}`]);
    // A thread about a step leads back to it
    page.click('Step 2 · Rename');
    assert.strictEqual(page.document.activeElement.dataset.key, 'step:rename');

    page.click('Ask the agent to fix the walkthrough');
    assert.match(page.find('.new-comment textarea').value, /c\.ts:1/);
    page.openTab('Walkthrough');
    page.click('Continue walkthrough');
    await page.until(() => o.opened.length === 2);
    assert.strictEqual(o.opened[1].args[2], 'c.ts (main ↔ working tree)');
  } finally {
    await o.close();
  }
});

test('a plan is approved as it is on the page, and reopened after a question', async () => {
  const o = await open({ 'a.ts': lines('one') }, {}, { plan: 'draft', walkthrough: { steps: [{ id: 'a', title: 'Add two', code: ['a.ts:1', 'b.ts'] }] } });
  try {
    const { page } = o;
    assert.deepStrictEqual([page.texts('.tab[aria-selected="true"]'), page.texts('.entry .pill')], [['PlanDraft · 1 step'], ['new file']]);
    page.click('Approve plan');
    await page.until(() => page.texts('.plan-phase').join() === 'Approved');
    assert.strictEqual(o.onDisk().plan, 'approved');
    assert.match(page.texts('.plan-row').join(), /^You approved it just now\./);
    o.write({ 'a.ts': lines('two') });
    await o.review.refresh();
    await page.until(() => page.texts('.plan-facts').join() === '1 of 1 approved steps built');
    fake.answers.push('Reopen');
    page.click('Reopen plan');
    await page.until(() => page.texts('.plan-phase').join() === 'Draft');
    assert.strictEqual(o.onDisk().plan, 'draft');
  } finally {
    await o.close();
  }
});

test('approving a plan right after ticking files counts them all as viewed', async () => {
  const files = ['a.ts', 'b.ts', 'c.ts'];
  const all = (text: string) => Object.fromEntries(files.map((file) => [file, lines(text)]));
  const o = await open(all('one'), all('two'), { plan: 'draft', walkthrough: { steps: [{ id: 'a', title: 'Go on', code: files }] } });
  try {
    const { page } = o;
    page.stall();
    page.openTab('Files');
    for (const file of files) page.click(`Viewed: ${file}`);
    page.openTab('Plan');
    page.click('Approve plan');
    page.resume();
    await page.until(() => !!o.review.plan.approval);
    assert.deepStrictEqual(o.review.plan.approval!.viewed, files);
  } finally {
    await o.close();
  }
});

test('without changes or while something cannot be read, the overview says so and offers what still works', async () => {
  const o = await open({ 'a.ts': lines('one') }, {});
  try {
    const { page } = o;
    assert.deepStrictEqual(page.texts('.empty-state strong'), ['No changes']);
    page.click('Copy plan prompt');
    await page.until(() => page.texts('.thread .markdown').length === 1);
    assert.match(fake.env.clipboard.text, /^Before you change any code, write your plan/);
    assert.strictEqual(o.onDisk().plan, 'draft');

    fs.writeFileSync(o.review.filePath, JSON.stringify({ base: 'main', target: null, threads: [{}], walkthrough: 'none' }));
    await o.review.refresh();
    await page.until(() => page.texts('.notice strong').join() === "1 thread in the review file can't be read");
    page.openTab('Plan');
    assert.deepStrictEqual(page.texts('.panel:not([hidden]) .muted'), ["The walkthrough in the review file can't be read."]);
    fs.writeFileSync(o.review.filePath, '{');
    await o.review.refresh();
    await page.until(() => page.texts('.notice strong').join() === "The review file can't be read");
  } finally {
    await o.close();
  }
});

test('when git fails, the overview says so and keeps what it last loaded, or offers to try again', async () => {
  const original = gitModule.changedFiles;
  const o = await open({ 'a.ts': lines('one') }, { 'a.ts': lines('two') });
  try {
    const { page, review } = o;
    (gitModule as any).changedFiles = () => Promise.reject(new Error('git is stuck'));
    await review.refresh();
    await page.until(() => page.texts('.notice strong').join() === "Couldn't load the latest changes");
    assert.deepStrictEqual([page.texts('.notice .muted'), page.texts('.file-link')], [['git is stuck'], ['a.ts+1−1M']]);
    const other = await createReview(o.root, 'HEAD', null, new fake.Memento());
    await o.controller.open(other, o.root);
    await page.until(() => page.texts('.empty-state.error .muted').join() === 'git is stuck');
    (gitModule as any).changedFiles = original;
    page.click('Refresh');
    await page.until(() => page.texts('.file-link').length === 1 && !page.document.querySelector('.error'));
    await o.controller.review!.idle();
  } finally {
    (gitModule as any).changedFiles = original;
    await o.close();
  }
});

test('another review in the panel starts afresh', async () => {
  const o = await open({ 'a.ts': lines('one') }, { 'a.ts': lines('two') });
  try {
    const { page } = o;
    page.openTab('Conversation');
    page.type('.new-comment textarea', 'Unsent');
    await git(o.root, ['branch', 'other']);
    const other = await createReview(o.root, 'other', null, new fake.Memento());
    await o.controller.open(other, o.root);
    await page.until(() => page.texts('.title').join() === 'other ↔ working tree');
    assert.deepStrictEqual([page.tab, page.find('.new-comment textarea').value], ['Files', '']);
    await o.controller.review!.idle();
  } finally {
    await o.close();
  }
});
