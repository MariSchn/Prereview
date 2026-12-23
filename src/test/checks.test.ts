import './stubVscode';
import { removeDir, tempDir } from './temp';
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import * as fake from './fakeVscode';
import {
  Checks,
  Run,
  agentText,
  approvalDialog,
  checkRow,
  checkShell,
  checksSummary,
  exitOutcome,
  failureDraft,
  pathRefusal,
  refusal,
  taskLabel,
  unreportedRow,
  withRun,
} from '../checks';
import { codeState } from '../code';
import { Controller } from '../controller';
import { git, gitVersion, hasAttrSource } from '../git';
import { Check, tildify } from '../model';
import { Review, createReview, deleteReview } from '../review';
import { allReviews } from '../reviewsView';
import { checkApprovalsKey, checkReportsKey } from '../state';
import { CheckRow, CheckTone } from '../webview/protocol';

const GIT = [2, 54];

// A repository with `base` committed on main and the review folder ignored, as Prereview leaves it
async function repo(base: Record<string, string>) {
  // The native realpath expands Windows' short names (RUNNER~1), as git does
  const root = tempDir();
  const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
  await git(root, ['init', '-q', '-b', 'main']);
  await git(root, ['config', 'user.email', 't@t']);
  await git(root, ['config', 'user.name', 't']);
  for (const [file, text] of Object.entries(base)) write(file, text);
  await git(root, ['add', '.']);
  await git(root, ['commit', '-qm', 'base']);
  fs.mkdirSync(path.join(root, '.prereview'));
  write('.prereview/.gitignore', '*\n');
  return { root, write, cleanup: () => removeDir(root) };
}

// Symlinks and the executable bit need a system that has them
test('the code version changes with the code and its modes, but not when it is staged or committed', { skip: process.platform === 'win32' }, async () => {
  const r = await repo({ 'old.txt': 'same\n', 'run.sh': 'echo\n' });
  try {
    await git(r.root, ['checkout', '-qb', 'feat']);
    const version = async () => (await codeState(r.root, { base: 'main', target: null }, GIT)).version;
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
      await c.read((await allReviews(r.root)).entries, open);
    };
    const rows = async (review: Review) => (await checks.view(review)).rows.map((row) => [row.name, row.tone, row.status]);
    const old = { name: 'Old', command: 'npm test', result: 'passed' };
    report(open.filePath, [old]);
    await read();
    assert.deepStrictEqual(await rows(open), [['Old', 'outdated', 'Reported passed before Prereview started']]);

    // Code changed in the background, before the agent reports: the report is about the code now
    r.write('a.ts', 'b\n');
    const lint = { name: 'Lint', command: 'npm run lint', result: 'failed', ranAt: '2026-11-30T10:00:00Z' };
    report(open.filePath, [old, lint, { name: 'E2E', command: 'npm run e2e', result: 'not run' }]);
    report(other, [{ name: 'Tests', command: 'npm test', result: 'passed' }]);
    await read();
    assert.deepStrictEqual(await rows(open), [
      ['Old', 'outdated', 'Reported passed before Prereview started'],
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
    await opened.idle();
    open.dispose();
    await open.idle();
  } finally {
    removeDir(wt);
    r.cleanup();
  }
});

test("the open review's reports are stamped from the file just read, and its rows keep their version while it is taken again", async () => {
  const r = await repo({ 'a.ts': 'a\n' });
  try {
    const state = new fake.Memento();
    const open = await Review.open(r.root, 'main', null, state);
    const checks = new Checks(state, Promise.resolve(GIT));
    const read = async () => checks.read((await allReviews(r.root)).entries, open);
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
    // The version is the one its refresh took, so git isn't asked for it a second time
    await git(r.root, ['branch', '-m', 'main', 'gone']);
    await checks.update(open);
    assert.deepStrictEqual([await tones(), (await checks.view(open)).error], [['reported'], undefined]);
    open.dispose();
    await open.idle();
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
      ['outdated', 'Reported passed before Prereview started'],
      ['pending', 'Pending · reported passed by the agent'],
      ['pending', 'Pending · reported failed by the agent'],
      ['outdated', 'Reported passed before Prereview started'],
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

test('a command runs only if it runs as it reads and its exit code is the result', () => {
  const refused = (command: string, windows = false, extra: Partial<Check> = {}) => refusal({ name: 'N', command, result: 'passed', ...extra }, windows);
  for (const command of ['npm test 2>&1 | tail -30', 'npm test; true', 'npm test || true', 'npm test &> out.log', 'npm test & true', 'exec npm test', 'cd sub && exec npm test']) {
    assert.ok(refused(command), command);
  }
  assert.match(refused('npm test\u2028rm -rf ~')!, /hidden character/);
  assert.match(refused('npm test\u009B')!, /hidden character/);
  assert.match(refused('npm\u00a0test')!, /not a plain space/);
  assert.match(refused('echo ${command:workbench.action.reloadWindow}')!, /\$\{/);
  assert.match(refused(`npm test ${'x'.repeat(500)}`)!, /500/);
  for (const command of ['cd sub && npm test', 'npm test 2>&1', 'grep "a|b" x', "echo 'a;b'", 'npm test > out.log', 'npm run exec-tests']) assert.strictEqual(refused(command), undefined, command);
  // cmd.exe quotes only with double quotes
  assert.ok(refused("echo 'a|b'", true));
  assert.match(refused('npm test', false, { unapplied: ['cwd'] })!, /cd <folder> &&/);
  assert.doesNotMatch(refused('npm test', false, { unapplied: ['env'] })!, /cd <folder>/);
  assert.match(pathRefusal('/tmp/a${b}', false)!, /\$\{/);
  assert.match(pathRefusal('/tmp/a\u0007b', false)!, /hidden/);
  assert.match(pathRefusal('\\\\server\\share\\repo', true)!, /network folder/);
  assert.strictEqual(pathRefusal('/home/me/repo', false), undefined);
});

test('checks run in a fixed shell with CI set, and each exit code means one outcome', () => {
  const unix = checkShell(false, undefined, (file) => file === '/bin/bash');
  assert.deepStrictEqual(unix, {
    executable: '/bin/bash',
    shellArgs: ['-c', 'trap "exit 130" INT; trap "exit 143" TERM; trap "exit 131" QUIT; eval "$1"; exit', 'prereview'],
    env: { CI: 'true', npm_config_yes: 'false' },
  });
  assert.strictEqual(checkShell(false, undefined, () => false).executable, '/bin/sh');
  assert.deepStrictEqual(checkShell(true, 'D:\\Windows', () => false), {
    executable: 'D:\\Windows\\System32\\cmd.exe',
    shellArgs: ['/d', '/c'],
    env: { CI: 'true', npm_config_yes: 'false', NoDefaultCurrentDirectoryInExePath: '1' },
  });
  const outcomes = (windows: boolean, codes: (number | undefined)[]) => codes.map((code) => exitOutcome(code, windows).outcome);
  assert.deepStrictEqual(outcomes(false, [0, 1, 2, 137, 134, 127, 126, 130, 131, 143, undefined]), [
    'passed', 'failed', 'failed', 'failed', 'failed', 'couldntRun', 'couldntRun', 'noResult', 'noResult', 'noResult', 'noResult',
  ]);
  assert.deepStrictEqual(outcomes(true, [0, 1, 9009, 127, 3221225786, -1073741510, 130]), ['passed', 'failed', 'couldntRun', 'failed', 'noResult', 'noResult', 'failed']);
});

test('task labels are agent text on one line without brackets, and the failure draft says where it ran', () => {
  assert.strictEqual(taskLabel('[Unit](command:x)  tests\u2028', 0), 'Unit(command:x) tests\\u2028');
  assert.strictEqual(taskLabel('[]', 2), 'Check 3');
  assert.strictEqual(taskLabel('y'.repeat(150), 0).length, 100);
  assert.strictEqual(
    failureDraft('npm test', path.join(os.homedir(), 'code', 'shop'), 1),
    `blocking: \`npm test\` fails on the current code. I ran it with CI=true in the root of \`${path.join('~', 'code', 'shop')}\`, and it exited with code 1. Run it, fix the failure and report the result in \`checks\`.`,
  );
  assert.match(failureDraft('echo `x`', '/r', 2), /^blocking: `` echo `x` `` fails/);
});

test('the approval dialog shows the warning, its reach and the changes to how checks run before at most 10 commands, within a budget', () => {
  const asks = Array.from({ length: 12 }, (_, i) => ({ command: `npm run c${i}` }));
  const one = approvalDialog(asks, '/repo', [{ file: 'package.json', runs: true, values: [['test', '"vitest run"', '"vitest run --exclude x"']] }, { file: 'vitest.config.ts', runs: false }], true);
  assert.strictEqual(one.message, 'Run 10 checks the agent reported, in /repo?');
  assert.deepStrictEqual(one.commands, asks.slice(0, 10).map((a) => a.command));
  const parts = one.detail.split('\n\n');
  assert.match(parts[0], /^Checks run the change's code/);
  assert.match(parts[1], /^This approval lasts for the review.*when another branch is checked out here\.$/);
  assert.deepStrictEqual(parts[2].split('\n'), ['This change edits how checks run:', '  package.json', '    test: "vitest run" → "vitest run --exclude x"', '  vitest.config.ts']);
  assert.match(parts[3], /^Commands:\n  npm run c0\n/);
  assert.match(parts[3], /The next Run checks asks for 2 more\.$/);
  assert.doesNotMatch(approvalDialog(asks.slice(10), '/repo', [], false).detail, /another branch|edits how checks run/);

  // Files that decide what runs come first and are cut only past the budget, keeping room for one command; config
  // files are cut after 10
  const long = { command: `npm test ${'x'.repeat(480)}`, reason: 'Needs\u2028a token' };
  const scripts = Array.from({ length: 8 }, (_, i) => ({ file: `p${i}/package.json`, runs: true, values: [['test', JSON.stringify('a'.repeat(150)), JSON.stringify('b'.repeat(150))] as [string, string, string]] }));
  const config = Array.from({ length: 12 }, (_, i) => ({ file: `c${i}.config.ts`, runs: false }));
  const cut = approvalDialog([long, long, { command: 'npm run lint' }], '/repo', [...scripts, ...config], false);
  assert.deepStrictEqual(cut.commands, [long.command]);
  assert.match(cut.detail, /and \d+ more changed scripts and files, listed in the Checks card/);
  assert.match(cut.detail, /and 12 more config files/);
  assert.match(cut.detail, /Not run here: Needs\\u2028a token/);
  assert.match(approvalDialog([{ command: 'npm test' }], '/r', config, false).detail, /c9\.config\.ts\n {2}and 2 more config files/);

  // A script edited after character 200 shows the span that differs
  const before = JSON.stringify(`${'a'.repeat(250)} --old`);
  const after = JSON.stringify(`${'a'.repeat(250)} --new`);
  const shown = approvalDialog([{ command: 'npm test' }], '/r', [{ file: 'package.json', runs: true, values: [['test', before, after]] }], false).detail;
  assert.match(shown, /test: …254 characters…old…1 character… → …254 characters…new…1 character…\n/);
  // Agent text can't add lines or padding
  const odd = approvalDialog([{ command: 'npm test' }], '/r\u2029x', [{ file: 'a\u0085b   c', runs: true }], false);
  assert.match(odd.message, /\/r\\u2029x\?$/);
  assert.match(odd.detail, / {2}a\\u0085b c\n/);
});

test('your run counts on the code it ran on, and a failed run stays after the agent drops the check', () => {
  const run = (outcome: Run['outcome'], code = 'v1', extra: Partial<Run> = {}): Run => ({ outcome, start: 0, duration: 31_000, exitCode: outcome === 'failed' ? 1 : 0, before: code, after: code, ...extra });
  const reported = checkRow({ name: 'Tests', command: 'npm test', result: 'passed' }, 'v1', 'v1');
  const view = (r: CheckRow) => [r.tone, r.look, r.status, r.run];
  assert.deepStrictEqual(view(withRun(reported, 'passed', run('passed'), 'v1')), ['passed', undefined, 'Your run · on this code · 31 s', 'Run again']);
  assert.deepStrictEqual(view(withRun(reported, 'passed', run('failed'), 'v1')), ['failing', undefined, 'Your run failed on this code · exit 1 · 31 s · agent reported passed', 'Run again']);
  // On older code, the agent's current report counts
  assert.deepStrictEqual(view(withRun(reported, 'passed', run('failed', 'v0'), 'v1')), ['reported', undefined, 'Reported passed by the agent', 'Run again']);
  const old = checkRow({ name: 'Tests', command: 'npm test', result: 'passed' }, 'v0', 'v1');
  assert.deepStrictEqual(view(withRun(old, 'passed', run('passed', 'v0'), 'v1')), ['outdated', undefined, 'Out of date · your run passed', 'Run again']);
  assert.deepStrictEqual(view(withRun(reported, 'passed', run('couldntRun', 'v1', { exitCode: 127, detail: "A command wasn't found" }), 'v1')), [
    'reported', 'neutral', "Couldn't run · exit 127: A command wasn't found", 'Run again',
  ]);
  assert.deepStrictEqual(view(withRun(reported, 'passed', run('noResult', 'v1', { detail: 'stopped', after: undefined }), 'v1')).slice(1, 3), ['neutral', 'No result · stopped']);
  const changed = withRun(reported, 'passed', run('changed', 'v1', { before: 'v0', changed: ['src/a\u2028.snap'] }), 'v1');
  assert.deepStrictEqual([changed.status, changed.changed], ['Files changed during the run', [{ file: 'src/a\u2028.snap', label: 'src/a\\u2028.snap' }]]);
  assert.deepStrictEqual(view(withRun(reported, 'passed', run('running'), 'v1')).slice(1, 3), ['neutral', 'No result · the window reloaded during the run']);
  const running = withRun(reported, 'passed', run('running', 'v1', { start: 5 }), 'v1', 'running');
  assert.deepStrictEqual([running.tone, running.look, running.status, running.started, running.stop, running.run], ['reported', 'running', 'Running', 5, true, undefined]);
  // Run again changes nothing until it ends
  const again = withRun(reported, 'passed', run('running', 'v1', { start: 5, previous: run('failed') }), 'v1', 'running');
  assert.deepStrictEqual([again.tone, again.status, again.started], ['failing', 'Running', 5]);
  assert.deepStrictEqual(view(withRun(reported, 'passed', undefined, 'v1', 'approval')), ['reported', 'neutral', 'Needs approval again', 'Run']);
  assert.deepStrictEqual(view(withRun(reported, 'passed', undefined, 'v1', 'elsewhere')).slice(2), ['Already running in VS Code', undefined]);
  assert.strictEqual(withRun(reported, 'passed', run('passed', 'v1', { unsaved: true }), 'v1').status, "Your run · on this code · 31 s · unsaved edits weren't included");
  // The agent emptied `checks`: your failed run still shows and counts
  const dropped = withRun(unreportedRow('npm test'), undefined, run('failed'), 'v1');
  assert.deepStrictEqual([dropped.tone, checksSummary([dropped.tone], 0)], ['failing', '1 failing']);
  assert.strictEqual(withRun(unreportedRow('npm test'), undefined, run('failed', 'v0'), 'v1').tone, 'outdated');
  assert.strictEqual(withRun(unreportedRow('npm test'), undefined, run('noResult'), 'v1').tone, 'pending');
  // Without a version, as for a review not open with git before 2.41, your run isn't called out of date
  assert.deepStrictEqual(view(withRun(checkRow({ name: 'Tests', command: 'npm test', result: 'passed' }, undefined, undefined), 'passed', run('failed'), undefined)).slice(0, 3), ['pending', undefined, 'Pending · reported passed by the agent']);
  assert.deepStrictEqual([checksSummary(['passed', 'passed'], 0), checksSummary(['passed'], 1), checksSummary(['passed', 'notRun'], 0)], ['All passed', '1 passed · 1 other', '1 passed · 1 not run']);
});

// A working-tree review with a change, whose checks run in the repository's own checkout
async function running(checks: object[], base: Record<string, string> = { 'a.ts': 'a\n', 'package.json': '{"scripts":{"test":"node t"}}\n' }, state = new fake.Memento()) {
  const r = await repo(base);
  r.write('a.ts', 'b\n');
  fake.workspace.workspaceFolders = [{ uri: fake.Uri.file(r.root) }];
  let review = await Review.open(r.root, 'main', null, state);
  const checker = new Checks(state, Promise.resolve(GIT));
  await checker.read([], review);
  fs.writeFileSync(review.filePath, JSON.stringify({ ...JSON.parse(fs.readFileSync(review.filePath, 'utf8')), checks }));
  review.dispose();
  await review.idle();
  review = await Review.load(review.filePath, state, r.root);
  await checker.update(review);
  fake.dialogs.length = 0;
  fake.tasks.executed.length = 0;
  fake.tasks.taskExecutions.length = 0;
  const rows = async () => (await checker.view(review)).rows.map((row) => [row.name, row.tone, row.look, row.status]);
  const executed = (n: number) => until(() => fake.tasks.executed.length === n);
  return {
    ...r,
    state,
    review,
    checks: checker,
    rows,
    executed,
    // Waits for git work still running in the repository, which on Windows keeps it from being removed
    done: async () => {
      checker.dispose();
      review.dispose();
      await review.idle();
      for (const t of [...fake.window.terminals]) t.dispose();
      await Promise.all([checker.idle(), review.idle()]);
      r.cleanup();
    },
  };
}

async function until(condition: () => boolean): Promise<void> {
  for (const end = Date.now() + 10_000; !condition(); ) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('checks run after approval, one at a time per checkout, and the approval is checked again before each queued run', async () => {
  const t = await running([
    { name: 'Tests', command: 'npm test', result: 'passed' },
    { name: 'Lint', command: 'npm run lint', result: 'failed' },
    { name: 'Build', command: 'npm run build', result: 'passed' },
    { name: 'E2E', command: 'npm run e2e', result: 'not run', note: 'Needs a token' },
  ]);
  try {
    fake.answers.push('Run');
    await t.checks.run(t.review);
    assert.strictEqual(fake.dialogs.length, 1);
    assert.strictEqual(fake.dialogs[0].message, `Run 3 checks the agent reported, in ${tildify(t.root)}?`);
    assert.match(fake.dialogs[0].detail!, /Commands:\n {2}npm test\n {2}npm run lint\n {2}npm run build$/);
    await t.executed(1);
    const [first] = fake.tasks.executed;
    assert.deepStrictEqual(first.task.definition, { type: 'prereview', review: t.review.filePath, command: 'npm test' });
    assert.deepStrictEqual([first.task.name, first.task.execution.commandLine, first.task.execution.options.cwd, first.task.execution.options.env?.CI], ['Tests', 'npm test', t.root, 'true']);
    assert.deepStrictEqual((await t.rows()).map((row) => row[3]), ['Running', 'Queued', 'Queued', 'Not run here']);

    const terminal = fake.startTask(first, 101);
    fake.endTask(first, 0);
    await t.executed(2);
    const [name, status, tone, detail] = (await t.rows())[0];
    assert.deepStrictEqual([name, status, tone], ['Tests', 'passed', undefined]);
    assert.match(detail!, /^Your run · on this code · \d+ s$/);
    assert.strictEqual(await t.checks.isCheckTerminal(terminal as any), true);
    assert.strictEqual(await t.checks.isCheckTerminal(new fake.Terminal('agent', Promise.resolve(1)) as any), false);
    // After an extension host restart the stored process id finds it, but not after a restart, where the OS may have
    // given that id to another shell
    const restarted = new Checks(t.state, Promise.resolve(GIT));
    const shell = new fake.Terminal('agent', Promise.resolve(101));
    assert.strictEqual(await restarted.isCheckTerminal(shell as any), true);
    fake.env.sessionId = 'next';
    assert.strictEqual(await restarted.isCheckTerminal(shell as any), false);
    fake.env.sessionId = 'session';
    restarted.dispose();

    // The agent edits a script while the second check runs: it ran on changed files, and the third needs approval again
    const second = fake.tasks.executed[1];
    fake.startTask(second, 102);
    t.write('package.json', '{"scripts":{"test":"node t --skip"}}\n');
    fake.endTask(second, 1);
    await until(() => !t.checks['jobs'].length);
    await t.review.refresh();
    await t.checks.update(t.review);
    const rows = await t.rows();
    assert.deepStrictEqual(rows.slice(1, 3), [
      ['Lint', 'outdated', 'neutral', 'Files changed during the run'],
      ['Build', 'outdated', 'neutral', 'Needs approval again'],
    ]);
    assert.strictEqual(fake.dialogs.length, 1);
    assert.strictEqual(fake.tasks.executed.length, 2);

    // Run checks asks again, with the edit listed
    fake.answers.push(undefined);
    await t.checks.run(t.review);
    assert.strictEqual(fake.dialogs.length, 2);
    assert.match(fake.dialogs[1].detail!, /This change edits how checks run:\n {2}package\.json\n {4}test: "node t" → "node t --skip"/);
    assert.strictEqual(fake.tasks.executed.length, 2);
  } finally {
    await t.done();
  }
});

test('Stop ends a run before and after its process starts, and only an end after the start counts', async () => {
  const t = await running([{ name: 'Tests', command: 'npm test', result: 'passed' }]);
  try {
    fake.answers.push('Run');
    await t.checks.run(t.review);
    await t.executed(1);
    const first = fake.tasks.executed[0];
    // Stopped before VS Code had a terminal for it, it is stopped again when its process starts
    await t.checks.stop(t.review.filePath);
    assert.strictEqual(first.terminated, 1);
    assert.deepStrictEqual((await t.rows())[0].slice(2), ['neutral', 'No result · stopped']);
    fake.startTask(first, 201);
    assert.strictEqual(first.terminated, 2);
    fake.endTask(first, undefined);
    assert.deepStrictEqual((await t.rows())[0].slice(2), ['neutral', 'No result · stopped']);

    // Approved for the review: no dialog. An end before its own start is another run's.
    await t.checks.run(t.review, ['command:npm test']);
    await t.executed(2);
    assert.strictEqual(fake.dialogs.length, 1);
    const second = fake.tasks.executed[1];
    fake.endTask(second, 0);
    assert.deepStrictEqual((await t.rows())[0].slice(2), ['running', 'Running']);
    fake.tasks.taskExecutions.push(second);
    fake.startTask(second, 202);
    fake.endTask(second, undefined);
    await until(() => !t.checks['jobs'].length);
    assert.deepStrictEqual((await t.rows())[0].slice(2), ['neutral', 'No result · it ended without an exit code']);

    // A task VS Code couldn't launch ends without a start or an exit code
    await t.checks.run(t.review, ['command:npm test']);
    await t.executed(3);
    fake.endTask(fake.tasks.executed[2], undefined);
    await until(() => !t.checks['jobs'].length);
    assert.deepStrictEqual((await t.rows())[0].slice(2), ['neutral', 'No result · it ended without an exit code']);

    // A live run of the same check, which Prereview didn't start, isn't started again
    fake.tasks.taskExecutions.push(new fake.TaskExecution(new fake.Task({ type: 'prereview', review: t.review.filePath, command: 'npm test' }, undefined, 'Tests', 'Prereview', new fake.ShellExecution('npm test', {}))));
    await t.checks.run(t.review);
    assert.deepStrictEqual((await t.rows())[0].slice(2), ['running', 'Already running in VS Code']);
    assert.strictEqual((await t.checks.view(t.review)).runnable, false);
    assert.strictEqual(fake.tasks.executed.length, 3);
  } finally {
    await t.done();
  }
});

test('a check VS Code refuses to start keeps the result it had and says why', async () => {
  const t = await running([{ name: 'Tests', command: 'npm test', result: 'passed' }]);
  const executeTask = fake.tasks.executeTask;
  try {
    fake.tasks.executeTask = async () => {
      throw new Error('There is no task provider registered');
    };
    fake.answers.push('Run');
    await t.checks.run(t.review);
    await until(() => !t.checks['jobs'].length);
    assert.strictEqual((await t.rows())[0][3], 'Reported passed by the agent');
    assert.match((await t.checks.view(t.review)).runError ?? '', /no task provider/);
  } finally {
    fake.tasks.executeTask = executeTask;
    await t.done();
  }
});

test("nothing waits for VS Code to store the checks' state", { timeout: 30_000 }, async () => {
  const t = await running([{ name: 'Tests', command: 'npm test', result: 'passed' }], undefined, new fake.StalledMemento());
  const executeTask = fake.tasks.executeTask;
  try {
    // The approval of a review file that is gone
    void t.state.update(checkApprovalsKey(path.join(t.root, '.prereview', 'gone.json')), { commands: ['npm test'] });
    await t.checks.read([], t.review);
    fake.tasks.executeTask = async () => {
      throw new Error('There is no task provider registered');
    };
    fake.answers.push('Run');
    await t.checks.run(t.review);
    await until(() => !t.checks['jobs'].length);
    fake.tasks.executeTask = executeTask;
    await t.checks.run(t.review, ['command:npm test']);
    await t.executed(1);
    fake.startTask(fake.tasks.executed[0], 301);
    fake.endTask(fake.tasks.executed[0], 0);
    await until(() => !t.checks['jobs'].length);
    await t.checks.run(t.review, ['command:npm test']);
    await t.executed(2);
    await t.checks.stop(t.review.filePath);
    await t.checks.pin(t.review, 'command:npm test');
    await t.checks.unpin(t.review, 'command:npm test');
    assert.deepStrictEqual((await t.rows())[0].slice(2), ['neutral', 'No result · stopped']);
  } finally {
    fake.tasks.executeTask = executeTask;
    await t.done();
  }
});

test('two quick Run checks queue each check once, a hand-off keeps the result of a check that just ended, and a terminal that never launched holds nothing up', async () => {
  const t = await running([
    { name: 'Tests', command: 'npm test', result: 'failed' },
    { name: 'Lint', command: 'npm run lint', result: 'failed' },
  ]);
  try {
    const broken = new fake.Terminal('broken', new Promise(() => {}));
    fake.window.terminals.push(broken);
    fake.answers.push('Run');
    await Promise.all([t.checks.run(t.review), t.checks.run(t.review)]);
    assert.strictEqual(fake.dialogs.length, 1);
    assert.deepStrictEqual(t.checks['jobs'].map((j) => j.command), ['npm test', 'npm run lint']);
    await t.executed(1);
    const first = fake.tasks.executed[0];
    fake.startTask(first, 501);
    // Ended, but its version after the run not yet taken
    fake.endTask(first, 1);
    await t.checks.handOff(t.review.filePath);
    await until(() => !t.checks['jobs'].length);
    assert.match((await t.rows())[0][3]!, /^Your run failed on this code · exit 1/);
    assert.strictEqual(await t.checks.isCheckTerminal(broken as any), false);
  } finally {
    await t.done();
  }
});

test('an edit to a script while the save question is open asks for the approval again', async () => {
  const t = await running([{ name: 'Tests', command: 'npm test', result: 'passed' }]);
  try {
    const doc = await fake.workspace.openTextDocument(fake.Uri.file(path.join(t.root, 'a.ts')));
    const edit = new fake.WorkspaceEdit();
    edit.replace(doc.uri, new fake.Range(0, 0, 0, 1), 'c');
    await fake.workspace.applyEdit(edit);
    fake.settings.task = { saveBeforeRun: 'prompt' };
    fake.answers.push('Run', async () => {
      t.write('package.json', '{"scripts":{"test":"node t --skip"}}\n');
      return 'Save';
    });
    await t.checks.run(t.review);
    await until(() => !t.checks['jobs'].length);
    assert.deepStrictEqual((await t.rows())[0].slice(2), ['neutral', 'Needs approval again']);
    assert.strictEqual(fake.tasks.executed.length, 0);
  } finally {
    fake.settings.task = {};
    await t.done();
  }
});

test('runs outlive the review being closed, follow task.saveBeforeRun, and a hand-off closes finished runs’ terminals but not a rerun', async () => {
  const t = await running([{ name: 'Tests', command: 'npm test', result: 'failed' }]);
  try {
    const doc = await fake.workspace.openTextDocument(fake.Uri.file(path.join(t.root, 'a.ts')));
    const edit = new fake.WorkspaceEdit();
    edit.replace(doc.uri, new fake.Range(0, 0, 0, 1), 'c');
    await fake.workspace.applyEdit(edit);
    fake.settings.task = { saveBeforeRun: 'never' };
    fake.answers.push('Run');
    await t.checks.run(t.review);
    await t.executed(1);
    const first = fake.tasks.executed[0];
    const terminal = fake.startTask(first, 301);
    t.review.dispose();
    fake.endTask(first, 1);
    const reopened = await Review.load(t.review.filePath, t.state, t.root);
    await t.checks.update(reopened);
    await until(() => !t.checks['jobs'].length);
    const row = (await t.checks.view(reopened)).rows[0];
    assert.strictEqual(row.tone, 'failing');
    assert.match(row.status!, /^Your run failed on this code · exit 1 · \d+ s · unsaved edits weren't included$/);
    assert.strictEqual(fs.readFileSync(path.join(t.root, 'a.ts'), 'utf8'), 'b\n');
    assert.match(row.draft!, /^blocking: `npm test` fails on the current code\. .* exited with code 1\./);
    // Rerun Task runs it again in the same terminal, with a new process, which Show output still finds and a hand-off
    // leaves open while it runs
    const rerun = new fake.TaskExecution(first.task);
    fake.tasks.taskExecutions.push(rerun);
    fake.startTask(rerun, 302, terminal);
    await t.checks.handOff(reopened.filePath);
    assert.strictEqual(terminal.disposed, false);
    fake.endTask(rerun, 0);
    await t.checks.showOutput(reopened.filePath, row.key);
    assert.strictEqual(terminal.shown, 1);
    await t.checks.handOff(reopened.filePath);
    assert.strictEqual(terminal.disposed, true);

    fake.settings.task = { saveBeforeRun: 'always' };
    await t.checks.run(reopened, [row.key]);
    await t.executed(2);
    assert.strictEqual(fs.readFileSync(path.join(t.root, 'a.ts'), 'utf8'), 'c\n');
    await t.checks.handOff(reopened.filePath);
    assert.strictEqual(fake.tasks.executed[1].terminated, 1);
    reopened.dispose();
    await reopened.idle();
  } finally {
    fake.settings.task = {};
    fake.workspace.textDocuments.length = 0;
    await t.done();
  }
});

test('an approval is for one review, its base, target and checkout, and the branch a working-tree review is on', async () => {
  const t = await running(Array.from({ length: 12 }, (_, i) => ({ name: `C${i}`, command: `npm run c${i}`, result: 'passed' })));
  try {
    fake.answers.push('Run');
    await t.checks.run(t.review);
    await t.executed(1);
    // 12 new commands are asked in two dialogs
    await t.checks.stop(t.review.filePath);
    fake.answers.push('Run');
    await t.checks.run(t.review);
    assert.strictEqual(fake.dialogs.length, 2);
    assert.match(fake.dialogs[1].message, /^Run 2 checks/);
    await t.checks.stop(t.review.filePath);
    // Approved: no dialog
    await t.checks.run(t.review, ['command:npm run c0']);
    await t.checks.stop(t.review.filePath);
    assert.strictEqual(fake.dialogs.length, 2);
    // Another branch checked out here
    await git(t.root, ['checkout', '-qb', 'other']);
    await t.checks.run(t.review, ['command:npm run c0']);
    assert.strictEqual(fake.dialogs.length, 3);
    await git(t.root, ['checkout', '-q', 'main']);
    // Another base
    await git(t.root, ['branch', 'dev']);
    fs.writeFileSync(t.review.filePath, JSON.stringify({ ...JSON.parse(fs.readFileSync(t.review.filePath, 'utf8')), base: 'dev' }));
    const moved = await Review.load(t.review.filePath, t.state, t.root);
    await t.checks.run(moved, ['command:npm run c0']);
    assert.strictEqual(fake.dialogs.length, 4);
    moved.dispose();
    await t.checks.stop(t.review.filePath);
    // Another target, checked out elsewhere
    const wt = `${t.root}-wt`;
    await git(t.root, ['worktree', 'add', '-q', '-b', 'agent', wt]);
    try {
      fs.writeFileSync(t.review.filePath, JSON.stringify({ ...JSON.parse(fs.readFileSync(t.review.filePath, 'utf8')), target: 'agent' }));
      const target = await Review.load(t.review.filePath, t.state, t.root);
      await t.checks.run(target, ['command:npm run c0']);
      assert.strictEqual(fake.dialogs.length, 5);
      // A checkout moved since the last refresh is checked where it is now
      await git(t.root, ['worktree', 'move', wt, `${wt}-\${x}`]);
      await t.checks.run(target, ['command:npm run c0']);
      assert.strictEqual(fake.dialogs.length, 5);
      assert.match((await t.checks.view(target)).runError!, /path has a hidden character or \$\{/);
      target.dispose();
      await target.idle();
    } finally {
      for (const dir of [wt, `${wt}-\${x}`]) removeDir(dir);
    }

    // A review file gone from disk loses its approvals, but not its runs and stamps
    const keys = () => t.state.keys().filter((k) => k.endsWith(t.review.filePath)).map((k) => k.split(':')[0]).sort();
    const before = keys();
    assert.ok(['prereview.checkApprovals', 'prereview.checkReports', 'prereview.checkRuns'].every((k) => before.includes(k)));
    fs.rmSync(t.review.filePath);
    await t.checks.read([], undefined);
    assert.deepStrictEqual(keys(), before.filter((k) => k !== 'prereview.checkApprovals'));
  } finally {
    await t.done();
  }
});

test('an approval covers what its own commands run, and earlier approvals stay when a new command is approved', async () => {
  const t = await running([
    { name: 'Tests', command: 'npm test', result: 'passed' },
    ...Array.from({ length: 9 }, (_, i) => ({ name: `C${i}`, command: `npm run c${i}`, result: 'passed' })),
    { name: 'CI', command: './ci.sh', result: 'passed' },
  ]);
  try {
    t.write('ci.sh', 'exit 0\n');
    const needs = async () => (await t.rows()).filter((row) => row[3] === 'Needs approval again').length;
    // Stops the queue and ends its run, so the next run of that command starts
    const stop = async () => {
      await t.checks.stop(t.review.filePath);
      for (const execution of [...fake.tasks.taskExecutions]) fake.endTask(execution, undefined);
    };
    // ./ci.sh, which the change adds, is the 11th command: it is listed but not approved, and the first 10 still run
    fake.answers.push('Run');
    await t.checks.run(t.review);
    assert.match(fake.dialogs[0].detail!, /This change edits how checks run:\n {2}ci\.sh\n/);
    await t.executed(1);
    assert.strictEqual(await needs(), 0);
    await stop();
    await t.checks.run(t.review, ['command:npm test']);
    await t.executed(2);
    assert.strictEqual(fake.dialogs.length, 1);
    await stop();
    // Approving ./ci.sh keeps npm test approved
    fake.answers.push('Run');
    await t.checks.run(t.review, ['command:./ci.sh']);
    await t.executed(3);
    await stop();
    await t.checks.run(t.review, ['command:npm test']);
    await t.executed(4);
    assert.strictEqual(fake.dialogs.length, 2);
    await stop();
    // Once ci.sh changes, npm test alone is asked about and runs, without ci.sh listed
    t.write('ci.sh', 'exit 1\n');
    fake.answers.push('Run');
    await t.checks.run(t.review, ['command:npm test']);
    assert.strictEqual(fake.dialogs.length, 3);
    assert.doesNotMatch(fake.dialogs[2].detail!, /ci\.sh/);
    await t.executed(5);
    assert.strictEqual(await needs(), 0);
  } finally {
    await t.done();
  }
});

test('the check before the first run catches an edit made while the dialog was open, and git failing', async () => {
  const t = await running([{ name: 'Tests', command: 'npm test', result: 'passed' }]);
  try {
    fake.answers.push(async () => {
      t.write('package.json', '{"scripts":{"test":"node t --skip"}}\n');
      return 'Run';
    });
    await t.checks.run(t.review);
    await until(() => !t.checks['jobs'].length);
    assert.deepStrictEqual((await t.rows())[0].slice(2), ['neutral', 'Needs approval again']);
    assert.strictEqual(fake.tasks.executed.length, 0);

    fake.answers.push(async () => {
      await git(t.root, ['branch', '-m', 'main', 'gone']);
      return 'Run';
    });
    await t.checks.run(t.review);
    await until(() => !t.checks['jobs'].length);
    assert.strictEqual(fake.dialogs.length, 2);
    assert.deepStrictEqual((await t.rows())[0].slice(2), ['neutral', 'Needs approval again']);
    assert.strictEqual(fake.tasks.executed.length, 0);
    await git(t.root, ['branch', '-m', 'gone', 'main']);

    // A run whose code can't be read after it has no result
    await t.checks.run(t.review);
    await t.executed(1);
    const [first] = fake.tasks.executed;
    fake.startTask(first, 501);
    await git(t.root, ['branch', '-m', 'main', 'gone']);
    fake.endTask(first, 0);
    await until(() => !t.checks['jobs'].length);
    await git(t.root, ['branch', '-m', 'gone', 'main']);
    await t.review.refresh();
    await t.checks.update(t.review);
    assert.deepStrictEqual((await t.rows())[0].slice(2), ['neutral', "No result · Prereview couldn't read the code after the run"]);
  } finally {
    await t.done();
  }
});

test('pinned commands show in every review of the repository, run only with each review’s approval, and unpin', async () => {
  const t = await running([
    { name: 'Tests', command: 'npm test', result: 'passed' },
    { name: 'E2E', command: 'npm run e2e', result: 'not run', note: 'Needs a token' },
    { name: 'Tail', command: 'npm test | tail', result: 'passed' },
    { name: 'Lint', command: 'npm run lint', result: 'passed', cwd: '.' },
  ]);
  const wt = `${t.root}-wt`;
  const elsewhere = await repo({ 'a.ts': 'a\n', 'ci.sh': 'exit 0\n' });
  try {
    const rows = async (review: Review) => (await t.checks.view(review)).rows.map((row) => [row.name, row.tone, row.status, row.pinned]);
    assert.ok((await t.checks.view(t.review)).rows[3].refusal);
    // A reported command, one the agent couldn't run, and one you type, refused like a reported one. Once pinned, the
    // cwd the agent attached to its report doesn't stop it.
    await t.checks.pin(t.review, 'command:npm run e2e');
    await t.checks.pin(t.review, 'command:npm test | tail');
    fake.inputs.push('npm run lint; true', '  npm run lint ');
    await t.checks.pin(t.review);
    await t.checks.pin(t.review);
    assert.deepStrictEqual(fake.inputErrors.splice(0), ["It uses |, ;, || or a single &, so its exit code isn't the check's result", undefined]);
    assert.deepStrictEqual(await rows(t.review), [
      ['Tests', 'reported', 'Reported passed by the agent', undefined],
      ['E2E', 'notRun', 'Not run here', true],
      ['Tail', 'reported', 'Reported passed by the agent', undefined],
      ['Lint', 'reported', 'Reported passed by the agent', true],
    ]);
    const view = await t.checks.view(t.review);
    assert.strictEqual(view.rows[3].refusal, undefined);
    assert.deepStrictEqual([view.summary, view.rows[3].run], ['3 reported · 1 not run', 'Run']);

    // Another review of the repository, with nothing reported, shows and runs them after its own approval
    await git(t.root, ['worktree', 'add', '-q', '-b', 'agent', wt]);
    const other = await Review.open(t.root, 'main', 'agent', t.state);
    await t.checks.update(other);
    assert.deepStrictEqual(await rows(other), [
      ['npm run e2e', 'pending', 'Not reported by the agent', true],
      ['npm run lint', 'pending', 'Not reported by the agent', true],
    ]);
    fake.answers.push('Run');
    await t.checks.run(other);
    assert.strictEqual(fake.dialogs[0].message, `Run 2 checks in ${tildify(wt)}?`);
    await t.executed(1);
    const [first] = fake.tasks.executed;
    assert.deepStrictEqual([first.task.definition.command, path.resolve(first.task.execution.options.cwd!)], ['npm run e2e', wt]);
    fake.startTask(first, 601);
    fake.endTask(first, 0);
    await t.executed(2);
    await t.checks.stop(other.filePath);
    const { tone, status } = (await t.checks.view(other)).rows[0];
    assert.strictEqual(tone, 'passed');
    assert.match(status!, /^Your run · on this code · \d+ s$/);
    const report = await t.checks.report(t.root, other.filePath, other.data);
    assert.deepStrictEqual([report.summary, report.rows.map((r) => r.name)], ['1 passed · 1 other', ['npm run e2e', 'npm run lint']]);

    // A review of another repository has none, and its own pin's edits are listed
    elsewhere.write('ci.sh', 'exit 1\n');
    const another = await Review.open(elsewhere.root, 'main', null, t.state);
    await t.checks.update(another);
    assert.deepStrictEqual([await rows(another), (await t.checks.view(another)).edits], [[], []]);
    fake.inputs.push('sh ci.sh');
    await t.checks.pin(another);
    assert.deepStrictEqual(await rows(another), [['sh ci.sh', 'pending', 'Not reported by the agent', true]]);
    assert.deepStrictEqual((await t.checks.view(another)).edits, [{ file: 'ci.sh', label: 'ci.sh', detail: undefined }]);
    // A refresh then works out the version, so the checks don't ask git for it again
    assert.strictEqual(another.version, undefined);
    await another.refresh();
    assert.ok(another.version);
    another.dispose();
    await another.idle();

    // Approved for that review only; Run checks here includes the pinned check the agent couldn't run
    await t.checks.update(t.review);
    fake.answers.push(undefined);
    await t.checks.run(t.review);
    assert.strictEqual(fake.dialogs[1].message, `Run 3 checks the agent reported, in ${tildify(t.root)}?`);
    assert.match(fake.dialogs[1].detail!, /Commands:\n {2}npm test\n {2}npm run e2e\n {4}Not run here: Needs a token\n {2}npm run lint$/);
    assert.strictEqual(fake.tasks.executed.length, 2);

    await t.checks.unpin(t.review, 'command:npm run lint');
    assert.deepStrictEqual((await rows(t.review)).map((row) => [row[0], row[3]]), [['Tests', undefined], ['E2E', true], ['Tail', undefined], ['Lint', undefined]]);

    // Finish keeps them for the repository
    await t.checks.finish(t.review.filePath);
    await deleteReview(t.review.filePath, t.state);
    assert.deepStrictEqual((await rows(other)).map((row) => [row[0], row[3]]), [['npm run e2e', true], ['npm run lint', undefined]]);
    other.dispose();
    await other.idle();
  } finally {
    await t.done();
    removeDir(wt);
    elsewhere.cleanup();
  }
});

test('a review without a checkout to run in says why, and Run is off', async () => {
  const r = await repo({ 'a.ts': 'a\n' });
  try {
    await git(r.root, ['branch', 'agent']);
    const state = new fake.Memento();
    const checks = new Checks(state, Promise.resolve(GIT));
    const elsewhere = await Review.open(r.root, 'main', 'agent', state);
    assert.strictEqual((await checks.view(elsewhere)).hint, undefined);
    fs.writeFileSync(elsewhere.filePath, JSON.stringify({ ...JSON.parse(fs.readFileSync(elsewhere.filePath, 'utf8')), checks: [{ name: 'Tests', command: 'npm test', result: 'passed' }] }));
    elsewhere.dispose();
    await elsewhere.idle();
    const loaded = await Review.load(elsewhere.filePath, state, r.root);
    assert.strictEqual((await checks.view(loaded)).hint, 'Check out agent in a worktree to run its checks');
    loaded.dispose();
    await git(r.root, ['checkout', '-q', 'agent']);
    const here = await Review.open(r.root, 'main', 'agent', state);
    assert.strictEqual((await checks.view(here)).hint, 'agent is checked out here. Checks run in a working-tree review, where the agent reports them anew');
    here.dispose();
    await git(r.root, ['branch', 'odd\u2028x']);
    const odd = await Review.open(r.root, 'main', 'odd\u2028x', state);
    fs.writeFileSync(odd.filePath, JSON.stringify({ ...JSON.parse(fs.readFileSync(odd.filePath, 'utf8')), checks: [{ name: 'Tests', command: 'npm test', result: 'passed' }] }));
    odd.dispose();
    const oddLoaded = await Review.load(odd.filePath, state, r.root);
    assert.strictEqual((await checks.view(oddLoaded)).hint, 'Check out odd\\u2028x in a worktree to run its checks');
    oddLoaded.dispose();
    await oddLoaded.idle();
    checks.dispose();
    await checks.idle();
  } finally {
    r.cleanup();
  }
});

test('every path that sends a review to the agent that made it stops its checks, also of a review that is not open', async () => {
  const r = await repo({ 'a.ts': 'a\n' });
  const wt = `${r.root}-wt`;
  try {
    await git(r.root, ['worktree', 'add', '-q', '-b', 'agent', wt]);
    fs.writeFileSync(path.join(wt, 'a.ts'), 'b\n');
    r.write('a.ts', 'c\n');
    fake.workspace.workspaceFolders = [{ uri: fake.Uri.file(r.root) }];
    const state = new fake.Memento();
    const report = (filePath: string) => fs.writeFileSync(filePath, JSON.stringify({ ...JSON.parse(fs.readFileSync(filePath, 'utf8')), checks: [{ name: 'Tests', command: 'npm test', result: 'passed' }] }));
    const agent = await createReview(r.root, 'main', 'agent', state);
    const mine = await createReview(r.root, 'main', null, state);
    report(agent);
    report(mine);
    const controller = new Controller({ workspaceState: state, extensionUri: fake.Uri.file(r.root) } as any);
    await controller.restored;
    const checks: Checks = (controller as any).checks;
    fake.tasks.executed.length = 0;
    // Runs a review's check and returns its execution, once its process started
    const run = async (filePath: string) => {
      const review = (await controller.open(filePath))!;
      const n = fake.tasks.executed.length;
      fake.answers.push('Run');
      await checks.run(review);
      fake.answers.length = 0;
      await until(() => fake.tasks.executed.length === n + 1);
      const execution = fake.tasks.executed[n];
      fake.startTask(execution, 400 + n);
      return execution;
    };

    const other = await run(agent);
    // Switching reviews leaves it running; copying the path of the review that isn't open stops it
    await controller.open(mine);
    assert.strictEqual(other.terminated, 0);
    await fake.commands.executeCommand('prereview.copyReviewPath', { filePath: agent });
    assert.strictEqual(other.terminated, 1);
    fake.endTask(other, undefined);

    const own = await run(mine);
    await (controller as any).overview.handle({ type: 'copyPrompt', reviewId: mine });
    assert.strictEqual(own.terminated, 1);
    fake.endTask(own, undefined);
    for (const command of ['prereview.copyPrompt', 'prereview.copyWalkthroughPrompt']) {
      const execution = await run(mine);
      await fake.commands.executeCommand(command);
      assert.strictEqual(execution.terminated, 1, command);
      fake.endTask(execution, undefined);
    }
    // A check's terminal isn't offered as the agent's
    const agentTerminal = new fake.Terminal('claude', Promise.resolve(1));
    let sent = '';
    agentTerminal.sendText = (text: string) => void (sent = text);
    fake.window.terminals.push(agentTerminal);
    const execution = await run(mine);
    await fake.commands.executeCommand('prereview.sendToTerminal');
    assert.deepStrictEqual([execution.terminated, /^Address the code review/.test(sent)], [1, true]);
    fake.endTask(execution, undefined);
    // A review agent changes nothing, so its prompt leaves the checks running
    const kept = await run(mine);
    await fake.commands.executeCommand('prereview.copyReviewAgentPrompt');
    assert.strictEqual(kept.terminated, 0);
    // Finish stops it and closes all the review's check terminals
    const terminals = [...(checks as any).terminals.get(mine).keys()] as fake.Terminal[];
    fake.answers.push('Finish Review');
    await fake.commands.executeCommand('prereview.finishReview');
    assert.deepStrictEqual([kept.terminated, terminals.length > 0, terminals.every((t) => t.disposed)], [1, true, true]);
    fake.endTask(kept, undefined);
    // Deactivation stops runs
    const last = await run(agent);
    controller.dispose();
    assert.strictEqual(last.terminated, 1);
  } finally {
    for (const t of [...fake.window.terminals]) t.dispose();
    fake.workspace.workspaceFolders = undefined;
    removeDir(wt);
    r.cleanup();
  }
});

test('Copy as Markdown, Finish Review and the status bar show the checks failing on the current code, also of a review that is not open', async () => {
  const r = await repo({ 'a.ts': 'a\n' });
  const wt = `${r.root}-wt`;
  try {
    await git(r.root, ['worktree', 'add', '-q', '-b', 'agent', wt]);
    fs.writeFileSync(path.join(wt, 'a.ts'), 'b\n');
    r.write('a.ts', 'c\n');
    fake.workspace.workspaceFolders = [{ uri: fake.Uri.file(r.root) }];
    const state = new fake.Memento();
    const report = (filePath: string, checks: object[]) => fs.writeFileSync(filePath, JSON.stringify({ ...JSON.parse(fs.readFileSync(filePath, 'utf8')), checks }));
    const agent = await createReview(r.root, 'main', 'agent', state);
    const mine = await createReview(r.root, 'main', null, state);
    const controller = new Controller({ workspaceState: state, extensionUri: fake.Uri.file(r.root) } as any);
    await controller.restored;
    const checks: Checks = (controller as any).checks;
    const status = (controller as any).statusItem;
    const read = async () => {
      await (controller as any).reviews.refresh();
      await (checks as any).queue;
    };
    // Reported after Prereview's first read, so stamped with the code now
    await read();
    report(agent, [{ name: 'Lint', command: 'npm run lint', result: 'failed', note: 'Unused *x*' }]);
    report(mine, [
      { name: 'Tests', command: 'npm test', result: 'passed' },
      { name: 'API by hand', result: 'passed' },
      { name: 'E2E', command: 'npm run e2e', result: 'not run', note: 'Needs a token' },
      { name: 'Checkout', result: 'not run' },
    ]);
    await read();
    const review = (await controller.open(mine))!;
    await (checks as any).queue;
    assert.deepStrictEqual([status.text, status.backgroundColor], ['$(comment-discussion) Review', undefined]);

    // Your run fails
    fake.tasks.executed.length = 0;
    fake.answers.push('Run');
    await checks.run(review, ['command:npm test']);
    await until(() => fake.tasks.executed.length === 1);
    fake.startTask(fake.tasks.executed[0], 500);
    fake.endTask(fake.tasks.executed[0], 1);
    await until(() => status.text === '$(error) Review · 1 check fails');
    assert.strictEqual(status.backgroundColor.id, 'statusBarItem.errorBackground');
    await review.addThread({}, 'Fine');
    await review.setResolved(review.data.threads[0].id, true);
    await until(() => status.text === '$(error) All threads resolved, but 1 check fails');

    await fake.commands.executeCommand('prereview.copyReviewMarkdown');
    assert.match(
      fake.env.clipboard.text,
      /\n## Checks · 1 failing · 1 reported · 2 not run\n\n- \*\*`Tests`\*\* `npm test` · Your run failed on this code · exit 1 · \d+ s · agent reported passed\n- \*\*`API by hand`\*\* · By hand · reported passed by the agent\n- \*\*`E2E`\*\* `npm run e2e` · Not run here\n {2}`Needs a token`\n- \*\*`Checkout`\*\* · Not tried\n\n## General comment/,
    );
    fake.dialogs.length = 0;
    fake.answers.push(undefined);
    await fake.commands.executeCommand('prereview.finishReview');
    assert.match(fake.dialogs[0].detail!, /^1 check fails on the current code\. This deletes /);

    // A review that isn't open has its version taken for this, with git 2.41 or later
    if (hasAttrSource(await gitVersion())) {
      const entry = (controller as any).reviews.entries.find((e: { filePath: string }) => e.filePath === agent);
      await fake.commands.executeCommand('prereview.copyReviewMarkdown', entry);
      assert.match(fake.env.clipboard.text, /\n## Checks · 1 failing\n\n- \*\*`Lint`\*\* `npm run lint` · Reported failed by the agent\n {2}`Unused \*x\*`\n/);
      fake.answers.push(undefined);
      await fake.commands.executeCommand('prereview.finishReview', entry);
      assert.match(fake.dialogs[1].detail!, /^1 check fails on the current code\. /);
    }

    // The code changes: the run is out of date, and nothing fails
    r.write('a.ts', 'd\n');
    await review.refresh();
    await until(() => status.text === '$(pass) All threads resolved');
    assert.strictEqual(status.backgroundColor, undefined);
    controller.dispose();
  } finally {
    for (const t of [...fake.window.terminals]) t.dispose();
    fake.workspace.workspaceFolders = undefined;
    removeDir(wt);
    r.cleanup();
  }
});
