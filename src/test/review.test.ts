import './stubVscode';
import { removeDir, tempDir } from './temp';
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { test } from 'node:test';
import * as fake from './fakeVscode';
import { flatten } from '../fileTree';
import { FilesView } from '../filesView';
import * as gitModule from '../git';
import { git, repoRoot } from '../git';
import { AGENT_INSTRUCTIONS, PLAN_AGENT_INSTRUCTIONS, PLAN_APPROVED, PLAN_REOPENED, PLAN_REQUEST, REVIEWER, WALKTHROUGH_AGENT_INSTRUCTIONS } from '../model';
import { planHash } from '../plan';
import { Review, contentProvider, createReview, deleteReview } from '../review';
import { ReviewsView, allReviews, listReviews, reviewRoot } from '../reviewsView';
import { steps, stopKeys } from '../walkthrough';

// A repository with `base` committed on main and the review folder ignored, as Prereview leaves it
async function repo(base: Record<string, string>) {
  const root = tempDir();
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  await git(root, ['init', '-q', '-b', 'main']);
  await git(root, ['config', 'user.email', 't@t']);
  await git(root, ['config', 'user.name', 't']);
  for (const [file, text] of Object.entries({ 'README.md': 'base\n', ...base })) write(file, text);
  await git(root, ['add', '.']);
  await git(root, ['commit', '-qm', 'base']);
  write('.prereview/.gitignore', '*\n');
  // On Windows a process git started can keep the folder busy for a moment after git itself has stopped
  return { root, write, cleanup: () => removeDir(root) };
}

const lines = (...l: string[]) => l.join('\n') + '\n';
const onDisk = (review: Review) => JSON.parse(fs.readFileSync(review.filePath, 'utf8'));

test('a reply keeps everything in the review file, including what Prereview does not show', async () => {
  const r = await repo({ 'a.ts': lines('one', 'two', 'three') });
  try {
    r.write('a.ts', lines('one', 'two', 'three', 'four'));
    r.write(
      '.prereview/main...worktree.json',
      JSON.stringify({
        base: 'main',
        target: null,
        notes: 'kept',
        threads: [
          {
            id: 't1',
            file: 'a.ts',
            startLine: 3,
            endLine: 3,
            snippet: 'three',
            resolved: false,
            severity: 'high',
            comments: [
              { author: REVIEWER, body: 'why?' },
              { author: 'agent', text: 'Because the spec says so.' },
              { author: 'agent', reaction: '+1' },
            ],
          },
          { id: 't2', file: 'a.ts', startLine: 1, resolved: false, comments: [{ author: 'agent', message: 'Heads up' }] },
          { id: 't3', file: path.join(r.root, 'a.ts'), startLine: 2, resolved: false, comments: [{ author: 'agent', body: 'absolute' }] },
          { id: 't4', comments: [{ author: 'agent' }] },
        ],
      }),
    );
    const review = await Review.load(path.join(r.root, '.prereview', 'main...worktree.json'), new fake.Memento());
    assert.deepStrictEqual(
      review.data.threads.map((t) => [t.id, t.file, t.startLine, t.comments.map((c) => c.body), t.unreadable]),
      [
        ['t1', 'a.ts', 3, ['why?', 'Because the spec says so.'], 1],
        ['t2', 'a.ts', 1, ['Heads up'], undefined],
        ['t3', 'a.ts', 2, ['absolute'], undefined],
      ],
    );
    assert.strictEqual(review.data.unreadable, 1);
    await review.reply('t1', 'ok');
    const after = onDisk(review);
    assert.strictEqual(after.notes, 'kept');
    assert.strictEqual(after.threads[0].severity, 'high');
    assert.deepStrictEqual(
      after.threads[0].comments.map((c: any) => c.body ?? c.reaction),
      ['why?', 'Because the spec says so.', '+1', 'ok'],
    );
    assert.deepStrictEqual([after.threads[1].comments[0].body, after.threads[1].snippet], ['Heads up', 'one']);
    assert.deepStrictEqual([after.threads[2].file, after.threads[2].startLine], ['a.ts', 2]);
    assert.deepStrictEqual(after.threads[3], { id: 't4', comments: [{ author: 'agent' }] });
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('only the old and new version of a changed file take comments', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('one', 'two'));
    r.write('new.ts', lines('x'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    const a = review.files.find((f) => f.path === 'a.ts')!;
    const [left, right] = review.diffUris(a);
    assert.deepStrictEqual(review.commentLocation(left), { file: 'a.ts', side: 'base' });
    assert.deepStrictEqual(review.commentLocation(right), { file: 'a.ts', side: 'head' });
    const [empty] = review.diffUris(review.files.find((f) => f.path === 'new.ts')!);
    assert.strictEqual(review.commentLocation(empty), undefined);
    assert.strictEqual(review.fileOf(empty)?.path, 'new.ts');
    await review.setViewed([a], true);
    r.write('a.ts', lines('zero', 'one', 'two'));
    await review.refresh();
    const [snapshot] = review.sinceViewedUris(review.files.find((f) => f.path === 'a.ts')!)!;
    assert.strictEqual(review.commentLocation(snapshot), undefined);
    assert.strictEqual(review.fileOf(snapshot)?.path, 'a.ts');
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a decision chosen twice at once is one thread, and choosing again opens it for the agent', async () => {
  const r = await repo({ 'a.ts': lines('one', 'two') });
  try {
    r.write('a.ts', lines('one', 'two', 'three'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    const decision = { id: 'cache', title: 'Keep the cache?', code: { file: 'a.ts', startLine: 2, endLine: 3 }, options: ['Keep', 'Drop'] };
    await Promise.all([review.choose(decision, 'Keep'), review.choose(decision, 'Keep')]);
    assert.deepStrictEqual(
      onDisk(review).threads.map((t: any) => [t.decision, t.file, t.startLine, t.endLine, t.snippet, t.comments.map((c: any) => c.body)]),
      [['cache', 'a.ts', 2, 3, 'two\nthree', ['Keep']]],
    );
    const id = review.data.threads[0].id;
    await review.setResolved(id, true);
    await review.choose(decision, 'Drop');
    await review.choose(decision, 'Drop');
    assert.deepStrictEqual([onDisk(review).threads[0].resolved, onDisk(review).threads[0].comments.map((c: any) => c.body)], [false, ['Keep', 'Drop']]);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a thread follows its line when lines above it are deleted, and the new line is written back', async () => {
  const code = ['import x', 'const a = 1', '', 'function f() {', '  return a', '}'];
  const r = await repo({ 'a.ts': lines('old') });
  try {
    r.write('a.ts', lines(...code));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.addThread({ file: 'a.ts', startLine: 4, endLine: 4 }, 'Why a function?');
    r.write('a.ts', lines(...code.slice(2)));
    await review.refresh();
    assert.deepStrictEqual(review.position(review.data.threads[0]), { start: 2, end: 2, outdated: false });
    await review.syncLines();
    assert.deepStrictEqual([onDisk(review).threads[0].startLine, onDisk(review).threads[0].endLine], [2, 2]);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a thread on a closing brace stays on its own brace when another one is added above', async () => {
  const before = ['function f(a) {', '  if (a) {', '    return 1;', '  }', '  return 2;', '}'];
  const r = await repo({ 'a.ts': lines('old') });
  try {
    r.write('a.ts', lines(...before));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.addThread({ file: 'a.ts', startLine: 4, endLine: 4 }, 'Close this earlier?');
    r.write('a.ts', lines('function f(a) {', '  if (!a) {', '    throw new Error();', '  }', ...before.slice(1)));
    await review.refresh();
    assert.deepStrictEqual(review.position(review.data.threads[0]), { start: 7, end: 7, outdated: false });
    // A change to the commented line marks the thread outdated where its line was
    r.write('a.ts', lines('function f(a) {', '  if (!a) {', '    throw new Error();', '  }', '  if (a) {', '    return 1;', '  } // done', '  return 2;', '}'));
    await review.refresh();
    assert.deepStrictEqual(review.position(review.data.threads[0]), { start: 7, end: 7, outdated: true });
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a thread moves while its file is edited, before it is saved', async () => {
  const r = await repo({ 'a.ts': lines('old') });
  try {
    r.write('a.ts', lines('a', 'b', 'c', 'target'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.addThread({ file: 'a.ts', startLine: 4, endLine: 4 }, 'here');
    const doc = { uri: fake.Uri.file(path.join(r.root, 'a.ts')), isDirty: true, getText: () => lines('c', 'target') };
    fake.workspace.textDocuments.push(doc);
    const moved = new Promise((resolve) => review.onDidChange(resolve));
    fake.editDocument(doc);
    await moved;
    assert.deepStrictEqual(review.position(review.data.threads[0]), { start: 2, end: 2, outdated: false });
    fake.workspace.textDocuments.splice(fake.workspace.textDocuments.indexOf(doc), 1);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a review file that is not valid JSON keeps the review open on what was last read', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('two'));
    const state = new fake.Memento();
    const review = await Review.open(r.root, 'main', null, state);
    await review.addThread({}, 'general');
    fs.writeFileSync(review.filePath, '{ "base": "main", "target": null, "threads": [ }');
    await review.refresh();
    assert.strictEqual(review.fileError?.line, 1);
    assert.strictEqual(review.data.threads.length, 1);
    await assert.rejects(review.reply(review.data.threads[0].id, 'x'), /isn't valid JSON \(line 1, column \d+\), so the change was not saved/);
    const reopened = await Review.load(review.filePath, state);
    assert.deepStrictEqual([!!reopened.fileError, reopened.data.threads.map((t) => t.comments[0].body)], [true, ['general']]);
    reopened.dispose();
    await reopened.idle();
    const [entry] = await listReviews(r.root);
    assert.deepStrictEqual([entry.data.base, entry.data.target, entry.error?.line], ['main', null, 1]);
    fs.writeFileSync(review.filePath, JSON.stringify({ base: 'main', target: null, threads: [] }));
    await review.refresh();
    assert.strictEqual(review.fileError, undefined);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a change waits a moment for an agent writing the review file, and replaces the file in one step', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('two'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.addThread({}, 'general');
    const whole = fs.readFileSync(review.filePath, 'utf8');
    fs.writeFileSync(review.filePath, whole.slice(0, whole.length / 2));
    setTimeout(() => fs.writeFileSync(review.filePath, whole), 300);
    await review.reply(review.data.threads[0].id, 'more');
    assert.deepStrictEqual([review.fileError, onDisk(review).threads[0].comments.length], [undefined, 2]);

    // Another name of the file as it is now keeps that text only if the file isn't written into
    const before = path.join(r.root, 'before.json');
    fs.linkSync(review.filePath, before);
    const text = fs.readFileSync(before, 'utf8');
    await review.reply(review.data.threads[0].id, 'and more');
    assert.strictEqual(fs.readFileSync(before, 'utf8'), text);
    assert.deepStrictEqual(fs.readdirSync(path.dirname(review.filePath)).sort(), ['.gitignore', path.basename(review.filePath)]);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('comments an agent drops by writing back an older copy are put back, but not ones deleted in another window or of a review that ended', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('two'));
    const state = new fake.Memento();
    const review = await Review.open(r.root, 'main', null, state);
    await review.addThread({ file: 'a.ts', startLine: 1, endLine: 1 }, 'first');
    const [first] = review.data.threads;
    const read = onDisk(review);
    await review.reply(first.id, 'more');
    await review.addThread({}, 'second');
    const bodies = () => onDisk(review).threads.map((t: any) => [t.id === first.id, t.comments.map((c: any) => c.body)]);
    const answered = () => {
      const copy = structuredClone(read);
      copy.threads[0].comments.push({ author: 'agent', body: 'answer' });
      fs.writeFileSync(review.filePath, JSON.stringify(copy));
    };
    fake.warnings.length = 0;
    answered();
    await review.refresh();
    const back = [[true, ['first', 'answer', 'more']], [false, ['second']]];
    assert.deepStrictEqual([bodies(), review.data.threads.map((t) => t.comments.length)], [back, [3, 1]]);
    assert.match(fake.warnings.join('\n'), /without 2 of your comments, .* put them back\./);
    // Also when the reviewer's next comment is what finds the older copy
    answered();
    await review.addThread({}, 'third');
    assert.deepStrictEqual(bodies(), [...back, [false, ['third']]]);

    // Another window deletes a comment and leaves the rest as it is
    const other = await Review.load(review.filePath, state);
    await other.deleteComment(first.id, other.data.threads[0].comments[2].id);
    await review.refresh();
    assert.deepStrictEqual(bodies(), [[true, ['first', 'answer']], [false, ['second']], [false, ['third']]]);

    // Two at once, with an answer of the agent's
    await other.deleteComment(first.id, first.comments[0].id);
    await other.deleteComment(other.data.threads[1].id, other.data.threads[1].comments[0].id);
    const now = onDisk(review);
    now.threads.at(-1).comments.push({ author: 'agent', body: 'done' });
    fs.writeFileSync(review.filePath, JSON.stringify(now));
    await review.refresh();
    assert.deepStrictEqual(bodies(), [[true, ['answer']], [false, ['third', 'done']]]);

    // Finished there, and started again
    await deleteReview(review.filePath, state);
    await review.refresh();
    fs.writeFileSync(review.filePath, JSON.stringify({ title: 'New', base: 'main', target: null, threads: [] }));
    await review.refresh();
    assert.deepStrictEqual([review.data.title, bodies()], ['New', []]);
    for (const each of [review, other]) {
      each.dispose();
      await each.idle();
    }
  } finally {
    r.cleanup();
  }
});

test('comments an agent drops while the review is closed are put back when it is opened, unless a new review took its place', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    const state = new fake.Memento();
    const review = await Review.open(r.root, 'main', null, state);
    const read = onDisk(review);
    await review.addThread({}, 'first');
    review.dispose();
    await review.idle();
    const opened = async (written: object) => {
      fs.writeFileSync(review.filePath, JSON.stringify({ ...read, ...written }));
      const again = await Review.load(review.filePath, state, r.root);
      again.dispose();
      await again.idle();
      return onDisk(again).threads.flatMap((t: any) => t.comments.map((c: any) => c.body));
    };
    const threads = [{ id: 'theirs', resolved: false, comments: [{ author: 'agent', body: 'look' }] }];
    assert.deepStrictEqual(await opened({ title: 'Titled since', threads }), ['look', 'first']);
    assert.deepStrictEqual(await opened({ title: 'Titled since', threads: [] }), ['first']);
    assert.deepStrictEqual(await opened({ title: 'Another', threads: [] }), []);
    // One without a title is told apart by its id
    assert.deepStrictEqual(await opened({ title: '', threads }), ['look']);
    assert.deepStrictEqual(await opened({ id: 'new', title: '', threads: [] }), []);
    const mine = [{ id: 'mine', comments: [{ id: 'm', author: REVIEWER, body: 'mine' }] }];
    assert.deepStrictEqual(await opened({ id: 'new', title: '', threads: mine }), ['mine']);
    assert.deepStrictEqual(await opened({ id: 'newer', title: '', threads: [] }), []);
  } finally {
    r.cleanup();
  }
});

test('only your own comments can be edited, and not to nothing', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('two'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.addThread({}, 'mine');
    const data = onDisk(review);
    data.threads[0].comments.push({ author: 'agent', body: 'theirs' });
    fs.writeFileSync(review.filePath, JSON.stringify(data));
    await review.refresh();
    const [t] = review.data.threads;
    await assert.rejects(review.editComment(t.id, t.comments[1].id, 'x'), /Only your own comments/);
    await assert.rejects(review.editComment(t.id, t.comments[0].id, '  '), /can't be empty/);
    await review.editComment(t.id, t.comments[0].id, 'mine, edited');
    assert.deepStrictEqual(review.data.threads[0].comments.map((c) => c.body), ['mine, edited', 'theirs']);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a thread past the end of its file shows on the last line, outdated, and gets no empty snippet', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('one', 'two', 'three'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.addThread({}, 'general');
    const data = onDisk(review);
    data.threads.push({ id: 'far', file: 'a.ts', startLine: 9, resolved: false, comments: [{ author: 'agent', body: 'look here' }] });
    fs.writeFileSync(review.filePath, JSON.stringify(data));
    await review.refresh();
    const far = review.data.threads.find((t) => t.id === 'far')!;
    assert.deepStrictEqual(review.position(far), { start: 4, end: 4, outdated: true });
    await review.reply('far', 'where?');
    assert.strictEqual(onDisk(review).threads.find((t: any) => t.id === 'far').snippet, undefined);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('lines in a file with unsaved edits are not written to the review file', async () => {
  const r = await repo({ 'a.ts': lines('old') });
  try {
    r.write('a.ts', lines('a', 'b', 'c', 'd', 'target'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.addThread({ file: 'a.ts', startLine: 5, endLine: 5 }, 'here');
    const doc = { uri: fake.Uri.file(path.join(r.root, 'a.ts')), isDirty: true, getText: () => lines('d', 'target') };
    fake.workspace.textDocuments.push(doc);
    const moved = new Promise((resolve) => review.onDidChange(resolve));
    fake.editDocument(doc);
    await moved;
    assert.strictEqual(review.position(review.data.threads[0])?.start, 2);
    await review.syncLines();
    await review.reply(review.data.threads[0].id, 'more');
    assert.strictEqual(onDisk(review).threads[0].startLine, 5);
    fake.workspace.textDocuments.splice(fake.workspace.textDocuments.indexOf(doc), 1);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Waits up to five seconds for something the review does in the background, as git can be slow on CI machines
async function until(condition: () => boolean): Promise<void> {
  for (const end = Date.now() + 5000; !condition() && Date.now() < end; ) await sleep(50);
}

// Counts full refreshes, optionally making each one slower
function refreshes(review: Review, delay = 0): () => number {
  let runs = 0;
  const target = review as any;
  const refreshOnce = target.refreshOnce.bind(review);
  target.refreshOnce = async () => {
    runs++;
    await sleep(delay);
    return refreshOnce();
  };
  return () => runs;
}

test('steady file activity delays a refresh only for so long', async (t) => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    const runs = refreshes(review);
    // It waits longer after a slow refresh
    (review as any).cost = 0;
    const flush = t.mock.method(review as any, 'flush');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const touch = (times: number) => {
      for (let i = 0; i < times; i++) {
        r.write('a.ts', lines('two', `${i}`));
        fake.touch(path.join(r.root, 'a.ts'));
        t.mock.timers.tick(100);
      }
      return flush.mock.callCount();
    };
    assert.deepStrictEqual([touch(14), touch(1)], [0, 1]);
    t.mock.timers.reset();
    await (review as any).flushed;
    await review.idle();
    assert.strictEqual(runs(), 1);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('ignored files never refresh, and code changed in the background waits for the window', async () => {
  const r = await repo({ '.gitignore': '*.log\n', 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('two'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.addThread({}, 'question');
    const runs = refreshes(review);
    r.write('server.log', 'tick\n');
    fake.touch(path.join(r.root, 'server.log'));
    await sleep(600);
    assert.strictEqual(runs(), 0);
    fake.setFocused(false);
    r.write('a.ts', lines('three'));
    fake.touch(path.join(r.root, 'a.ts'));
    // The agent's reply still shows up while the window is in the background
    const data = onDisk(review);
    data.threads[0].comments.push({ author: 'agent', body: 'answer' });
    fs.writeFileSync(review.filePath, JSON.stringify(data));
    fake.touch(review.filePath);
    await until(() => review.data.threads[0].comments.length === 2);
    assert.deepStrictEqual([runs(), review.data.threads[0].comments.length], [0, 2]);
    fake.setFocused(true);
    await sleep(300);
    assert.strictEqual(runs(), 1);
    assert.strictEqual(review.files.find((f) => f.path === 'a.ts')?.added, 1);
    // Windows can't remove the folder while that refresh still runs git in it
    await review.refresh();
    review.dispose();
    await review.idle();
  } finally {
    fake.setFocused(true);
    r.cleanup();
  }
});

test('a version of a file that git no longer has says so instead of showing as empty', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    const text = (uri: unknown) => contentProvider.provideTextDocumentContent(uri as any);
    r.write('a.ts', lines('one', 'two'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.setViewed(review.files, true);
    r.write('a.ts', lines('one', 'two', 'three'));
    await review.refresh();
    const [snapshot] = review.sinceViewedUris(review.files[0])!;
    await git(r.root, ['prune', '--expire=now']);
    assert.match(await text(snapshot), /^Prereview can't show this version of the file\./);
    review.dispose();
    await review.idle();

    await git(r.root, ['checkout', '-qb', 'feature']);
    await git(r.root, ['commit', '-qam', 'feature']);
    await git(r.root, ['checkout', '-q', 'main']);
    const branch = await Review.open(r.root, 'main', 'feature', new fake.Memento());
    assert.deepStrictEqual([await text(branch.headUri('a.ts')), await text(branch.headUri('nope.ts'))], [lines('one', 'two', 'three'), '']);
    await git(r.root, ['branch', '-qD', 'feature']);
    assert.match(await text(branch.headUri('a.ts')), /"feature" isn't a branch, tag or commit/);
    branch.dispose();
    await branch.idle();
  } finally {
    r.cleanup();
  }
});

test('when git fails, the review stays on the changes it last loaded and asks again, and a hand-off meanwhile flags nothing', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  const original = gitModule.changedFiles;
  let failing = false;
  try {
    (gitModule as any).changedFiles = (...args: Parameters<typeof original>) => (failing ? Promise.reject(new Error('git is stuck')) : original(...args));
    r.write('a.ts', lines('two'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    const paths = () => review.files.map((f) => f.path);
    failing = true;
    await review.refresh();
    assert.deepStrictEqual([review.changesError, paths()], ['git is stuck', ['a.ts']]);
    r.write('b.ts', lines('new'));
    failing = false;
    await until(() => review.changesError === undefined);
    assert.deepStrictEqual(paths(), ['a.ts', 'b.ts']);

    failing = true;
    await review.refresh();
    await review.handoff.prepare('agent');
    failing = false;
    await review.refresh();
    assert.deepStrictEqual([!!review.handoff.at, review.handoff.changedFiles()], [true, []]);
    review.dispose();
    await review.idle();

    // Not even once loaded, so there is nothing to compare with later
    failing = true;
    const unloaded = await Review.load(review.filePath, new fake.Memento());
    await unloaded.handoff.prepare('agent');
    assert.deepStrictEqual([unloaded.changesError, unloaded.handoff.at], ['git is stuck', undefined]);
    unloaded.dispose();
    await unloaded.idle();
  } finally {
    (gitModule as any).changedFiles = original;
    r.cleanup();
  }
});

test('a hand-off takes in what changed just before it, also while the window is in the background', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('two'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    for (const [file, focused] of [['b.ts', true], ['c.ts', false]] as const) {
      fake.setFocused(focused);
      r.write(file, lines('new'));
      fake.touch(path.join(r.root, file));
      await review.handoff.prepare('agent');
      assert.ok(review.files.some((f) => f.path === file), `${file} is in the review`);
      await review.refresh();
      assert.deepStrictEqual(review.handoff.changedFiles(), []);
    }
    review.dispose();
    await review.idle();
  } finally {
    fake.setFocused(true);
    r.cleanup();
  }
});

test("the extension's own write does not redraw the views a second time", async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('two'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    let changes = 0;
    review.onDidChange(() => changes++);
    await review.addThread({}, 'general');
    fake.touch(review.filePath);
    await sleep(600);
    assert.strictEqual(changes, 1);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a reply waits for at most the refresh that is running, however busy the files are', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('two'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.addThread({}, 'question');
    refreshes(review, 800);
    let started = Date.now();
    await review.refresh();
    const refresh = Date.now() - started;
    // Files change more often than a refresh takes, but less often than refreshes are put off for
    let busy = true;
    const stream = (async () => {
      while (busy) {
        // Not written, which fails on Windows while git reads the file
        fake.touch(path.join(r.root, 'a.ts'));
        await sleep(400);
      }
    })();
    await sleep(2 * refresh);
    started = Date.now();
    await review.reply(review.data.threads[0].id, 'ok');
    const waited = Date.now() - started;
    busy = false;
    await stream;
    assert.ok(waited < 2 * refresh, `the reply waited ${waited} ms, and one refresh takes ${refresh} ms`);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a file git ignored is refreshed once it is added anyway, and a reply is read at once after a slow refresh', async () => {
  const r = await repo({ '.gitignore': '*.gen.ts\n', 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('two'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.addThread({}, 'question');
    const runs = refreshes(review);
    r.write('api.gen.ts', lines('x'));
    fake.touch(path.join(r.root, 'api.gen.ts'));
    await sleep(600);
    assert.strictEqual(runs(), 0);
    await git(r.root, ['add', '-f', 'api.gen.ts']);
    fake.touch(path.join(r.root, '.git', 'index'));
    await until(() => review.files.some((f) => f.path === 'api.gen.ts'));
    r.write('api.gen.ts', lines('x', 'y', 'z'));
    fake.touch(path.join(r.root, 'api.gen.ts'));
    await until(() => review.files.find((f) => f.path === 'api.gen.ts')?.added === 3);
    assert.strictEqual(review.files.find((f) => f.path === 'api.gen.ts')?.added, 3);
    // However long the last refresh took, a change to the review file alone is read within a moment
    await review.refresh();
    (review as any).cost = 3000;
    const data = onDisk(review);
    data.threads[0].comments.push({ author: 'agent', body: 'answer' });
    fs.writeFileSync(review.filePath, JSON.stringify(data));
    fake.touch(review.filePath);
    await sleep(600);
    assert.strictEqual(review.data.threads[0].comments.length, 2);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test("writes in .git that can't change the review don't refresh it: other checkouts' indexes and other branches", async () => {
  const r = await repo({ 'a.ts': lines('one') });
  const agent = `${r.root}-agent`;
  const other = `${r.root}-other`;
  try {
    await git(r.root, ['worktree', 'add', '-q', '-b', 'agent', agent]);
    await git(r.root, ['worktree', 'add', '-q', '-b', 'other', other]);
    fs.writeFileSync(path.join(agent, 'a.ts'), lines('two'));
    const review = await Review.open(r.root, 'main', 'agent', new fake.Memento());
    const runs = refreshes(review);
    const record = (dir: string) => path.basename(fs.readFileSync(path.join(dir, '.git'), 'utf8').trim().replace(/^gitdir: /, ''));
    const touch = (file: string) => fake.touch(path.join(r.root, '.git', file));
    for (const file of ['index', `worktrees/${record(other)}/index`, 'refs/heads/other', 'refs/heads/agent2', 'refs/tags/v1']) touch(file);
    await sleep(600);
    assert.strictEqual(runs(), 0);
    // The agent's index, its branch, the base and a folder of refs holding one do
    const relevant = [`worktrees/${record(agent)}/index`, 'refs/heads/agent', 'refs/remotes/main', 'refs/heads', 'HEAD'];
    for (const [i, file] of relevant.entries()) {
      touch(file);
      await until(() => runs() === i + 1);
    }
    assert.strictEqual(runs(), relevant.length);
    review.dispose();
    await review.idle();
  } finally {
    for (const dir of [agent, other]) {
      await git(r.root, ['worktree', 'remove', '--force', dir]).catch(() => undefined);
      removeDir(dir);
    }
    r.cleanup();
  }
});

test("a working-tree review refreshes when the branch checked out moves, which HEAD compares with", async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    await git(r.root, ['checkout', '-q', '-b', 'feature']);
    r.write('a.ts', lines('two'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    const runs = refreshes(review);
    fake.touch(path.join(r.root, '.git', 'refs', 'heads', 'feature'));
    await until(() => runs() === 1);
    assert.strictEqual(runs(), 1);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a review opened from a linked worktree notices branches move, though their refs are outside it', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  const linked = `${r.root}-linked`;
  try {
    await git(r.root, ['worktree', 'add', '-q', '-b', 'feat', linked]);
    fs.writeFileSync(path.join(linked, 'b.ts'), lines('b'));
    await git(linked, ['add', '.']);
    await git(linked, ['commit', '-qm', 'b']);
    const review = await Review.open(linked, 'main', null, new fake.Memento());
    assert.deepStrictEqual(review.files.map((f) => f.path), ['b.ts']);
    // main moves on, and the worktree is rebased onto it: c.ts comes from main, not from this branch
    r.write('c.ts', lines('c'));
    await git(r.root, ['add', 'c.ts']);
    await git(r.root, ['commit', '-qm', 'c']);
    await git(linked, ['rebase', '-q', 'main']);
    fake.touch(path.join(linked, 'b.ts'));
    await sleep(800);
    assert.deepStrictEqual(review.files.map((f) => f.path), ['b.ts']);
    review.dispose();
    await review.idle();
  } finally {
    await git(r.root, ['worktree', 'remove', '--force', linked]).catch(() => undefined);
    removeDir(linked);
    r.cleanup();
  }
});

test('a viewed file is unticked when it changes, and the snapshot shows what it was', async () => {
  const r = await repo({ 'a.ts': lines('one'), 'gone.ts': lines('x') });
  try {
    r.write('a.ts', lines('one', 'two'));
    fs.rmSync(path.join(r.root, 'gone.ts'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    const file = (name: string) => review.files.find((f) => f.path === name)!;
    assert.deepStrictEqual([review.viewState(file('a.ts')), review.viewState(file('gone.ts'))], ['unviewed', 'unviewed']);
    await review.setViewed([file('a.ts'), file('gone.ts')], true);
    assert.deepStrictEqual([review.viewState(file('a.ts')), review.viewState(file('gone.ts'))], ['viewed', 'viewed']);
    r.write('a.ts', lines('one', 'two', 'three'));
    await review.refresh();
    assert.deepStrictEqual([review.viewState(file('a.ts')), review.viewState(file('gone.ts'))], ['updated', 'viewed']);
    const [snapshot] = review.sinceViewedUris(file('a.ts'))!;
    assert.strictEqual(await contentProvider.provideTextDocumentContent(snapshot), lines('one', 'two'));
    await review.setViewed([file('a.ts')], true);
    assert.strictEqual(review.viewState(file('a.ts')), 'viewed');
    await review.setViewed([file('a.ts')], false);
    assert.deepStrictEqual([review.viewState(file('a.ts')), review.sinceViewedUris(file('a.ts'))], ['unviewed', undefined]);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('undo takes back resolves and viewed ticks, last first, and a file changed since viewed shows that again', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('one', 'two'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    const a = () => review.files.find((f) => f.path === 'a.ts')!;
    await review.addThread({ file: 'a.ts', startLine: 1, endLine: 1 }, 'why?');
    const id = review.data.threads[0].id;
    await review.setViewed([a()], true);
    r.write('a.ts', lines('one', 'two', 'three'));
    await review.refresh();
    assert.strictEqual(review.viewState(a()), 'updated');
    await review.setViewed([a()], true);
    await review.setResolved(id, true);
    await review.setResolved(id, true);
    await review.undo();
    assert.strictEqual(onDisk(review).threads[0].resolved, false);
    await review.reply(id, 'ok', true);
    await review.undo();
    assert.deepStrictEqual([onDisk(review).threads[0].resolved, onDisk(review).threads[0].comments.length], [false, 2]);
    await review.undo();
    assert.strictEqual(review.viewState(a()), 'updated');
    await review.undo();
    assert.strictEqual(review.viewState(a()), 'unviewed');
    assert.strictEqual(review.canUndo, false);
    await review.undo();
    await Promise.all([review.setResolved(id, true), review.setResolved(id, true)]);
    await review.undo();
    assert.strictEqual(review.canUndo, false);
    await review.setViewed([a()], true);
    await review.setViewed([a()], false);
    await review.refresh();
    await review.undo();
    assert.strictEqual(review.viewState(a()), 'viewed');
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test("a review of a worktree's branch is kept in that worktree, and found from the main checkout", async () => {
  const r = await repo({ 'a.ts': lines('one') });
  // Spelled as git spells worktrees, like the root the extension gets: on Windows without short names like RUNNER~1
  const root = await repoRoot(r.root);
  const worktree = `${root}-agent`;
  try {
    await git(root, ['worktree', 'add', '-q', '-b', 'agent', worktree]);
    fs.writeFileSync(path.join(worktree, 'a.ts'), lines('one', 'uncommitted'));
    const filePath = await createReview(root, 'main', 'agent', new fake.Memento());
    assert.strictEqual(path.dirname(filePath), path.join(worktree, '.prereview'));
    assert.strictEqual(fs.readFileSync(path.join(worktree, '.prereview', '.gitignore'), 'utf8'), '*\n');
    assert.deepStrictEqual((await listReviews(root)).map((e) => e.filePath), [filePath]);
    // Opened from the main checkout, it still shows the worktree's uncommitted changes
    const review = await Review.load(filePath, new fake.Memento(), root);
    assert.deepStrictEqual([review.targetDir, review.files.map((f) => [f.path, f.added])], [worktree, [['a.ts', 1]]]);
    review.dispose();
    await review.idle();
    // Starting the same review again opens this one, and one kept in the main checkout is found too
    assert.strictEqual(await createReview(root, 'main', 'agent', new fake.Memento()), filePath);
    const older = await createReview(root, 'main', null, new fake.Memento());
    assert.strictEqual(path.dirname(older), path.join(root, '.prereview'));
    assert.deepStrictEqual((await listReviews(root)).map((e) => e.data.target), [null, 'agent']);
    // A review of the working tree belongs to the checkout it was started in
    const theirs = await createReview(worktree, 'main', null, new fake.Memento());
    assert.strictEqual(path.dirname(theirs), path.join(worktree, '.prereview'));
    assert.deepStrictEqual((await listReviews(root)).map((e) => e.filePath), [older, filePath]);
    assert.deepStrictEqual((await listReviews(worktree)).map((e) => e.filePath), [filePath, theirs]);
  } finally {
    await git(root, ['worktree', 'remove', '--force', worktree]).catch(() => undefined);
    removeDir(worktree);
    r.cleanup();
  }
});

test("a review of a worktree's branch runs no program the worktree picks in its .gitattributes or its .git", async (t) => {
  if (!gitModule.hasAttrSource(await gitModule.gitVersion())) return t.skip('git before 2.41');
  const r = await repo({ 'a.ts': lines('one') });
  const [worktree, evil, ran] = ['agent', 'evil', 'ran'].map((name) => `${r.root}-${name}`);
  try {
    await git(r.root, ['config', 'filter.evil.clean', `touch "${ran}"; cat`]);
    await git(r.root, ['worktree', 'add', '-q', '-b', 'agent', worktree]);
    fs.writeFileSync(path.join(worktree, '.gitattributes'), '* filter=evil\n');
    fs.writeFileSync(path.join(worktree, 'a.ts'), lines('one', 'two'));
    const filePath = await createReview(r.root, 'main', 'agent', new fake.Memento());
    const step = { id: 's1', title: 'Two', body: '', code: [{ file: 'a.ts', startLine: 2, endLine: 2 }] };
    fs.writeFileSync(filePath, JSON.stringify({ ...JSON.parse(fs.readFileSync(filePath, 'utf8')), walkthrough: { steps: [step] } }));
    const review = await Review.load(filePath, new fake.Memento(), r.root);
    const use = async () => {
      await review.refresh();
      await review.setViewed(review.files, true);
      await review.handoff.prepare('agent');
      assert.deepStrictEqual([review.changesError, review.coverageError, review.files.map((f) => f.path)], [undefined, undefined, ['.gitattributes', 'a.ts']]);
      assert.ok(!fs.existsSync(ran));
    };
    await use();
    // A git dir of the agent's own, whose configuration runs a program for every file
    await git(r.root, ['init', '-q', evil]);
    await git(evil, ['config', 'filter.evil.clean', `touch "${ran}"; cat`]);
    fs.writeFileSync(path.join(evil, '.git', 'info', 'attributes'), '* filter=evil\n');
    // Removed first: Git for Windows hides .git, and a hidden file can't be overwritten there
    fs.rmSync(path.join(worktree, '.git'));
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(evil, '.git')}\n`);
    fs.writeFileSync(path.join(worktree, 'a.ts'), lines('one', 'two', 'three'));
    await use();
    review.dispose();
    await review.idle();
  } finally {
    for (const dir of [worktree, evil, ran]) removeDir(dir);
    r.cleanup();
  }
});

test('a repository that keeps its git dir elsewhere, and a worktree moved by hand, are reviewed where they are', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  const [gitDir, worktree, moved] = ['git', 'agent', 'moved'].map((name) => `${r.root}-${name}`);
  try {
    await git(r.root, ['init', '-q', `--separate-git-dir=${gitDir}`]);
    await git(r.root, ['worktree', 'add', '-q', '-b', 'agent', worktree]);
    fs.renameSync(worktree, moved);
    fs.writeFileSync(path.join(moved, 'c.ts'), lines('c'));
    await git(r.root, ['checkout', '-qb', 'feature']);
    r.write('a.ts', lines('one', 'two'));
    await git(r.root, ['commit', '-qam', 'two']);
    r.write('b.ts', lines('b'));
    for (const [root, target, dir, files] of [
      [r.root, null, r.root, ['a.ts', 'b.ts']],
      [r.root, 'feature', undefined, ['a.ts']],
      [moved, null, moved, ['c.ts']],
    ] as const) {
      const review = await Review.open(root, 'main', target, new fake.Memento());
      assert.deepStrictEqual([review.changesError, review.targetDir, review.files.map((f) => f.path)], [undefined, dir, files]);
      review.dispose();
      await review.idle();
    }
  } finally {
    r.cleanup();
    for (const dir of [gitDir, worktree, moved]) removeDir(dir);
  }
});

test('a second edit to a changed .gitattributes groups the files it now marks', async () => {
  const r = await repo({ 'a.snap': lines('one') });
  try {
    r.write('a.snap', lines('two'));
    r.write('.gitattributes', lines('# none'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    const generated = () => review.files.filter((f) => f.generated).map((f) => f.path);
    assert.deepStrictEqual(generated(), []);
    r.write('.gitattributes', lines('*.snap linguist-generated'));
    await review.refresh();
    assert.deepStrictEqual(generated(), ['a.snap']);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('the changes since a submodule was viewed go from one commit to the other, also in a review of commits', async () => {
  const lib = await repo({});
  const r = await repo({ 'a.ts': lines('one') });
  try {
    const sub = path.join(r.root, 'lib');
    const move = async (message: string) => {
      await git(sub, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', message]);
      await git(r.root, ['add', 'lib']);
      await git(r.root, ['commit', '-qm', message]);
      return (await git(sub, ['rev-parse', 'HEAD'])).trim();
    };
    await git(r.root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib.root, 'lib']);
    await git(r.root, ['commit', '-qm', 'lib']);
    await git(r.root, ['checkout', '-q', '-b', 'feature']);
    for (const checkedOut of [true, false]) {
      const before = await move('before');
      if (!checkedOut) await git(r.root, ['checkout', '-q', 'main']);
      const review = await Review.open(r.root, 'main', 'feature', new fake.Memento());
      await review.setViewed(review.files, true);
      if (!checkedOut) await git(r.root, ['checkout', '-q', 'feature']);
      const after = await move('after');
      if (!checkedOut) await git(r.root, ['checkout', '-q', 'main']);
      await review.refresh();
      const file = review.files.find((f) => f.path === 'lib')!;
      const texts = await Promise.all(review.sinceViewedUris(file)!.map((uri) => contentProvider.provideTextDocumentContent(uri as any)));
      assert.deepStrictEqual(texts.map((text) => /at commit (\w+)/.exec(text)?.[1]), [before, after]);
      review.dispose();
      await review.idle();
    }
  } finally {
    r.cleanup();
    lib.cleanup();
  }
});

test('a folder that is a git repository of its own is one added file showing its commit, unless it is a worktree', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  const lib = await repo({});
  try {
    const head = async (dir: string) => (await git(dir, ['rev-parse', 'HEAD'])).trim();
    const text = (uri: unknown) => contentProvider.provideTextDocumentContent(uri as any);
    await git(r.root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib.root, 'lib']);
    await git(r.root, ['commit', '-qm', 'lib']);
    await git(r.root, ['worktree', 'add', '-q', '-b', 'agent', 'trees/agent']);
    r.write('new/app/main.ts', lines('x'));
    await git(path.join(r.root, 'new/app'), ['init', '-q', '-b', 'main']);
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    const view = new FilesView();
    view.review = review;
    const rows = async () => {
      view.refresh();
      return Promise.all(
        review.files.map(async (f) => [f.status, f.path, view.getTreeItem(view.nodeOf(f.path)!).description, ...(await Promise.all(review.diffUris(f).map(text)))]),
      );
    };
    const rest = "Its files aren't part of this review.\n";
    assert.deepStrictEqual(await rows(), [['A', 'new/app', 'git repository', '', `A git repository of its own.\n${rest}`]]);

    // Ticked as viewed, it shows as changed once something is committed in it
    await review.setViewed(review.files, true);
    const commit = ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'next'];
    const before = await head(path.join(r.root, 'lib'));
    for (const dir of ['new/app', 'lib']) await git(path.join(r.root, dir), commit);
    await review.refresh();
    const at = async (dir: string) => `A git repository of its own, at commit ${await head(path.join(r.root, dir))}.\n${rest}`;
    assert.deepStrictEqual(await rows(), [
      ['M', 'lib', '+1 −1', `A git repository of its own, at commit ${before}.\n${rest}`, await at('lib')],
      ['A', 'new/app', 'changed since viewed · git repository', '', await at('new/app')],
    ]);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
    lib.cleanup();
  }
});

test("a submodule's changes are reviewed in the submodule, and its review is listed with the repository's", async () => {
  const lib = await repo({ 'lib.ts': lines('one') });
  const r = await repo({});
  const root = await repoRoot(r.root);
  try {
    await git(root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib.root, 'vendor/lib']);
    await git(root, ['commit', '-qm', 'add lib']);
    const sub = path.join(root, 'vendor', 'lib');
    fs.writeFileSync(path.join(sub, 'lib.ts'), lines('one', 'two'));
    const filePath = await createReview(sub, 'main', null, new fake.Memento());
    assert.strictEqual(path.dirname(filePath), path.join(sub, '.prereview'));
    assert.strictEqual(await reviewRoot(root, filePath), sub);
    assert.deepStrictEqual((await allReviews(root)).entries.map((e) => [e.filePath, e.submodule]), [[filePath, 'vendor/lib']]);
    const review = await Review.load(filePath, new fake.Memento(), sub);
    assert.deepStrictEqual(review.files.map((f) => [f.path, f.added]), [['lib.ts', 1]]);
    review.dispose();
    await review.idle();
    // A branch checked out in the submodule itself is reviewed there, not in its git dir
    await git(sub, ['checkout', '-q', '-b', 'feature']);
    fs.writeFileSync(path.join(sub, 'new.ts'), lines('new'));
    await git(sub, ['add', 'new.ts']);
    await git(sub, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'new']);
    const branchReview = await createReview(sub, 'main', 'feature', new fake.Memento());
    assert.strictEqual(path.dirname(branchReview), path.join(sub, '.prereview'));
    const onBranch = await Review.load(branchReview, new fake.Memento(), sub);
    assert.deepStrictEqual(onBranch.files.map((f) => [f.path, f.added]), [['new.ts', 1]]);
    onBranch.dispose();
    await onBranch.idle();
    // The repository's own reviews are still its own
    assert.strictEqual(await reviewRoot(root, await createReview(root, 'main', null, new fake.Memento())), root);
  } finally {
    r.cleanup();
    lib.cleanup();
  }
});

test('a review kept in another checkout reads the replies written there', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  const root = await repoRoot(r.root);
  const worktree = `${root}-agent`;
  try {
    await git(root, ['branch', 'feature']);
    await git(root, ['worktree', 'add', '-q', '-b', 'agent', worktree]);
    // Looked at from the agent's worktree, a review of a branch that isn't checked out stays in the main checkout
    const review = await Review.load(await createReview(root, 'main', 'feature', new fake.Memento()), new fake.Memento(), worktree);
    await review.addThread({}, 'general');
    const data = onDisk(review);
    data.threads[0].comments.push({ author: 'agent', body: 'answer' });
    fs.writeFileSync(review.filePath, JSON.stringify(data));
    fake.touch(review.filePath);
    await sleep(600);
    assert.strictEqual(review.data.threads[0].comments.length, 2);
    review.dispose();
    await review.idle();
  } finally {
    await git(root, ['worktree', 'remove', '--force', worktree]).catch(() => undefined);
    removeDir(worktree);
    r.cleanup();
  }
});

test('worktrees without a review are suggested, except the one with the default branch', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  const root = await repoRoot(r.root);
  const worktree = `${root}-agent`;
  const view = new ReviewsView();
  try {
    await git(root, ['worktree', 'add', '-q', '-b', 'agent', worktree]);
    await view.setRoots([root]);
    assert.deepStrictEqual(view.suggestions, [{ branch: 'agent', dir: worktree, root }]);
    await view.setRoots([worktree]);
    assert.deepStrictEqual(view.suggestions, []);
    await view.setRoots([root, worktree]);
    assert.deepStrictEqual(view.suggestions, [{ branch: 'agent', dir: worktree, root }]);
    const filePath = await createReview(root, 'main', 'agent', new fake.Memento());
    await view.refresh();
    assert.deepStrictEqual(view.entries.map((entry) => [entry.filePath, entry.root]), [[filePath, worktree]]);
    await view.setRoots([]);
    assert.deepStrictEqual(view.entries, []);
  } finally {
    view.dispose();
    await git(root, ['worktree', 'remove', '--force', worktree]).catch(() => undefined);
    removeDir(worktree);
    r.cleanup();
  }
});

test('agent replies are new until their thread is looked at, and replies already there are not', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('two'));
    const state = new fake.Memento();
    const review = await Review.open(r.root, 'main', null, state);
    await review.addThread({}, 'first');
    await review.addThread({}, 'second');
    const data = onDisk(review);
    data.threads[0].comments.push({ author: 'agent', body: 'answer' });
    fs.writeFileSync(review.filePath, JSON.stringify(data));
    await review.refresh();
    const [first, second] = review.data.threads;
    assert.deepStrictEqual([review.unread(first), review.unread(second)], [1, 0]);
    assert.ok(review.commentTime(first, first.comments[1]));
    review.markRead([first.id]);
    assert.strictEqual(review.unread(first), 0);
    // A reply is new by when Prereview first saw it, whatever time the agent wrote on it
    await sleep(5);
    const later = onDisk(review);
    later.threads[0].comments.push({ author: 'agent', body: 'more', createdAt: '2000-01-01T00:00:00-05:00' });
    fs.writeFileSync(review.filePath, JSON.stringify(later));
    await review.refresh();
    assert.strictEqual(review.unread(review.data.threads[0]), 1);
    review.dispose();
    await review.idle();
    // A review opened for the first time doesn't count replies that were already there as new
    const fresh = await Review.load(review.filePath, new fake.Memento(), r.root);
    assert.deepStrictEqual([fresh.unread(fresh.data.threads[0]), fresh.commentTime(fresh.data.threads[0], fresh.data.threads[0].comments[1])], [0, undefined]);
    fresh.dispose();
    await fresh.idle();
  } finally {
    r.cleanup();
  }
});

test('a suggestion is applied to the lines its thread is on, and the thread is resolved', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('a', 'b', 'c', 'd'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.addThread({ file: 'a.ts', startLine: 2, endLine: 3 }, 'Simpler:\n```suggestion\nbc\n```');
    const [t] = review.data.threads;
    assert.ok(review.canApply(t));
    // A line added above, not yet noticed: the suggestion waits for the thread to move with its lines
    r.write('a.ts', lines('x', 'a', 'b', 'c', 'd'));
    await assert.rejects(review.applySuggestion(t.id, t.comments[0].id), /changed since/);
    assert.strictEqual(fs.readFileSync(path.join(r.root, 'a.ts'), 'utf8'), lines('x', 'a', 'b', 'c', 'd'));
    await review.refresh();
    await review.applySuggestion(t.id, t.comments[0].id);
    assert.strictEqual(fs.readFileSync(path.join(r.root, 'a.ts'), 'utf8'), lines('x', 'a', 'bc', 'd'));
    assert.deepStrictEqual([review.data.threads[0].resolved, review.data.threads[0].comments[1].body], [true, 'Applied the suggestion.']);
    fake.workspace.textDocuments.length = 0;
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('what changed since a comment and since the hand-off is kept, and lock files are marked', async () => {
  const r = await repo({ 'a.ts': lines('one'), 'b.ts': lines('x') });
  try {
    r.write('a.ts', lines('one', 'two'));
    r.write('package-lock.json', '{}\n');
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.addThread({ file: 'a.ts', startLine: 2, endLine: 2 }, 'why two?');
    await review.handoff.prepare('agent');
    assert.deepStrictEqual([review.sinceCommentUris(review.data.threads[0]), review.handoff.changedFiles()], [undefined, []]);
    r.write('a.ts', lines('one', 'two', 'three'));
    r.write('b.ts', lines('y'));
    await review.refresh();
    const [before] = review.sinceCommentUris(review.data.threads[0])!;
    assert.strictEqual(await contentProvider.provideTextDocumentContent(before as any), lines('one', 'two'));
    assert.deepStrictEqual(review.handoff.changedFiles().map((f) => f.path), ['a.ts', 'b.ts']);
    const [handedOff] = review.handoff.uris(review.files.find((f) => f.path === 'b.ts')!)!;
    assert.strictEqual(await contentProvider.provideTextDocumentContent(handedOff as any), '');
    assert.deepStrictEqual(review.files.filter((f) => f.generated).map((f) => f.path), ['package-lock.json']);
    // Changed back to its base version, a file leaves the diff but still changed since the hand-off
    r.write('a.ts', lines('one'));
    await review.refresh();
    const changed = review.handoff.changedFiles();
    assert.deepStrictEqual(changed.map((f) => f.path), ['b.ts', 'a.ts']);
    const [was, now] = review.handoff.uris(changed[1])!;
    const text = (uri: unknown) => contentProvider.provideTextDocumentContent(uri as any);
    assert.deepStrictEqual([await text(was), await text(now)], [lines('one', 'two'), lines('one')]);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test("a review agent gets this version's instructions and where threads are now, and no hand-off is noted", async () => {
  const r = await repo({ 'a.ts': lines('old') });
  try {
    r.write('a.ts', lines('a', 'b', 'c'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.addThread({ file: 'a.ts', startLine: 3, endLine: 3 }, 'why c?');
    // A file written by an older version, and lines added above the thread since
    fs.writeFileSync(review.filePath, JSON.stringify({ ...onDisk(review), agentInstructions: 'old' }));
    r.write('a.ts', lines('x', 'y', 'a', 'b', 'c'));
    await review.refresh();
    await review.handoff.prepare('reviewAgent');
    const after = onDisk(review);
    assert.deepStrictEqual([after.agentInstructions, after.threads[0].startLine, review.handoff.at], [AGENT_INSTRUCTIONS, 5, undefined]);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a hand-off writes a file with out-of-date instructions or missing step ids, and leaves one it cannot read', async () => {
  const r = await repo({ 'a.ts': lines('old') });
  try {
    r.write('a.ts', lines('new'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    const before = fs.readFileSync(review.filePath, 'utf8');
    await review.handoff.prepare('agent');
    assert.strictEqual(fs.readFileSync(review.filePath, 'utf8'), before);
    fs.writeFileSync(review.filePath, JSON.stringify({ ...onDisk(review), agentInstructions: 'old' }));
    await review.refresh();
    await review.handoff.prepare('agent');
    assert.deepStrictEqual(onDisk(review).agentInstructions, AGENT_INSTRUCTIONS);
    // An agent that added the key itself gets the walkthrough instructions, and its step an id
    fs.writeFileSync(review.filePath, JSON.stringify({ ...onDisk(review), walkthrough: { steps: [{ title: 'A', code: ['a.ts'] }] } }));
    await review.refresh();
    await review.handoff.prepare('agent');
    const after = onDisk(review);
    assert.deepStrictEqual([after.agentInstructions, after.walkthrough.steps[0].id], [WALKTHROUGH_AGENT_INSTRUCTIONS, review.data.walkthrough !== 'unreadable' && review.data.walkthrough?.steps[0].id]);
    const broken = JSON.stringify({ ...after, agentInstructions: 'old' }).slice(0, -1);
    fs.writeFileSync(review.filePath, broken);
    await review.refresh();
    await review.handoff.prepare('agent');
    assert.strictEqual(fs.readFileSync(review.filePath, 'utf8'), broken);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('asking for a walkthrough adds the empty one and its instructions, notes no hand-off, and is refused for unsafe branch names', async () => {
  const r = await repo({ 'a.ts': lines('old') });
  try {
    r.write('a.ts', lines('new'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    assert.match(review.handoff.prompt('walkthrough'), /^Write the walkthrough for the code review in .*main\.\.\.worktree\.json, /);
    await review.handoff.prepare('walkthrough');
    const written = onDisk(review);
    assert.deepStrictEqual([written.walkthrough, written.agentInstructions, review.handoff.at], [{ steps: [] }, WALKTHROUGH_AGENT_INSTRUCTIONS, undefined]);
    // Asking again keeps what the agent wrote, and with steps the prompt isn't offered
    fs.writeFileSync(review.filePath, JSON.stringify({ ...written, walkthrough: { steps: [{ id: 'a', title: 'A' }] } }));
    await review.refresh();
    await review.handoff.prepare('walkthrough');
    assert.deepStrictEqual(onDisk(review).walkthrough, { steps: [{ id: 'a', title: 'A' }] });
    assert.throws(() => review.handoff.prompt('walkthrough'), /already has a walkthrough/);
    review.dispose();
    await review.idle();
    await git(r.root, ['branch', 'x$(pwned)']);
    const unsafe = await Review.open(r.root, 'main', 'x$(pwned)', new fake.Memento());
    assert.throws(() => unsafe.handoff.prompt('walkthrough'), /branch names/);
    unsafe.dispose();
    await unsafe.idle();
  } finally {
    r.cleanup();
  }
});

test('asking for a plan makes the review a draft plan with its instructions, notes no hand-off, and is offered only until the plan is written', async () => {
  const r = await repo({ 'a.ts': lines('old') });
  try {
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    assert.strictEqual(review.plan.phase, undefined);
    assert.match(review.handoff.prompt('plan'), /^Before you change any code, write your plan into the code review in .*main\.\.\.worktree\.json, /);
    await review.handoff.prepare('plan');
    const written = onDisk(review);
    assert.deepStrictEqual([written.plan, written.walkthrough, written.agentInstructions, review.handoff.at, review.plan.phase], ['draft', { steps: [] }, PLAN_AGENT_INSTRUCTIONS, undefined, 'draft']);
    assert.throws(() => review.handoff.prompt('walkthrough'), /starts from the agent's plan/);
    await assert.rejects(review.plan.approve(), /no steps/);
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 'a', title: 'A', code: ['a.ts:1'] }] }));
    await until(() => review.data.walkthrough !== undefined && review.data.walkthrough !== 'unreadable' && review.data.walkthrough.steps.length > 0);
    assert.throws(() => review.handoff.prompt('plan'), /already has a plan/);
    // A draft has no code to tour or to have a review agent review
    assert.deepStrictEqual(await review.progress.tourSteps(), []);
    assert.throws(() => review.handoff.prompt('reviewAgent'), /still a draft/);
    review.dispose();
    await review.idle();
    await git(r.root, ['branch', 'x$(pwned)']);
    const unsafe = await Review.open(r.root, 'main', 'x$(pwned)', new fake.Memento());
    assert.throws(() => unsafe.handoff.prompt('plan'), /branch names/);
    unsafe.dispose();
    await unsafe.idle();
  } finally {
    r.cleanup();
  }
});

test('approving the plan keeps what its steps say and the files you viewed, and asks for the build in the thread the plan was asked in', async () => {
  const r = await repo({ 'a.ts': lines('old') });
  try {
    // Tests the reviewer asked for first, and code the agent wrote early
    r.write('a.test.ts', lines('test'));
    r.write('b.ts', lines('early'));
    const state = new fake.Memento();
    const review = await Review.open(r.root, 'main', null, state);
    await review.handoff.prepare('plan');
    const [asked] = review.data.threads;
    assert.deepStrictEqual([asked.file, asked.comments.map((c) => [c.author, c.body])], [undefined, [[REVIEWER, PLAN_REQUEST]]]);
    // Asking again while that thread is open adds no other
    await review.handoff.prepare('plan');
    assert.strictEqual(review.data.threads.length, 1);
    agentWrites(review, (data) => {
      data.walkthrough = { steps: [{ id: 'cart', title: 'Cart', body: 'B', attention: 'Rounding?', code: ['a.ts:1'] }, { body: 'No title' }] };
      data.threads[0].comments.push({ author: 'agent', body: 'The plan is ready.' });
    });
    await until(() => steps(review.data).length === 2);
    await review.setViewed(review.files.filter((f) => f.path === 'a.test.ts'), true);
    await assert.rejects(review.plan.approve('not the plan on screen'), /changed the plan since/);
    await review.plan.approve(planHash(steps(review.data)));
    const approval = review.plan.approval!;
    assert.deepStrictEqual(
      approval.steps.map((s) => [s.id, s.title, s.body, s.attention]),
      [
        ['cart', 'Cart', 'B', 'Rounding?'],
        [steps(review.data)[1].id, '', 'No title', undefined],
      ],
    );
    assert.deepStrictEqual([Object.keys(approval.blobs).sort(), approval.viewed], [['a.test.ts', 'b.ts'], ['a.test.ts']]);
    assert.match(approval.blobs['a.test.ts'], /^[0-9a-f]{40}$/);
    assert.deepStrictEqual([onDisk(review).plan, review.plan.phase, state.get(`prereview.plan:${review.filePath}`)], ['approved', 'approved', { thread: asked.id, approval }]);
    assert.deepStrictEqual(
      onDisk(review).threads[0].comments.map((c: any) => c.body),
      [PLAN_REQUEST, 'The plan is ready.', PLAN_APPROVED],
    );
    // The round that builds the plan changes the code under its steps, which flags none of them
    await review.handoff.prepare('agent');
    r.write('a.ts', lines('new'));
    agentWrites(review, (data) => (data.walkthrough.steps[0].code = ['a.ts:1-1']));
    await until(() => steps(review.data)[0].code[0].endLine === 1);
    await review.refresh();
    assert.strictEqual(review.progress.stepChange(steps(review.data)[0]), undefined);
    // After the next hand-off, a step is flagged again when code under it changes
    await review.handoff.prepare('agent');
    r.write('a.ts', lines('newer'));
    await review.refresh();
    assert.strictEqual(review.progress.stepChange(steps(review.data)[0])?.kind, 'stale');
    // An agent that drops `plan` gets it back at the hand-off
    agentWrites(review, (data) => delete data.plan);
    await until(() => review.data.plan === undefined);
    assert.strictEqual(review.plan.phase, 'approved');
    await review.handoff.prepare('agent');
    assert.strictEqual(onDisk(review).plan, 'approved');
    review.dispose();
    await review.idle();
    // In another window, without the record, the plan is approved as the file says, with nothing to compare with, and
    // a hand-off there leaves it so
    const elsewhere = await Review.load(review.filePath, new fake.Memento(), r.root);
    assert.deepStrictEqual([elsewhere.plan.phase, elsewhere.plan.approval], ['approved', undefined]);
    await elsewhere.handoff.prepare('agent');
    assert.strictEqual(onDisk(elsewhere).plan, 'approved');
    elsewhere.dispose();
    await elsewhere.idle();
    // Reopening makes it a draft and forgets the approval
    const again = await Review.load(review.filePath, state, r.root);
    await again.plan.reopen();
    assert.deepStrictEqual([onDisk(again).plan, again.plan.phase, again.plan.approval, state.get(`prereview.plan:${review.filePath}`)], ['draft', 'draft', undefined, { thread: asked.id }]);
    again.dispose();
    await again.idle();
  } finally {
    r.cleanup();
  }
});

test("an approval is of the plan in the file and happens once, reopening takes it back or tells the agent, and an approval since in another window ends this window's", async () => {
  const r = await repo({ 'a.ts': lines('old') });
  try {
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.handoff.prepare('plan');
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 's', title: 'Version 1' }] }));
    await until(() => steps(review.data).length === 1);
    const shown = planHash(steps(review.data));
    // The agent rewrites the step just before the click, before Prereview reads the file again
    const before = onDisk(review);
    fs.writeFileSync(review.filePath, JSON.stringify({ ...before, walkthrough: { steps: [{ id: 's', title: 'Version 2' }] } }));
    await assert.rejects(review.plan.approve(shown), /changed the plan since/);
    assert.deepStrictEqual([onDisk(review).plan, review.plan.approval], ['draft', undefined]);
    fs.writeFileSync(review.filePath, JSON.stringify(before));
    await review.refresh();
    // Without what the page showed, it is the plan last read that counts, also when a refresh was due
    fs.writeFileSync(review.filePath, JSON.stringify({ ...before, walkthrough: { steps: [{ id: 's', title: 'Version 2' }] } }));
    void review.refresh();
    await assert.rejects(review.plan.approve(), /changed the plan since/);
    fs.writeFileSync(review.filePath, JSON.stringify(before));
    await review.refresh();
    // A double click approves once
    await Promise.all([review.plan.approve(shown), review.plan.approve(shown)]);
    const approvals = () => onDisk(review).threads.flatMap((t: any) => t.comments).filter((c: any) => c.body === PLAN_APPROVED).length;
    assert.deepStrictEqual([approvals(), !!review.plan.approval], [1, true]);
    // Reopened before the agent answers, the approval is taken back
    await review.plan.reopen();
    assert.deepStrictEqual([approvals(), onDisk(review).plan], [0, 'draft']);
    // Once the agent answered it, reopening tells the agent instead
    await review.plan.approve();
    agentWrites(review, (data) => data.threads[0].comments.push({ author: 'agent', body: 'Building.' }));
    await until(() => review.data.threads[0].comments.length === 3);
    await review.plan.reopen();
    assert.deepStrictEqual(onDisk(review).threads[0].comments.map((c: any) => c.body).slice(-2), ['Building.', PLAN_REOPENED]);
    // Rewording the approval doesn't take it back
    await review.plan.approve();
    const { id, comments } = review.data.threads[0];
    await review.editComment(id, comments[comments.length - 1].id, 'I approve the plan. Please add a test too.');
    assert.ok(review.plan.approval);
    // Reopened and approved again in another window, the plan is no longer the one this window approved
    const other = await Review.load(review.filePath, new fake.Memento(), r.root);
    await other.plan.reopen();
    await other.plan.approve();
    other.dispose();
    await other.idle();
    await review.refresh();
    assert.deepStrictEqual([review.plan.phase, review.plan.approval], ['approved', undefined]);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a step is built by changes under it since the approval, or by approved code alone, such as tests written first, but not by changes made before the plan', async () => {
  const r = await repo({ 'a.ts': lines(...numbered(20)), 'shared.ts': lines(...numbered(20)) });
  try {
    // Before the plan: tests the reviewer asked for first, and a change the reviewer didn't view
    r.write('a.test.ts', lines('test one'));
    const early = numbered(20);
    early[0] = 'early';
    r.write('shared.ts', lines(...early));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.handoff.prepare('plan');
    agentWrites(
      review,
      (data) =>
        (data.walkthrough = {
          steps: [
            { id: 'tests', title: 'Tests', code: ['a.test.ts'] },
            { id: 'top', title: 'Top', code: ['shared.ts:1-3'] },
            { id: 'bottom', title: 'Bottom', code: ['shared.ts:15-18'] },
            { id: 'a', title: 'A', code: ['a.ts:5-6'] },
            { id: 'gone', title: 'Gone', code: ['a.ts:10'] },
          ],
        }),
    );
    await until(() => steps(review.data).length === 5 && !!review.progress.coverage());
    await review.setViewed(review.files.filter((f) => f.path === 'a.test.ts'), true);
    await review.plan.approve();
    // The tests were built, and approved, before the plan was
    assert.deepStrictEqual((await review.plan.facts())?.notBuilt, ['top', 'bottom', 'a', 'gone']);
    // The agent builds under `bottom` in the file changed before the plan, and under `a`, drops one step, rewrites one
    // and adds one
    const shared = [...early];
    shared[15] = 'built';
    r.write('shared.ts', lines(...shared));
    const a = numbered(20);
    a[4] = 'five';
    r.write('a.ts', lines(...a));
    agentWrites(review, (data) => {
      data.walkthrough.steps = data.walkthrough.steps.filter((s: any) => s.id !== 'gone');
      data.walkthrough.steps.find((s: any) => s.id === 'a').title = 'A, differently';
      data.walkthrough.steps.push({ id: 'new', title: 'New', code: ['a.ts:5'] });
    });
    await until(() => steps(review.data).some((s) => s.id === 'new'));
    await review.refresh();
    const facts = (await review.plan.facts())!;
    assert.deepStrictEqual(facts.notBuilt, ['top']);
    assert.deepStrictEqual(
      [[...facts.changes.changed.keys()], [...facts.changes.added], facts.changes.dropped.map((d) => [d.number, d.step.id])],
      [['a'], ['new'], [[5, 'gone']]],
    );
    // Of the files changed at approval, only the ones viewed then are approved ones that changed since
    assert.deepStrictEqual(review.plan.changedFiles(), []);
    r.write('a.test.ts', lines('test one', 'weakened'));
    await review.refresh();
    assert.deepStrictEqual(review.plan.changedFiles().map((f) => f.path), ['a.test.ts']);
    const [left] = review.plan.uris(review.plan.changedFiles()[0]);
    assert.strictEqual(JSON.parse(left.query).blob, review.plan.approval!.blobs['a.test.ts']);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('the round that builds the plan is told from the file, so a window that did not approve it flags no step for being built either', async () => {
  const r = await repo({ 'a.ts': lines('old') });
  try {
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.handoff.prepare('plan');
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 's', title: 'S', code: ['a.ts:1'] }] }));
    await until(() => steps(review.data).length === 1);
    await review.plan.approve();
    review.dispose();
    await review.idle();
    const other = await Review.load(review.filePath, new fake.Memento(), r.root);
    await other.handoff.prepare('agent');
    r.write('a.ts', lines('new'));
    await other.refresh();
    assert.strictEqual(other.progress.stepChange(steps(other.data)[0]), undefined);
    other.dispose();
    await other.idle();
  } finally {
    r.cleanup();
  }
});

test('lines removed since the approval build a step, removals before it and other changes in the file do not, and a generated file counts once it changed', async () => {
  const r = await repo({ 's.ts': lines(...numbered(20)), 'd.ts': lines(...numbered(20)), 'package-lock.json': '{}\n' });
  try {
    // Before the plan, a line of s.ts is changed and two of d.ts are removed
    const early = numbered(20);
    early[0] = 'early';
    r.write('s.ts', lines(...early));
    const removed = numbered(20).filter((_, i) => i !== 2 && i !== 3);
    r.write('d.ts', lines(...removed));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.handoff.prepare('plan');
    const plan = [
      { id: 'top', title: 'Top', code: ['s.ts:1-3'] },
      { id: 'del', title: 'Del', code: ['d.ts:2'] },
      { id: 'other', title: 'Other', code: ['d.ts:13-15'] },
      { id: 'lock', title: 'Lock', code: ['package-lock.json'] },
    ];
    agentWrites(review, (data) => (data.walkthrough = { steps: plan }));
    await until(() => steps(review.data).length === 4 && !!review.progress.coverage());
    await review.plan.approve();
    assert.deepStrictEqual((await review.plan.facts())?.notBuilt, ['top', 'del', 'other', 'lock']);
    // The agent removes a line next to the early change, changes another part of d.ts, and regenerates the lock file
    r.write('s.ts', lines(...early.filter((_, i) => i !== 1)));
    const built = [...removed];
    built[13] = 'changed';
    r.write('d.ts', lines(...built));
    r.write('package-lock.json', '{ "lockfileVersion": 3 }\n');
    await review.refresh();
    assert.deepStrictEqual((await review.plan.facts())?.notBuilt, ['del']);
    // While a step can't be read, no approved step counts as dropped
    agentWrites(review, (data) => (data.walkthrough.steps[2] = 'other'));
    await until(() => steps(review.data).length === 3);
    assert.deepStrictEqual((await review.plan.facts())?.changes.dropped, []);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test("Finish, and a new review at the path of one that ended without it, clear what was kept of the old review", async () => {
  const r = await repo({ 'a.ts': lines('old') });
  try {
    r.write('a.ts', lines('new'));
    const state = new fake.Memento();
    const review = await Review.open(r.root, 'main', null, state);
    await review.setViewed(review.files, true);
    await review.handoff.prepare('agent');
    for (const key of ['steps', 'tour', 'checkReports', 'checkRuns', 'checkApprovals', 'plan']) await state.update(`prereview.${key}:${review.filePath}`, { x: 'v' });
    // A review file that vanishes, as when an agent writes it anew, keeps them
    const text = fs.readFileSync(review.filePath, 'utf8');
    fs.rmSync(review.filePath);
    await review.refresh();
    fs.writeFileSync(review.filePath, text);
    review.dispose();
    await review.idle();
    const kept = state.keys().filter((key) => key.endsWith(review.filePath));
    assert.ok(kept.length >= 8 && [`prereview.steps:${review.filePath}`, `prereview.tour:${review.filePath}`].every((key) => kept.includes(key)));
    await deleteReview(review.filePath, state);
    assert.deepStrictEqual(state.keys(), []);
    // A review file deleted without Finish, such as with its worktree, leaves its keys behind
    for (const key of kept) await state.update(key, 'old');
    assert.strictEqual(await createReview(r.root, 'main', null, state), review.filePath);
    assert.deepStrictEqual(state.keys(), []);
  } finally {
    r.cleanup();
  }
});

// Writes the review file as an agent would, and lets Prereview notice
function agentWrites(review: Review, change: (data: any) => void): void {
  const data = onDisk(review);
  change(data);
  fs.writeFileSync(review.filePath, JSON.stringify(data));
  fake.touch(review.filePath);
}

const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);

test('a walkthrough written into the file alone gets its hunks, and the views hear when they arrive', async () => {
  const r = await repo({ 'a.ts': lines(...numbered(30)) });
  try {
    const edited = numbered(30);
    edited[4] = 'five';
    edited[24] = 'twenty-five';
    r.write('a.ts', lines(...edited));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    assert.strictEqual(review.hunks, undefined);
    let withHunks = 0;
    review.onDidChange(() => review.progress.coverage() && withHunks++);
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 'top', title: 'Top', code: ['a.ts:3-6'] }] }));
    await until(() => !!review.progress.coverage());
    const covered = review.progress.coverage()!;
    assert.deepStrictEqual(covered.steps[0].claims, [1]);
    assert.deepStrictEqual(covered.uncovered.map((u) => [u.file.path, u.hunks.map((h) => h.start)]), [['a.ts', [25]]]);
    assert.strictEqual(withHunks, 1);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test("a comment, a reply and a viewed tick don't wait for a refresh asking git, and the tick holds after it", async () => {
  const r = await repo({ 'a.ts': lines('one'), 'b.ts': lines('x') });
  const original = gitModule.hashObjects;
  try {
    r.write('a.ts', lines('two'));
    r.write('b.ts', lines('y'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let waiting = false;
    // Held once the refresh knows which files it notes the versions of; the actions' own hashing goes through
    (gitModule as any).hashObjects = async (...args: Parameters<typeof original>) => {
      if (!args[2]) (waiting = true), await gate;
      return original(...args);
    };
    const refreshed = review.refresh();
    await until(() => waiting);
    const b = () => review.files.find((f) => f.path === 'b.ts')!;
    let done = false;
    const actions = (async () => {
      await review.addThread({ file: 'a.ts', startLine: 1, endLine: 1 }, 'why?');
      await review.reply(review.data.threads[0].id, 'and?');
      await review.setViewed([b()], true);
      done = true;
    })();
    await until(() => done);
    assert.deepStrictEqual([done, review.data.threads[0]?.comments.length, review.viewState(b())], [true, 2, 'viewed']);
    release();
    await Promise.all([refreshed, actions]);
    // The refresh asked git before b.ts was viewed, so it didn't note its version; the tick's stays
    assert.deepStrictEqual([review.viewState(b()), review.data.threads[0].comments.length], ['viewed', 2]);
    review.dispose();
    await review.idle();
  } finally {
    (gitModule as any).hashObjects = original;
    r.cleanup();
  }
});

test('while git works the hunks out again, the views keep the last ones and hear when the new ones arrive', async () => {
  const r = await repo({ 'a.ts': lines(...numbered(30)) });
  const original = gitModule.changedFilesAndPatch;
  try {
    r.write('a.ts', lines('new', ...numbered(30)));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 'top', title: 'Top', code: ['a.ts:1'] }] }));
    await until(() => !!review.progress.coverage());
    const before = review.hunks;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let waiting = false;
    (gitModule as any).changedFilesAndPatch = async (...args: Parameters<typeof original>) => ((waiting = true), await gate, original(...args));
    const seen: unknown[] = [];
    review.onDidChange(() => seen.push(review.hunks));
    r.write('a.ts', lines('newer', 'new', ...numbered(30)));
    const refreshed = review.refresh();
    await until(() => waiting);
    await review.undo();
    assert.strictEqual(review.hunks, before);
    release();
    await refreshed;
    assert.notStrictEqual(review.hunks, before);
    assert.strictEqual(seen.at(-1), review.hunks);
    review.dispose();
    await review.idle();
  } finally {
    (gitModule as any).changedFilesAndPatch = original;
    r.cleanup();
  }
});

test('an edit made while a refresh asks git is in the hunks after the next one', async () => {
  const r = await repo({ 'a.ts': lines(...numbered(30)) });
  const original = gitModule.hashObjects;
  try {
    const edit = (line: number) => r.write('a.ts', lines(...numbered(30).map((l, i) => (i === line - 1 ? 'new' : l))));
    const starts = () => review.hunks?.get('a.ts')?.map((h) => h.start);
    edit(5);
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 'all', title: 'All', code: ['a.ts'] }] }));
    await until(() => !!review.hunks);
    // After git's diff, and before the file gets its id
    (gitModule as any).hashObjects = (...args: Parameters<typeof original>) => (edit(21), original(...args));
    await review.refresh();
    (gitModule as any).hashObjects = original;
    assert.deepStrictEqual(starts(), [5]);
    await review.refresh();
    assert.deepStrictEqual(starts(), [21]);
    review.dispose();
    await review.idle();
  } finally {
    (gitModule as any).hashObjects = original;
    r.cleanup();
  }
});

test("when git can't give the patch, the files still show and the coverage says why", async () => {
  const r = await repo({ 'a.ts': lines('one') });
  const original = gitModule.changedFilesAndPatch;
  try {
    r.write('a.ts', lines('two'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    (gitModule as any).changedFilesAndPatch = () => Promise.reject(new Error('too large'));
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 'all', title: 'All', code: ['a.ts'] }] }));
    await until(() => !!review.coverageError);
    assert.deepStrictEqual([review.coverageError, review.changesError, review.files.map((f) => f.path)], ['too large', undefined, ['a.ts']]);
    (gitModule as any).changedFilesAndPatch = original;
    await review.refresh();
    assert.deepStrictEqual([review.coverageError, review.progress.coverage()?.steps[0].claims], [undefined, [1]]);
    review.dispose();
    await review.idle();
  } finally {
    (gitModule as any).changedFilesAndPatch = original;
    r.cleanup();
  }
});

test('the versions of files at the hand-off are read together, and only once, however many files changed', async () => {
  const files = Array.from({ length: 210 }, (_, i) => `f${i}.ts`);
  const r = await repo(Object.fromEntries(files.map((file) => [file, lines(file)])));
  const original = gitModule.catBlob;
  try {
    const change = (text: string) => files.forEach((file) => r.write(file, lines(file, text)));
    change('one');
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 'all', title: 'All', code: files }] }));
    await until(() => !!review.progress.coverage());
    await review.handoff.prepare('agent');
    change('two');
    let [asked, waiting, together] = [0, 0, 0];
    (gitModule as any).catBlob = async (...args: Parameters<typeof original>) => {
      asked++;
      together = Math.max(together, ++waiting);
      return original(...args).finally(() => waiting--);
    };
    await review.refresh();
    assert.deepStrictEqual([asked, together, review.progress.stepChange(review.progress.placedSteps()[0])?.kind], [210, 210, 'stale']);
    await review.addThread({}, 'Hm');
    await review.refresh();
    assert.strictEqual(asked, 210);
    review.dispose();
    await review.idle();
  } finally {
    (gitModule as any).catBlob = original;
    r.cleanup();
  }
});

test('a mechanical step written into the file is checked, naming another file or other renames checks again, and its mark ticks its files', async () => {
  const r = await repo({ 'a.ts': lines('export function formatPrice() {}', 'other();'), 'b.ts': lines('formatPrice(2);') });
  try {
    r.write('a.ts', lines('export function formatMoney() {}', 'other();'));
    r.write('b.ts', lines('formatMoney(2);', 'more();'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    const rename = { id: 'rename', title: 'Rename', mechanical: true, renames: { formatPrice: 'formatMoney' }, code: ['a.ts'] };
    agentWrites(review, (data) => (data.walkthrough = { steps: [rename, { id: 'b', title: 'B', code: ['b.ts'] }] }));
    await until(() => !!review.progress.coverage());
    assert.deepStrictEqual([...review.progress.coverage()!.checked], [['a.ts', 'looks mechanical']]);
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ ...rename, code: ['a.ts', 'b.ts'] }] }));
    await until(() => !!review.progress.coverage()?.checked.has('b.ts'));
    assert.deepStrictEqual([...review.progress.coverage()!.checked], [['a.ts', 'looks mechanical'], ['b.ts', "can't tell"]]);
    // Marking the step reviewed ticks its files, also the one that looks mechanical
    await review.progress.setStepReviewed(steps(review.data)[0], true);
    assert.deepStrictEqual(review.files.filter((f) => review.viewState(f) === 'viewed').map((f) => f.path), ['a.ts', 'b.ts']);
    agentWrites(review, (data) => (data.walkthrough.steps[0].renames = { formatPrice: 'other' }));
    await until(() => review.progress.coverage()?.checked.get('a.ts') === "can't tell");
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a file whose changes look mechanical stays in the tree, outside the group of generated and lock files', async () => {
  const r = await repo({ 'a.ts': lines('export function formatPrice() {}'), 'yarn.lock': lines('a') });
  try {
    r.write('a.ts', lines('export function formatMoney() {}'));
    r.write('yarn.lock', lines('b'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    const rename = { id: 'rename', title: 'Rename', mechanical: true, renames: { formatPrice: 'formatMoney' }, code: ['a.ts'] };
    agentWrites(review, (data) => (data.walkthrough = { steps: [rename] }));
    await until(() => !!review.progress.coverage()?.checked.size);
    assert.deepStrictEqual([...review.progress.coverage()!.checked], [['a.ts', 'looks mechanical']]);
    const view = new FilesView();
    view.review = review;
    view.refresh();
    const roots = view.getChildren();
    assert.deepStrictEqual(
      roots.map((n) => (n.kind === 'file' ? n.file.path : [n.name, flatten(n.children).map((f) => f.path)])),
      ['a.ts', ['Generated and lock files', ['yarn.lock']]],
    );
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('Changed Files is only sent again when something it shows changed, and redrawn on request', async () => {
  const r = await repo({ 'a.ts': lines('one'), 'b.ts': lines('x') });
  try {
    r.write('a.ts', lines('two'));
    r.write('b.ts', lines('y'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    const view = new FilesView();
    view.review = review;
    let sent = 0;
    view.onDidChangeTreeData(() => sent++);
    view.refresh();
    const a = view.nodeOf('a.ts');
    view.refresh();
    // A comment on no file and an agent reply change nothing in the tree
    await review.addThread({}, 'general');
    view.refresh();
    assert.deepStrictEqual([sent, view.nodeOf('a.ts')], [1, a]);
    await review.addThread({ file: 'a.ts', startLine: 1, endLine: 1 }, 'here');
    view.refresh();
    await review.setViewed([review.files[1]], true);
    view.refresh();
    assert.strictEqual(sent, 3);
    assert.match(view.getTreeItem(view.nodeOf('a.ts')!).description as string, /1 open/);
    view.redraw();
    assert.strictEqual(sent, 4);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('grouped by step, a file is under each step naming it, with ids of its own, and the changes no step claims and generated files after them', async () => {
  const r = await repo({ 'src/a.ts': lines(...numbered(30)), 'src/b.ts': lines('b'), 'c.ts': lines('c'), 'yarn.lock': lines('a') });
  try {
    const edited = numbered(30);
    edited[4] = 'five';
    edited[24] = 'twenty-five';
    r.write('src/a.ts', lines(...edited));
    r.write('src/b.ts', lines('B'));
    r.write('c.ts', lines('C'));
    r.write('yarn.lock', lines('b'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    // The second step's id is what the first step's src/b.ts would get, joining ids with a slash, and it has no title
    const walkthrough = { steps: [{ id: 'one', title: 'One', code: ['src/a.ts:5', 'src/b.ts'] }, { id: 'one/file:src/b.ts', code: ['src/b.ts'] }] };
    agentWrites(review, (data) => (data.walkthrough = walkthrough));
    await until(() => !!review.progress.coverage());
    const view = new FilesView();
    view.review = review;
    view.refresh();
    // The folder tree stays the default
    assert.deepStrictEqual(view.getChildren().map((n) => (n.kind === 'file' ? n.file.path : n.name)), ['src', 'c.ts', 'Generated and lock files']);
    view.grouping = 'step';
    view.refresh();
    const shown = (nodes: ReturnType<FilesView['getChildren']>): unknown[] =>
      nodes.map((n) => (n.kind === 'file' ? n.file.path : [n.name, shown(n.children)]));
    assert.deepStrictEqual(shown(view.getChildren()), [
      ['Step 1 · One', [['src', ['src/a.ts', 'src/b.ts']]]],
      ['Step 2', [['src', ['src/b.ts']]]],
      ['Not in the walkthrough', [['src', ['src/a.ts']], 'c.ts']],
      ['Generated and lock files', ['yarn.lock']],
    ]);
    const all = (nodes: ReturnType<FilesView['getChildren']>): ReturnType<FilesView['getChildren']> => nodes.flatMap((n) => [n, ...(n.kind === 'folder' ? all(n.children) : [])]);
    const ids = all(view.getChildren()).map((n) => view.getTreeItem(n).id);
    assert.strictEqual(new Set(ids).size, ids.length);
    const top = (node: ReturnType<FilesView['getChildren']>[number]) => {
      let up = node;
      while (view.getParent(up)) up = view.getParent(up)!;
      return up.kind === 'folder' ? up.name : undefined;
    };
    // A file is revealed under the step asked for, or for none, under the changes no step claims, and else under its first
    assert.deepStrictEqual(
      [view.nodeOf('src/b.ts', 'one/file:src/b.ts'), view.nodeOf('src/a.ts', null), view.nodeOf('src/b.ts'), view.nodeOf('src/b.ts', 'gone')].map((n) => top(n!)),
      ['Step 2', 'Not in the walkthrough', 'Step 1 · One', 'Step 1 · One'],
    );
    // Steps, their folders and the changes no step claims have no box, as their files can have changes elsewhere
    const boxes = (nodes: ReturnType<FilesView['getChildren']>) => nodes.map((n) => view.getTreeItem(n).checkboxState !== undefined);
    assert.deepStrictEqual(boxes(view.getChildren()), [false, false, false, true]);
    const one = view.getChildren()[0];
    assert.deepStrictEqual(boxes(one.kind === 'folder' ? one.children : []), [false]);
    const uncovered = view.getChildren().find((n) => n.kind === 'folder' && n.name === 'Not in the walkthrough');
    assert.ok(uncovered?.kind === 'folder' && uncovered.children.length);
    // Its folders have no box either; its files do, one by one
    const folders = uncovered.kind === 'folder' ? uncovered.children.filter((n) => n.kind === 'folder') : [];
    assert.ok(folders.length);
    assert.deepStrictEqual(boxes(folders), folders.map(() => false));
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a change of mode alone works the hunks out again', { skip: process.platform === 'win32' }, async () => {
  const r = await repo({ 'old.sh': lines('echo') });
  try {
    await git(r.root, ['mv', 'old.sh', 'run.sh']);
    r.write('.prereview/main...worktree.json', JSON.stringify({ base: 'main', target: null, threads: [], walkthrough: { steps: [{ id: 'a', title: 'A', code: ['run.sh'] }] } }));
    const review = await Review.load(path.join(r.root, '.prereview', 'main...worktree.json'), new fake.Memento());
    const before = review.hunks;
    assert.deepStrictEqual(before?.get('run.sh'), [{ start: 0, added: 0, deleted: 0 }]);
    fs.chmodSync(path.join(r.root, 'run.sh'), 0o755);
    await review.refresh();
    assert.notStrictEqual(review.hunks, before);
    assert.strictEqual(review.files[0].mode, '100755');
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('an edit inside one step flags only that step in a shared file, across hand-offs and a restart, until the agent rewrites it', async () => {
  const r = await repo({ 'a.ts': lines(...numbered(30)), 'b.ts': lines('b') });
  try {
    const a = numbered(30);
    a[4] = 'five';
    a[24] = 'twenty-five';
    r.write('a.ts', lines(...a));
    r.write('b.ts', lines('b', 'c'));
    const state = new fake.Memento();
    const review = await Review.open(r.root, 'main', null, state);
    agentWrites(review, (data) => {
      data.walkthrough = {
        steps: [
          { id: 'top', title: 'Top', code: ['a.ts:4-6'] },
          { id: 'bottom', title: 'Bottom', code: ['a.ts:24-26', 'b.ts'] },
        ],
      };
    });
    await until(() => !!review.progress.coverage());
    const changes = (of: Review) => steps(of.data).map((s) => of.progress.stepChange(s));
    // Before the first hand-off nothing is flagged, also after the reviewer edits a file
    a[5] = 'six';
    r.write('a.ts', lines(...a));
    await review.refresh();
    assert.deepStrictEqual(changes(review), [undefined, undefined]);
    await review.handoff.prepare('agent');
    assert.deepStrictEqual(changes(review), [undefined, undefined]);
    // The agent edits code under the bottom step only
    a[23] = 'twenty-four';
    r.write('a.ts', lines(...a));
    await review.refresh();
    const stale = { kind: 'stale', files: ['a.ts'] };
    assert.deepStrictEqual(changes(review), [undefined, stale]);
    // The flag survives the next hand-off, and a restart
    await review.handoff.prepare('agent');
    assert.deepStrictEqual(changes(review), [undefined, stale]);
    review.dispose();
    await review.idle();
    const reopened = await Review.open(r.root, 'main', null, state);
    assert.deepStrictEqual(changes(reopened), [undefined, stale]);
    // Rewriting the step clears it, also after the next hand-off
    agentWrites(reopened, (data) => (data.walkthrough.steps[1].body = 'Now with twenty-four'));
    await until(() => steps(reopened.data)[1].body !== undefined);
    assert.deepStrictEqual(changes(reopened), [undefined, { kind: 'rewritten' }]);
    await reopened.handoff.prepare('agent');
    assert.deepStrictEqual(changes(reopened), [undefined, undefined]);
    // A step gone since keeps its title for the threads about it
    agentWrites(reopened, (data) => (data.walkthrough.steps = [data.walkthrough.steps[0]]));
    await until(() => steps(reopened.data).length === 1);
    assert.strictEqual(reopened.handoff.stepTitle('bottom'), 'Bottom');
    reopened.dispose();
    await reopened.idle();
  } finally {
    r.cleanup();
  }
});

test('an insertion above an entry keeps it on its code and keeps its mark, also when the agent then updates its lines', async () => {
  const r = await repo({ 'a.ts': lines(...numbered(30)) });
  try {
    const a = numbered(30);
    a[9] = 'ten';
    r.write('a.ts', lines(...a));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 'ten', title: 'Ten', code: ['a.ts:9-11'] }] }));
    await until(() => !!review.progress.coverage());
    await review.handoff.prepare('agent');
    await review.progress.setStepReviewed(steps(review.data)[0], true);
    r.write('a.ts', lines('x', 'y', 'z', ...a));
    await review.refresh();
    const entry = () => review.progress.placedSteps()[0].code[0];
    const state = () => [review.progress.stepState(steps(review.data)[0]), review.progress.stepChange(steps(review.data)[0])];
    assert.deepStrictEqual([entry().startLine, entry().endLine, entry().written], [12, 14, { start: 9, end: 11 }]);
    assert.deepStrictEqual(review.progress.coverage()!.uncovered.map((u) => u.hunks.map((h) => h.start)), [[1]]);
    assert.deepStrictEqual(state(), ['reviewed', undefined]);
    // Its note sits above its code
    const [tour] = await review.progress.tourSteps();
    assert.strictEqual(tour.stops[0].note, 12);
    // A refresh reads the review file again first, and the entry stays there while git works
    const original = gitModule.changedFiles;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let waiting = false;
    (gitModule as any).changedFiles = async (...args: Parameters<typeof original>) => ((waiting = true), await gate, original(...args));
    const refreshed = review.refresh();
    await until(() => waiting);
    (gitModule as any).changedFiles = original;
    assert.strictEqual(entry().startLine, 12);
    release();
    await refreshed;
    // Lines typed above it and not yet saved move a thread there, but not the entry or what it claims
    await review.addThread({ file: 'a.ts', startLine: 13, endLine: 13 }, 'here');
    const covered = review.progress.coverage();
    const doc = { uri: fake.Uri.file(path.join(r.root, 'a.ts')), isDirty: true, getText: () => lines('typed', 'x', 'y', 'z', ...a) };
    fake.workspace.textDocuments.push(doc);
    const moved = new Promise((resolve) => review.onDidChange(resolve));
    fake.editDocument(doc);
    await moved;
    assert.deepStrictEqual([review.position(review.data.threads[0])?.start, entry().startLine, review.progress.coverage()], [14, 12, covered]);
    fake.workspace.textDocuments.splice(fake.workspace.textDocuments.indexOf(doc), 1);
    // The agent then points the step at the lines it is on now
    agentWrites(review, (data) => (data.walkthrough.steps[0].code = ['a.ts:12-14']));
    await until(() => steps(review.data)[0].code[0].startLine === 12);
    assert.deepStrictEqual([entry().startLine, entry().endLine, entry().written], [12, 14, undefined]);
    assert.deepStrictEqual(state(), ['reviewed', undefined]);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a hand-off writes the lines of entries whose code moved back in the form the agent gave, also before a review agent reads, and no other write does', async () => {
  const r = await repo({ 'a.ts': lines(...numbered(30)) });
  try {
    const a = numbered(30);
    a[9] = 'ten';
    a[19] = 'twenty';
    a[24] = 'twenty-five';
    r.write('a.ts', lines(...a));
    // Lines inserted after line 4
    const inserted = (...extra: string[]) => lines(...a.slice(0, 4), ...extra, ...a.slice(4));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    agentWrites(review, (data) => {
      data.walkthrough = {
        steps: [
          { id: 's', title: 'S', code: ['a.ts:9-11', 'a.ts:25', { file: 'a.ts', startLine: 19, endLine: 21, note: 'twenty', extra: 1 }, 'a.ts:2-3'] },
          { id: 'whole', title: 'Whole', code: ['a.ts'] },
          { id: 'gone', title: 'Gone', code: ['a.ts:28-29'] },
          { id: 'other', title: 'Other', code: ['a.ts:6-7'] },
        ],
      };
    });
    await until(() => !!review.progress.coverage());
    await review.handoff.prepare('agent');
    const written = () => onDisk(review).walkthrough.steps.map((s: any) => s.code);
    const before = written();
    // Nothing moved, so the hand-off left the lines alone
    assert.deepStrictEqual(before, [
      ['a.ts:9-11', 'a.ts:25', { file: 'a.ts', startLine: 19, endLine: 21, note: 'twenty', extra: 1 }, 'a.ts:2-3'],
      ['a.ts'],
      ['a.ts:28-29'],
      ['a.ts:6-7'],
    ]);
    // The code of one entry is deleted
    a.splice(27, 2);
    r.write('a.ts', inserted('x', 'y'));
    await review.refresh();
    await review.progress.setTour({ visited: [stopKeys(steps(review.data)[0])[1]] });
    // Other writes leave them as the agent wrote them
    await review.addThread({ file: 'a.ts', startLine: 2, endLine: 2 }, 'why?');
    assert.deepStrictEqual(written(), before);
    // Marking the step takes back its visit, and undo gives it back at the stop's new key
    await review.progress.setStepReviewed(steps(review.data)[0], true);
    // A step the agent rewrote since Prereview last read the file is left as the agent wrote it
    const data = onDisk(review);
    data.walkthrough.steps[3].code = ['a.ts:6-8'];
    fs.writeFileSync(review.filePath, JSON.stringify(data));
    await review.handoff.prepare('reviewAgent');
    // Entries whose lines are all gone or didn't move keep theirs
    const after = [['a.ts:11-13', 'a.ts:27', { file: 'a.ts', startLine: 21, endLine: 23, note: 'twenty', extra: 1 }, 'a.ts:2-3'], ['a.ts'], ['a.ts:28-29'], ['a.ts:6-8']];
    assert.deepStrictEqual(written(), after);
    await review.undo();
    // The step isn't rewritten, its entries go on following their code, and a visit stays with its stop
    const step = () => steps(review.data)[0];
    assert.deepStrictEqual([review.progress.stepChange(step()), review.progress.tour.visited], [undefined, [stopKeys(step())[1]]]);
    r.write('a.ts', inserted('z', 'x', 'y'));
    await review.refresh();
    assert.deepStrictEqual(review.progress.placedSteps()[0].code.map((c) => [c.startLine, c.endLine]), [[12, 14], [28, 28], [22, 24], [2, 3]]);
    await review.handoff.prepare('agent');
    assert.deepStrictEqual(written(), [['a.ts:12-14', 'a.ts:28', { file: 'a.ts', startLine: 22, endLine: 24, note: 'twenty', extra: 1 }, 'a.ts:2-3'], ...after.slice(1)]);
    // The agent's code edit under the step then flags it, as without the write
    a[10] = 'eleven';
    r.write('a.ts', inserted('z', 'x', 'y'));
    await review.refresh();
    assert.deepStrictEqual(review.progress.stepChange(step()), { kind: 'stale', files: ['a.ts'] });
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('an entry in a file the change leaves as it is follows its code and is flagged only for changes under it', async () => {
  const r = await repo({ 'a.ts': lines(...numbered(10)), 'util.ts': lines(...numbered(10)) });
  try {
    const a = numbered(10);
    a[4] = 'five';
    r.write('a.ts', lines(...a));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 's', title: 'S', code: ['a.ts:4-6', 'util.ts:5-8'] }] }));
    await until(() => !!review.progress.coverage());
    await review.handoff.prepare('agent');
    await review.progress.setStepReviewed(steps(review.data)[0], true);
    const util = numbered(10);
    const state = () => {
      const step = steps(review.data)[0];
      const entry = review.progress.placedSteps()[0].code[1];
      return [entry.startLine, entry.endLine, review.progress.stepChange(step), review.progress.stepState(step)];
    };
    // A line added below it and two above it only move it
    r.write('util.ts', lines('x', 'y', ...util, 'z'));
    await review.refresh();
    assert.deepStrictEqual(state(), [7, 10, undefined, 'reviewed']);
    // A change under it flags the step, also after the next hand-off
    util[5] = 'six';
    r.write('util.ts', lines('x', 'y', ...util, 'z'));
    await review.refresh();
    assert.deepStrictEqual(state(), [7, 10, { kind: 'stale', files: ['util.ts'] }, 'changed']);
    await review.handoff.prepare('agent');
    assert.deepStrictEqual(state(), [7, 10, { kind: 'stale', files: ['util.ts'] }, 'changed']);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('an entry and its mark followed over rounds that together change more lines around it than one comparison takes stay on its code', async () => {
  const r = await repo({ 'a.ts': lines(...numbered(3000)) });
  try {
    const a = numbered(3000);
    a[1500] = 'changed';
    r.write('a.ts', lines(...a));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 's', title: 'S', code: ['a.ts:1500-1502'] }] }));
    await until(() => !!review.progress.coverage());
    await review.handoff.prepare('agent');
    await review.progress.setStepReviewed(steps(review.data)[0], true);
    const described = lines(...a);
    const state = () => {
      const step = steps(review.data)[0];
      const entry = review.progress.placedSteps()[0].code[0];
      return [entry.startLine, entry.endLine, entry.lost, review.progress.stepChange(step), review.progress.stepState(step)];
    };
    // Each round the agent replaces 200 lines above it and 200 below, and leaves the step as it is
    const round = async (from: number) => {
      for (let i = from; i < from + 200; i++) a[i] = `${a[i]}, again`;
      r.write('a.ts', lines(...a));
      await review.refresh();
      await review.handoff.prepare('agent');
    };
    for (const from of [0, 200, 400]) {
      await round(from);
      await round(from + 1800);
    }
    assert.deepStrictEqual(state(), [1500, 1502, undefined, undefined, 'reviewed']);
    // A change under it then flags the step for the rounds after
    a[1501] = 'changed again';
    r.write('a.ts', lines(...a));
    await review.refresh();
    const stale = { kind: 'stale', files: ['a.ts'] };
    assert.deepStrictEqual(state(), [1500, 1502, undefined, stale, 'changed']);
    await review.handoff.prepare('agent');
    await round(600);
    assert.deepStrictEqual(state(), [1500, 1502, undefined, stale, 'changed']);
    assert.deepStrictEqual(review.progress.sinceReviewed(steps(review.data)[0]).map((f) => f.path), ['a.ts']);
    // What changed since is shown from the version the agent described, and the one the reviewer marked
    const [left] = review.handoff.describedUris(steps(review.data)[0], 'a.ts');
    assert.strictEqual(await contentProvider.provideTextDocumentContent(left as any), described);
    const [marked] = review.progress.sinceReviewedUris(steps(review.data)[0], review.files[0]);
    assert.strictEqual(await contentProvider.provideTextDocumentContent(marked as any), described);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a hand-off record from before entries were followed places them as written until the next hand-off', async () => {
  const r = await repo({ 'a.ts': lines(...numbered(20)) });
  try {
    const a = numbered(20);
    a[9] = 'ten';
    r.write('a.ts', lines(...a));
    const state = new fake.Memento();
    const review = await Review.open(r.root, 'main', null, state);
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 'ten', title: 'Ten', code: ['a.ts:9-11'] }] }));
    await until(() => !!review.progress.coverage());
    await review.handoff.prepare('agent');
    review.dispose();
    await review.idle();
    // A record as main kept it
    const key = `prereview.handoff:${review.filePath}`;
    const handoff = state.get<any>(key);
    handoff.steps.ten = { hash: handoff.steps.ten.hash, title: 'Ten' };
    await state.update(key, handoff);
    r.write('a.ts', lines('x', ...a));
    const reopened = await Review.open(r.root, 'main', null, state);
    const changes = () => [reopened.progress.placedSteps()[0].code[0].startLine, reopened.progress.stepChange(steps(reopened.data)[0])];
    assert.deepStrictEqual(changes(), [9, undefined]);
    const [left] = reopened.handoff.describedUris(steps(reopened.data)[0], 'a.ts');
    assert.strictEqual(await contentProvider.provideTextDocumentContent(left as any), lines(...a));
    // The next hand-off takes a full record, which the entry then follows
    await reopened.handoff.prepare('agent');
    r.write('a.ts', lines('y', 'x', ...a));
    await reopened.refresh();
    assert.deepStrictEqual(changes(), [10, undefined]);
    reopened.dispose();
    await reopened.idle();
  } finally {
    r.cleanup();
  }
});

test('an entry added in front of a marked step leaves its other entries checked against their own lines', async () => {
  const r = await repo({ 'a.ts': lines(...numbered(20)), 'b.ts': lines(...numbered(10)), 'c.ts': lines('c') });
  try {
    const a = numbered(20);
    a[10] = 'eleven';
    const b = numbered(10);
    b[4] = 'five';
    r.write('a.ts', lines(...a));
    r.write('b.ts', lines(...b));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 's', title: 'S', code: ['a.ts:10-12', 'b.ts:5-6'] }] }));
    await until(() => !!review.progress.coverage());
    await review.progress.setStepReviewed(steps(review.data)[0], true);
    a[11] = 'twelve';
    r.write('a.ts', lines(...a));
    r.write('c.ts', lines('C'));
    agentWrites(review, (data) => data.walkthrough.steps[0].code.unshift('c.ts:1'));
    await until(() => steps(review.data)[0].code.length === 3);
    await review.refresh();
    const step = steps(review.data)[0];
    assert.deepStrictEqual([review.progress.stepState(step), review.progress.sinceReviewed(step).map((f) => f.path)], ['changed', ['c.ts', 'a.ts']]);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a scripted round 2 flags the one step whose code changed, lists the new file, and nothing a followed or fresh step claims', async () => {
  const r = await repo({ 'cart.ts': lines(...numbered(30)), 'api.ts': lines(...numbered(30)) });
  try {
    const cart = numbered(30);
    cart[9] = 'ten';
    cart[19] = 'twenty';
    const api = numbered(30);
    api[19] = 'twenty';
    r.write('cart.ts', lines(...cart));
    r.write('api.ts', lines(...api));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    agentWrites(review, (data) => {
      data.walkthrough = {
        steps: [
          { id: 'cart', title: 'Cart', code: ['cart.ts:8-12'] },
          { id: 'total', title: 'Total', code: ['cart.ts:19-21'] },
          { id: 'api', title: 'API', code: ['api.ts:20'] },
        ],
      };
    });
    await until(() => !!review.progress.coverage());
    assert.deepStrictEqual(review.progress.coverage()!.uncovered, []);
    await review.handoff.prepare('agent');
    // Round 2: lines added inside the cart step and its first line changed, lines added above the total step in the
    // same file, a rewritten API step with an edit in its own file, and a new file
    cart[7] = 'eight';
    cart.splice(10, 0, 'eleven', 'twelve');
    api[21] = 'twenty-two';
    r.write('cart.ts', lines(...cart));
    r.write('api.ts', lines(...api));
    r.write('fixtures.ts', lines('a', 'b'));
    agentWrites(review, (data) => (data.walkthrough.steps[2] = { id: 'api', title: 'API, with retries', code: ['api.ts:20-22'] }));
    await until(() => steps(review.data)[2].title === 'API, with retries');
    await review.refresh();
    const list = steps(review.data);
    assert.deepStrictEqual(list.map((s) => review.progress.stepChange(s)), [{ kind: 'stale', files: ['cart.ts'] }, undefined, { kind: 'rewritten' }]);
    assert.deepStrictEqual(review.progress.coverage()!.uncovered.map((u) => u.file.path), ['fixtures.ts']);
    // Updating only its lines places it as written and leaves it flagged until the next hand-off
    agentWrites(review, (data) => (data.walkthrough.steps[0].code = ['cart.ts:8-14']));
    await until(() => steps(review.data)[0].code[0].endLine === 14);
    await review.refresh();
    const cartEntry = review.progress.placedSteps()[0].code[0];
    assert.deepStrictEqual([cartEntry.startLine, cartEntry.endLine], [8, 14]);
    assert.deepStrictEqual(review.progress.stepChange(steps(review.data)[0]), { kind: 'stale', files: ['cart.ts'] });
    await review.handoff.prepare('agent');
    assert.strictEqual(review.progress.stepChange(steps(review.data)[0]), undefined);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a review without a walkthrough has no steps to count', async () => {
  const r = await repo({ 'a.ts': lines('old') });
  try {
    r.write('a.ts', lines('new'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    assert.deepStrictEqual(review.progress.counts(), { reviewed: 0, total: 0 });
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a comment on a step is a thread about it, without a file', async () => {
  const r = await repo({ 'a.ts': lines('old') });
  try {
    r.write('a.ts', lines('new'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    await review.addThread({ step: 'cart' }, 'question: why one code?');
    const [thread] = onDisk(review).threads;
    assert.deepStrictEqual([thread.step, thread.file, review.data.threads[0].step], ['cart', undefined, 'cart']);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('marking a step reviewed ticks the files it completes, undo takes both back, and the mark holds until its code changes', async () => {
  const r = await repo({ 'cart.ts': lines(...numbered(30)), 'api.ts': lines(...numbered(10)) });
  try {
    const cart = numbered(30);
    cart[4] = 'five';
    cart[24] = 'twenty-five';
    r.write('cart.ts', lines(...cart));
    r.write('api.ts', lines('new', ...numbered(10)));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    agentWrites(review, (data) => {
      data.walkthrough = {
        steps: [
          { id: 'a', title: 'A', code: ['cart.ts:5'] },
          { id: 'b', title: 'B', code: ['cart.ts:25', 'api.ts'] },
        ],
      };
    });
    await until(() => !!review.progress.coverage());
    const step = (id: string) => steps(review.data).find((s) => s.id === id)!;
    const viewed = () => review.files.filter((f) => review.viewState(f) === 'viewed').map((f) => f.path);
    // The mark forgets the tour's visits to the step, also those from before the agent rewrote an entry, so a later
    // tour of it visits each stop again; undo brings them back
    const visit = (await review.progress.tourSteps())[0].stops[0].key;
    const rewritten = stopKeys({ ...step('a'), code: [{ file: 'cart.ts', note: 'old' }] })[0];
    await review.progress.setTour({ stop: visit, visited: [visit, rewritten] });
    await review.progress.setStepReviewed(step('a'), true);
    assert.deepStrictEqual(review.progress.tour.visited, []);
    await review.undo();
    assert.deepStrictEqual([review.progress.stepState(step('a')), review.progress.tour.visited], ['unreviewed', [visit, rewritten]]);
    await review.progress.setStepReviewed(step('a'), true);
    // cart.ts waits for step b
    assert.deepStrictEqual([review.progress.stepState(step('a')), review.progress.stepState(step('b')), viewed()], ['reviewed', 'unreviewed', []]);
    await review.progress.setStepReviewed(step('b'), true);
    assert.deepStrictEqual(viewed(), ['api.ts', 'cart.ts']);
    await review.undo();
    assert.deepStrictEqual([review.progress.stepState(step('a')), review.progress.stepState(step('b')), viewed()], ['reviewed', 'unreviewed', []]);
    // An edit to a marked step's file elsewhere leaves the mark, and one under its entries leaves the step changed
    // since reviewed, showing what changed since
    cart[5] = 'six';
    r.write('cart.ts', lines(...cart));
    await review.refresh();
    assert.strictEqual(review.progress.stepState(step('a')), 'reviewed');
    cart[4] = 'FIVE';
    r.write('cart.ts', lines(...cart));
    await review.refresh();
    assert.strictEqual(review.progress.stepState(step('a')), 'changed');
    const [file] = review.progress.sinceReviewed(step('a'));
    assert.strictEqual(await contentProvider.provideTextDocumentContent(review.progress.sinceReviewedUris(step('a'), file)[0]), lines(...cart.slice(0, 4), 'five', 'line 6', ...cart.slice(6)));
    // Its stops are then only in the files that changed, shown since the mark
    const [first] = await review.progress.tourSteps();
    assert.deepStrictEqual(first.stops.map((s) => [s.file, s.since, review.progress.tour.visited.includes(s.key)]), [['cart.ts', true, false]]);
    await review.progress.setStepReviewed(step('a'), false);
    assert.strictEqual(review.progress.stepState(step('a')), 'unreviewed');
    // Marks set at the same time both hold
    await Promise.all([review.progress.setStepReviewed(step('a'), true), review.progress.setStepReviewed(step('b'), true)]);
    assert.deepStrictEqual([review.progress.stepState(step('a')), review.progress.stepState(step('b'))], ['reviewed', 'reviewed']);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a change no step claims stays visited while it only moves, and comes back when it changes', async () => {
  const r = await repo({ 'a.ts': lines(...numbered(20)), 'promo.ts': lines(...numbered(20)) });
  try {
    r.write('a.ts', lines('new', ...numbered(20)));
    const promo = numbered(20);
    promo[9] = 'ten';
    r.write('promo.ts', lines(...promo));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 'a', title: 'A', code: ['a.ts'] }] }));
    await until(() => !!review.progress.coverage());
    const rest = async () => (await review.progress.tourSteps()).find((t) => !t.step)!;
    const [stop] = (await rest()).stops;
    assert.deepStrictEqual([stop.file, stop.note, stop.line], ['promo.ts', 9, 10]);
    // The changes no step claims count toward progress like a step
    assert.deepStrictEqual(review.progress.counts(), { reviewed: 0, total: 2 });
    await review.progress.setTour({ stop: stop.key, visited: [stop.key] });
    assert.strictEqual((await rest()).reviewed, true);
    assert.deepStrictEqual(review.progress.counts(), { reviewed: 1, total: 2 });
    const visited = async () => (await rest()).stops.map((s) => [s.line, review.progress.tour.visited.includes(s.key)]);
    r.write('promo.ts', lines('top', ...promo));
    await review.refresh();
    assert.deepStrictEqual(await visited(), [[1, false], [11, true]]);
    promo[9] = 'TEN';
    r.write('promo.ts', lines('top', ...promo));
    await review.refresh();
    assert.deepStrictEqual(await visited(), [[1, false], [11, false]]);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test("nothing waits for VS Code to store a review's state", { timeout: 30_000 }, async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('one', 'two'));
    const state = new fake.StalledMemento();
    const review = await Review.open(r.root, 'main', null, state);
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 'a', title: 'A', code: ['a.ts:2'] }] }));
    await until(() => !!review.progress.coverage());
    const a = review.files.find((f) => f.path === 'a.ts')!;
    await review.setViewed([a], true);
    await review.setViewed([a], false);
    await review.undo();
    assert.strictEqual(review.viewState(a), 'viewed');
    await review.addThread({ file: 'a.ts', startLine: 2, endLine: 2 }, 'why two?');
    await review.progress.setStepReviewed(steps(review.data)[0], true);
    await review.progress.setTour({ visited: [] });
    await review.handoff.prepare('agent');
    review.dispose();
    await review.idle();
    await deleteReview(review.filePath, state);
    assert.deepStrictEqual(state.keys(), []);
  } finally {
    r.cleanup();
  }
});

test('the Reviews list is only drawn again when what it shows changed', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  const root = await repoRoot(r.root);
  const view = new ReviewsView();
  let drawn = 0;
  let read = 0;
  view.onDidChangeTreeData(() => drawn++);
  view.onDidRead(() => read++);
  try {
    const filePath = await createReview(root, 'main', null, new fake.Memento());
    await view.setRoots([root]);
    assert.strictEqual(drawn, 1);
    const reply = (body: string) =>
      fs.writeFileSync(filePath, JSON.stringify({ ...JSON.parse(fs.readFileSync(filePath, 'utf8')), title: 'Fix rounding', threads: [{ id: 't1', comments: [{ author: 'agent', body }] }] }));
    reply('one');
    await view.refresh();
    assert.strictEqual(drawn, 2);
    // The same number of threads awaiting you, so the list looks the same, but it has the new comment
    reply('two');
    await view.refresh();
    assert.deepStrictEqual([drawn, read, view.entries[0].data.threads[0].comments[0].body], [2, 3, 'two']);
    view.setActive(filePath);
    view.setActive(filePath);
    assert.strictEqual(drawn, 3);
    const item = view.getTreeItem(view.entries[0]);
    assert.strictEqual(item.description, 'active · 1 awaiting you');
    assert.match(item.tooltip as string, /main ↔ working tree/);
  } finally {
    view.dispose();
    r.cleanup();
  }
});

test("Changed Files is drawn again when only the steps in a file's tooltip change", async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('one', 'two'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    agentWrites(review, (data) => (data.walkthrough = { steps: [{ id: 'a', title: 'Old title', code: [{ file: 'a.ts', startLine: 2, endLine: 2, note: 'New return value' }] }] }));
    await until(() => !!review.progress.coverage());
    const view = new FilesView();
    let drawn = 0;
    view.onDidChangeTreeData(() => drawn++);
    view.review = review;
    view.refresh();
    agentWrites(review, (data) => (data.walkthrough.steps[0].title = 'New title'));
    await until(() => steps(review.data)[0].title === 'New title');
    view.refresh();
    const item = view.getTreeItem(view.getChildren()[0]);
    assert.strictEqual(drawn, 2);
    assert.strictEqual(item.description, '+1');
    assert.match((item.tooltip as { value: string }).value, /Step 1 · New title, line 2: New return value/);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});

test('a changed file opens its diff in the window, and Changed Files is only drawn again when what it shows changed', async () => {
  const r = await repo({ 'a.ts': lines('one') });
  try {
    r.write('a.ts', lines('one', 'two'));
    const review = await Review.open(r.root, 'main', null, new fake.Memento());
    const a = review.files.find((f) => f.path === 'a.ts')!;
    const view = new FilesView();
    let drawn = 0;
    view.onDidChangeTreeData(() => drawn++);
    view.review = review;
    view.refresh();
    const [node] = view.getChildren();
    assert.deepStrictEqual(view.getTreeItem(node).command, {
      command: 'vscode.diff',
      title: 'Open Diff',
      arguments: [...review.diffUris(a), review.diffTitle(a), { preview: true }],
    });
    view.refresh();
    await review.addThread({}, 'Looks good overall');
    view.refresh();
    // Not drawn again, so VS Code keeps the nodes it has, which still work
    assert.strictEqual(drawn, 1);
    assert.deepStrictEqual([view.getChildren()[0] === node, view.getTreeItem(node).id], [true, 'file:a.ts']);
    await review.setViewed([a], true);
    view.refresh();
    view.refresh();
    assert.strictEqual(drawn, 2);
    // After a click on a checkbox that didn't take
    view.redraw();
    assert.strictEqual(drawn, 3);
    // A click during the tour leaves it, which takes the extension host
    view.touring = true;
    view.refresh();
    const [touring] = view.getChildren();
    assert.deepStrictEqual([drawn, view.getTreeItem(touring).command], [4, { command: 'prereview.openDiff', title: 'Open Diff', arguments: [touring] }]);
    review.dispose();
    await review.idle();
  } finally {
    r.cleanup();
  }
});
