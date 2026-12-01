import './stubVscode';
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import * as fake from './fakeVscode';
import { Checks, CheckTone, agentText, checkRow, checksSummary, codeVersion } from '../checks';
import { git } from '../git';
import { Check } from '../model';
import { Review, checkReportsKey, createReview } from '../review';
import { allReviews } from '../reviewsView';

const GIT = [2, 54];

// A repository with `base` committed on main and the review folder ignored, as Prereview leaves it
async function repo(base: Record<string, string>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prereview-')));
  const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
  await git(root, ['init', '-q', '-b', 'main']);
  await git(root, ['config', 'user.email', 't@t']);
  await git(root, ['config', 'user.name', 't']);
  for (const [file, text] of Object.entries(base)) write(file, text);
  await git(root, ['add', '.']);
  await git(root, ['commit', '-qm', 'base']);
  fs.mkdirSync(path.join(root, '.prereview'));
  write('.prereview/.gitignore', '*\n');
  return { root, write, cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }) };
}

// Symlinks and the executable bit need a system that has them
test('the code version changes with the code and its modes, but not when it is staged or committed', { skip: process.platform === 'win32' }, async () => {
  const r = await repo({ 'old.txt': 'same\n', 'run.sh': 'echo\n' });
  try {
    await git(r.root, ['checkout', '-qb', 'feat']);
    const version = () => codeVersion(r.root, { base: 'main', target: null }, GIT);
    const start = await version();
    r.write('a.txt', 'a\n');
    assert.notStrictEqual(await version(), start);
    fs.rmSync(path.join(r.root, 'a.txt'));
    assert.strictEqual(await version(), start);
    fs.chmodSync(path.join(r.root, 'run.sh'), 0o755);
    assert.notStrictEqual(await version(), start);
    fs.chmodSync(path.join(r.root, 'run.sh'), 0o644);
    // A file deleted and added under another name, an untracked symlink, and an executable where git ignores modes
    fs.renameSync(path.join(r.root, 'old.txt'), path.join(r.root, 'new.txt'));
    fs.symlinkSync('new.txt', path.join(r.root, 'link'));
    fs.writeFileSync(path.join(r.root, 'tool.sh'), 'echo\n', { mode: 0o755 });
    await git(r.root, ['config', 'core.fileMode', 'false']);
    const untracked = await version();
    await git(r.root, ['add', '-A']);
    assert.strictEqual(await version(), untracked);
    await git(r.root, ['commit', '-qm', 'feat']);
    assert.strictEqual(await version(), untracked);
  } finally {
    r.cleanup();
  }
});

test('reports are stamped with the code on disk when first read, in every review, and only in the open one before git 2.41', async () => {
  const r = await repo({ 'a.ts': 'a\n', 'package.json': '{"scripts":{"test":"node t"}}\n' });
  const wt = `${r.root}-wt`;
  try {
    await git(r.root, ['worktree', 'add', '-q', '-b', 'agent', wt]);
    const state = new fake.Memento();
    const open = await Review.open(r.root, 'main', null, state);
    const other = await createReview(r.root, 'main', 'agent', state);
    const report = (filePath: string, checks: object[]) => fs.writeFileSync(filePath, JSON.stringify({ ...JSON.parse(fs.readFileSync(filePath, 'utf8')), checks }));
    const checks = new Checks(state, Promise.resolve(GIT));
    const read = async (c = checks) => {
      await open.refresh();
      await c.read(r.root, (await allReviews(r.root)).entries, open);
    };
    const rows = async (review: Review) => (await checks.view(review)).rows.map((row) => [row.name, row.tone, row.status]);
    const old = { name: 'Old', command: 'npm test', result: 'passed' };
    report(open.filePath, [old]);
    await read();
    assert.deepStrictEqual(await rows(open), [['Old', 'outdated', 'Reported before Prereview started']]);

    // Code changed in the background, before the agent reports: the report is about the code now
    r.write('a.ts', 'b\n');
    const lint = { name: 'Lint', command: 'npm run lint', result: 'failed', ranAt: '2026-11-30T10:00:00Z' };
    report(open.filePath, [old, lint, { name: 'E2E', command: 'npm run e2e', result: 'not run' }]);
    report(other, [{ name: 'Tests', command: 'npm test', result: 'passed' }]);
    await read();
    assert.deepStrictEqual(await rows(open), [
      ['Old', 'outdated', 'Reported before Prereview started'],
      ['Lint', 'failing', 'Reported failed by the agent'],
      ['E2E', 'notRun', 'Not run here'],
    ]);
    assert.strictEqual((await checks.view(open)).summary, '1 failing · 1 not run · 1 out of date');
    const agent = await Review.load(other, state, r.root);
    await checks.update(agent);
    assert.deepStrictEqual(await rows(agent), [['Tests', 'reported', 'Reported passed by the agent']]);
    agent.dispose();

    // The code changes: reports go out of date, except one nobody ran, and stay so through Prereview's own write
    r.write('a.ts', 'c\n');
    r.write('package.json', '{"scripts":{"test":"node t --skip"}}\n');
    await read();
    await open.addThread({}, 'Why?');
    await read();
    assert.deepStrictEqual((await rows(open)).map((row) => row[1]), ['outdated', 'outdated', 'notRun']);
    assert.deepStrictEqual((await checks.view(open)).edits, [{ file: 'package.json', label: 'package.json', detail: 'test' }]);

    // Before git 2.41, a review that isn't open waits until it is
    const older = new Checks(state, Promise.resolve([2, 40]));
    await read(older);
    report(other, [{ name: 'Tests', command: 'npm test', result: 'passed', ranAt: '2026-11-30T11:00:00Z' }]);
    await read(older);
    assert.strictEqual(Object.keys(state.get<object>(checkReportsKey(other))!).length, 1);
    const opened = await Review.load(other, state, r.root);
    await older.update(opened);
    assert.strictEqual(Object.keys(state.get<object>(checkReportsKey(other))!).length, 2);
    opened.dispose();
    open.dispose();
  } finally {
    fs.rmSync(wt, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    r.cleanup();
  }
});

test("the open review's reports are stamped from the file just read, and its rows keep their version while it is taken again", async () => {
  const r = await repo({ 'a.ts': 'a\n' });
  try {
    const state = new fake.Memento();
    const open = await Review.open(r.root, 'main', null, state);
    const checks = new Checks(state, Promise.resolve(GIT));
    const read = async () => checks.read(r.root, (await allReviews(r.root)).entries, open);
    const report = (check: object) => fs.writeFileSync(open.filePath, JSON.stringify({ ...JSON.parse(fs.readFileSync(open.filePath, 'utf8')), checks: [check] }));
    const tones = async () => (await checks.view(open)).rows.map((row) => row.tone);
    await read();
    r.write('a.ts', 'b\n');
    report({ name: 'Tests', command: 'npm test', result: 'passed' });
    // The open review hasn't read the file yet, and the code changes before it does
    await read();
    r.write('a.ts', 'c\n');
    await open.refresh();
    await checks.update(open);
    assert.deepStrictEqual(await tones(), ['outdated']);

    report({ name: 'Tests', command: 'npm test', result: 'passed', ranAt: '2026-11-30T10:00:00Z' });
    await open.refresh();
    await read();
    assert.deepStrictEqual(await tones(), ['reported']);
    const taking = checks.update(open);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(await tones(), ['reported']);
    await taking;
    open.dispose();
  } finally {
    r.cleanup();
  }
});

test('each reported check is one row, counted once, and a check nobody ran is never out of date', () => {
  const check = (result: Check['result'], command?: string): Check => ({ name: 'N', command, result });
  const row = (c: Check, stamp?: string, current?: string) => [checkRow(c, stamp, current).tone, checkRow(c, stamp, current).status];
  assert.deepStrictEqual(
    [
      row(check('passed', 'npm test'), 'v1', 'v1'),
      row(check('passed'), 'v1', 'v1'),
      row(check('failed', 'npm test'), 'v1', 'v1'),
      row(check('passed', 'npm test'), 'v1', 'v2'),
      row(check('passed', 'npm test'), 'before start', 'v1'),
      row(check('passed', 'npm test'), undefined, 'v1'),
      row(check('failed', 'npm test'), 'v1', undefined),
      row(check('passed', 'npm test'), 'before start', undefined),
      row(check('not run', 'npm test'), 'v1', 'v2'),
      row(check('not run')),
    ],
    [
      ['reported', 'Reported passed by the agent'],
      ['reported', 'By hand · reported passed by the agent'],
      ['failing', 'Reported failed by the agent'],
      ['outdated', 'Out of date · reported passed by the agent'],
      ['outdated', 'Reported before Prereview started'],
      ['pending', 'Pending'],
      ['pending', 'Pending'],
      ['outdated', 'Reported before Prereview started'],
      ['notRun', 'Not run here'],
      ['notRun', 'Not tried'],
    ],
  );
  const tones: CheckTone[] = ['reported', 'failing', 'reported', 'notRun', 'outdated', 'pending'];
  assert.strictEqual(checksSummary(tones, 1), '1 failing · 2 reported · 1 not run · 1 out of date · 2 other');
  assert.deepStrictEqual([checksSummary([], 0), checksSummary([], 1)], ['Nothing reported yet', '1 other']);
});

test('agent text shows control and format characters and line separators as escapes, and names stay one short line', () => {
  assert.strictEqual(agentText('a\u0085b c d؜e⁠f\u009Bg\nh\u{E0041}'), 'a\\u0085b\\u2028c\\u2029d\\u061Ce\\u2060f\\u009Bg\\nh\\u{E0041}');
  const row = checkRow({ name: ' Unit  \t tests ', command: 'npm test rm -rf ~', result: 'passed', note: 'ok‮' }, 'v', 'v');
  assert.deepStrictEqual([row.name, row.command, row.note], ['Unit \\t tests\\u2028', 'npm test\\u2028rm -rf ~', 'ok\\u202E']);
  const long = checkRow({ name: 'x'.repeat(150), result: 'passed' }, 'v', 'v').name;
  assert.deepStrictEqual([long.length, long.endsWith('…')], [100, true]);
});
