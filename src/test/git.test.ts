import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import {
  ChangedFile,
  Hunk,
  Status,
  branches,
  catBlob,
  changedFiles,
  changedHunks,
  checkDefinitions,
  commitOf,
  generatedPaths,
  git,
  gitDirOptions,
  gitVersion,
  hasAttrSource,
  hasWord,
  hashObjects,
  manifestChanges,
  ignoredPaths,
  mergeBase,
  parseNumstat,
  parseRaw,
  parseWorktreeList,
  revParse,
  show,
} from '../git';

const SHA = 'a'.repeat(40);
const ZERO = '0'.repeat(40);

test('parseRaw handles renames, odd statuses, uncomputed blobs and modes', () => {
  const out = [
    ...[`:100644 100755 ${SHA} ${SHA} M`, 'a.ts', `:100644 100644 ${SHA} ${SHA} R087`, 'old.ts', 'new.ts'],
    ...[`:100644 120000 ${SHA} ${ZERO} T`, 'link', `:100644 000000 ${SHA} ${ZERO} D`, 'gone.ts', ''],
  ].join('\0');
  assert.deepStrictEqual(parseRaw(out), [
    { path: 'a.ts', oldPath: 'a.ts', status: 'M', blob: SHA, mode: '100755' },
    { path: 'new.ts', oldPath: 'old.ts', status: 'R', blob: SHA, mode: '100644' },
    { path: 'link', oldPath: 'link', status: 'M', blob: undefined, mode: '120000' },
    { path: 'gone.ts', oldPath: 'gone.ts', status: 'D', blob: undefined, mode: undefined },
  ]);
});

test('parseNumstat keeps a tab that is part of the file name', () => {
  const stats = parseNumstat('1\t0\ta\tb.ts\0');
  assert.deepStrictEqual([...stats], [['a\tb.ts', { added: 1, deleted: 0 }]]);
});

test('parseNumstat handles renames and binary files', () => {
  const stats = parseNumstat(['3\t1\ta.ts', '2\t0\t', 'old.ts', 'new.ts', '-\t-\timg.png', ''].join('\0'));
  assert.deepStrictEqual([...stats], [
    ['a.ts', { added: 3, deleted: 1 }],
    ['new.ts', { added: 2, deleted: 0 }],
    ['img.png', { added: undefined, deleted: undefined }],
  ]);
});

test('revisions that look like options are rejected before git sees them', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prereview-'));
  const evil = `--output=${path.join(root, 'out')}`;
  await assert.rejects(show(root, evil, 'a.txt'), /Invalid revision/);
  await assert.rejects(revParse(root, evil), /Invalid revision/);
  await assert.rejects(mergeBase(root, 'main', evil), /Invalid revision/);
  await assert.rejects(catBlob(root, evil), /Invalid revision/);
  await assert.rejects(changedFiles(root, evil, { dir: root }), /Invalid revision/);
  assert.deepStrictEqual(fs.readdirSync(root), []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('changedFiles covers committed, working tree and worktree changes', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prereview-')));
  try {
  const run = (...args: string[]) => git(root, args);
  const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
  await run('init', '-q', '-b', 'main');
  await run('config', 'user.email', 't@t');
  await run('config', 'user.name', 't');
  write('keep.txt', 'keep\n');
  write('edit.txt', 'one\n');
  write('gone.txt', 'gone\n');
  await run('add', '.');
  await run('commit', '-qm', 'base');
  await run('checkout', '-qb', 'feat');
  write('edit.txt', 'two\nthree\n');
  fs.rmSync(path.join(root, 'gone.txt'));
  await run('commit', '-qam', 'feat');
  write('new.txt', 'a\nb\nc');
  fs.mkdirSync(path.join(root, '.prereview'));
  write('.prereview/.gitignore', '*\n');
  write('.prereview/main...worktree.json', '{}');
  await run('worktree', 'add', '-q', '-b', 'agent', '.wt/agent', 'feat');
  fs.writeFileSync(path.join(root, '.wt/agent/agent.txt'), 'hi\n');

  const base = await mergeBase(root, 'main', 'HEAD');
  const sorted = (files: { path: string }[]) => [...files].sort((a, b) => a.path.localeCompare(b.path));
  const [edit] = await hashObjects(root, ['edit.txt'], false);
  const edited = { path: 'edit.txt', oldPath: 'edit.txt', status: 'M', mode: '100644', added: 2, deleted: 1 };
  const gone = { path: 'gone.txt', oldPath: 'gone.txt', status: 'D', blob: undefined, mode: undefined, added: 0, deleted: 1 };

  assert.deepStrictEqual(sorted(await changedFiles(root, base, { ref: 'feat' })), [{ ...edited, blob: edit }, gone]);
  assert.deepStrictEqual(sorted(await changedFiles(root, base, { dir: root })), [
    { ...edited, blob: edit },
    gone,
    { path: 'new.txt', oldPath: 'new.txt', status: 'A', added: 3, deleted: 0, mode: '100644' },
  ]);
  assert.deepStrictEqual(
    sorted(await changedFiles(root, base, { dir: path.join(root, '.wt/agent') })).map((f) => f.path),
    ['agent.txt', 'edit.txt', 'gone.txt'],
  );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function tempRepo(files: Record<string, string>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prereview-')));
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  await git(root, ['init', '-q', '-b', 'main']);
  await git(root, ['config', 'user.email', 't@t']);
  await git(root, ['config', 'user.name', 't']);
  for (const [file, text] of Object.entries(files)) write(file, text);
  await git(root, ['add', '.']);
  await git(root, ['commit', '-qm', 'base']);
  // On Windows a process git started can keep the folder busy for a moment after git itself has stopped
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  return { root, write, base: (await git(root, ['rev-parse', 'HEAD'])).trim(), cleanup };
}

test('changedFiles lists a file that was removed from the index and written again once', async () => {
  const r = await tempRepo({ 'util.ts': 'one\ntwo\n', 'keep.ts': 'x\n' });
  try {
    await git(r.root, ['rm', '-q', 'util.ts']);
    r.write('util.ts', 'one\ntwo\nthree\n');
    assert.deepStrictEqual(await changedFiles(r.root, r.base, { dir: r.root }), [
      { path: 'util.ts', oldPath: 'util.ts', status: 'M', blob: undefined, mode: '100644', added: 3, deleted: 2 },
    ]);
  } finally {
    r.cleanup();
  }
});

test('a working-tree diff leaves the index alone, so it never holds index.lock', async () => {
  const files = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}.txt`, `${i}\n`]));
  const r = await tempRepo(files);
  try {
    const index = path.join(r.root, '.git', 'index');
    const before = fs.statSync(index).mtimeMs;
    // Rewriting files with the same content makes git refresh their stats in the index it reads
    await new Promise((resolve) => setTimeout(resolve, 1100));
    for (const [file, text] of Object.entries(files)) r.write(file, text);
    assert.deepStrictEqual(await changedFiles(r.root, r.base, { dir: r.root }), []);
    assert.strictEqual(fs.statSync(index).mtimeMs, before);
    assert.deepStrictEqual(fs.readdirSync(path.join(r.root, '.git')).filter((f) => f.startsWith('prereview-index')), []);
  } finally {
    r.cleanup();
  }
});

test('changedFiles lists files marked assume-unchanged or skip-worktree, without changing the index', async () => {
  const r = await tempRepo({ 'assumed.txt': 'a\n', 'skipped.txt': 's\n', 'gone-assumed.txt': 'x\n', 'gone-skipped.txt': 'y\n', 'committed.txt': 'c\n' });
  try {
    const run = (...args: string[]) => git(r.root, args);
    r.write('assumed.txt', 'a2\n');
    r.write('skipped.txt', 's2\n');
    fs.rmSync(path.join(r.root, 'gone-assumed.txt'));
    fs.rmSync(path.join(r.root, 'gone-skipped.txt'));
    // A committed change, taken out of the index again and hidden there
    r.write('committed.txt', 'c2\n');
    await run('commit', '-qm', 'c', 'committed.txt');
    await run('reset', '-q', r.base, '--', 'committed.txt');
    await run('update-index', '--assume-unchanged', 'assumed.txt', 'gone-assumed.txt');
    await run('update-index', '--skip-worktree', 'skipped.txt', 'gone-skipped.txt', 'committed.txt');
    const marks = await run('ls-files', '-v');
    const files = await changedFiles(r.root, r.base, { dir: r.root });
    assert.deepStrictEqual(files.map((f) => `${f.status} ${f.path}`).sort(), [
      'D gone-assumed.txt',
      'D gone-skipped.txt',
      'M assumed.txt',
      'M committed.txt',
      'M skipped.txt',
    ]);
    assert.strictEqual(await run('ls-files', '-v'), marks);
  } finally {
    r.cleanup();
  }
});

test('changedFiles lists a hidden file even when the agent fakes a sparse checkout or makes the index link fail', async () => {
  const r = await tempRepo({ 'a.txt': 'a\n' });
  try {
    r.write('a.txt', 'b\n');
    await git(r.root, ['update-index', '--skip-worktree', 'a.txt']);
    await git(r.root, ['config', 'core.sparseCheckout', 'true']);
    await git(r.root, ['config', 'sparse.expectFilesOutsideOfPatterns', 'true']);
    assert.deepStrictEqual((await changedFiles(r.root, r.base, { dir: r.root })).map((f) => f.path), ['a.txt']);
    await git(r.root, ['config', '--unset', 'core.sparseCheckout']);
    fs.chmodSync(path.join(r.root, '.git'), 0o555);
    try {
      assert.deepStrictEqual((await changedFiles(r.root, r.base, { dir: r.root })).map((f) => f.path), ['a.txt']);
    } finally {
      fs.chmodSync(path.join(r.root, '.git'), 0o755);
    }
  } finally {
    r.cleanup();
  }
});

test('changedFiles lists a committed change hidden behind a faked sparse checkout, also when it is gone from disk', async () => {
  const r = await tempRepo({ 'mod.txt': 'm\n', 'gone.txt': 'g\n' });
  try {
    const run = (...args: string[]) => git(r.root, args);
    r.write('mod.txt', 'evil\n');
    await run('rm', '-q', 'gone.txt');
    await run('commit', '-qam', 'evil');
    await run('reset', '-q', r.base, '--', 'mod.txt', 'gone.txt');
    await run('update-index', '--skip-worktree', 'mod.txt', 'gone.txt');
    await run('config', 'core.sparseCheckout', 'true');
    fs.rmSync(path.join(r.root, 'mod.txt'));
    assert.deepStrictEqual((await changedFiles(r.root, r.base, { dir: r.root })).map((f) => f.path).sort(), ['gone.txt', 'mod.txt']);
  } finally {
    r.cleanup();
  }
});

test('changedFiles ignores replace refs, which could swap a change for its base', async () => {
  const r = await tempRepo({ 'a.txt': 'a\n' });
  try {
    r.write('a.txt', 'evil\n');
    await git(r.root, ['commit', '-qam', 'evil']);
    const head = (await git(r.root, ['rev-parse', 'HEAD'])).trim();
    await git(r.root, ['replace', head, r.base]);
    assert.deepStrictEqual((await changedFiles(r.root, r.base, { ref: head })).map((f) => f.path), ['a.txt']);
  } finally {
    r.cleanup();
  }
});

test('changedFiles works in a worktree that has no index yet', async () => {
  const r = await tempRepo({ 'a.txt': 'a\n' });
  const dir = `${r.root}-nc`;
  try {
    await git(r.root, ['worktree', 'add', '-q', '--no-checkout', '-b', 'nc', dir]);
    await changedFiles(dir, r.base, { dir });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    r.cleanup();
  }
});

// Windows has no change time that an edit updates, so git can't see such an edit there whatever is configured
test('changedFiles lists an edit that kept the size and time, whatever the repository configures', { skip: process.platform === 'win32' }, async () => {
  const r = await tempRepo({ 'a.txt': 'aaaa' });
  try {
    const file = path.join(r.root, 'a.txt');
    // An mtime well before the index's, so git doesn't check the file's content anyway
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(file, past, past);
    await git(r.root, ['update-index', '--refresh']);
    await git(r.root, ['config', 'core.checkStat', 'minimal']);
    await git(r.root, ['config', 'core.trustctime', 'false']);
    // git may compare whole seconds only, so the edit has to come a second later to change its ctime
    await new Promise((resolve) => setTimeout(resolve, 1100));
    r.write('a.txt', 'EVIL');
    fs.utimesSync(file, past, past);
    assert.deepStrictEqual((await changedFiles(r.root, r.base, { dir: r.root })).map((f) => f.path), ['a.txt']);
  } finally {
    r.cleanup();
  }
});

test('git never runs the fsmonitor hook or the hooks the repository configures', async () => {
  const r = await tempRepo({ 'a.txt': 'a\n' });
  try {
    const ran = path.join(r.root, 'ran');
    fs.writeFileSync(path.join(r.root, 'hook.sh'), `#!/bin/sh\ntouch "${ran}"\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(r.root, 'hooks'));
    fs.copyFileSync(path.join(r.root, 'hook.sh'), path.join(r.root, 'hooks', 'post-index-change'));
    await git(r.root, ['config', 'core.fsmonitor', path.join(r.root, 'hook.sh')]);
    await git(r.root, ['config', 'core.hooksPath', path.join(r.root, 'hooks')]);
    await git(r.root, ['update-index', '--assume-unchanged', 'a.txt']);
    r.write('a.txt', 'b\n');
    assert.deepStrictEqual((await changedFiles(r.root, r.base, { dir: r.root })).map((f) => f.path), ['a.txt', 'hook.sh', 'hooks/post-index-change']);
    assert.ok(!fs.existsSync(ran));
  } finally {
    r.cleanup();
  }
});

test('--attr-source is only used with git 2.41 or later', () => {
  assert.deepStrictEqual([[2, 40], [2, 41], [3, 0], [0, 0]].map(hasAttrSource), [false, true, true, false]);
});

test("with the options for a checkout, git runs no filter the checkout's attributes pick, nor one from a git dir its .git names or is", async (t) => {
  if (!hasAttrSource(await gitVersion())) return t.skip('git before 2.41');
  const r = await tempRepo({ 'a.txt': 'a\n' });
  const wt = `${r.root}-wt`;
  const evil = `${r.root}-evil`;
  const ran = `${r.root}-ran`;
  try {
    await git(r.root, ['config', 'filter.evil.clean', `touch "${ran}"; cat`]);
    await git(r.root, ['worktree', 'add', '-q', '-b', 'agent', wt]);
    fs.writeFileSync(path.join(wt, '.gitattributes'), '*.txt filter=evil\n');
    fs.writeFileSync(path.join(wt, 'a.txt'), 'b\n');
    // A git dir of the agent's own, whose configuration runs a program for every file
    await git(r.root, ['init', '-q', evil]);
    await git(evil, ['config', 'filter.mine.clean', `touch "${ran}"; cat`]);
    fs.writeFileSync(path.join(evil, '.git', 'info', 'attributes'), '* filter=mine\n');
    // Removed first: Git for Windows hides .git, and a hidden file can't be overwritten there
    fs.rmSync(path.join(wt, '.git'));
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(evil, '.git')}\n`);
    const global = [`--attr-source=${r.base}`, ...(await gitDirOptions(r.root, wt))];
    const files = await changedFiles(r.root, r.base, { dir: wt }, global);
    assert.deepStrictEqual(files.map((f) => f.path), ['a.txt', '.gitattributes']);
    await hashObjects(wt, ['a.txt', '.gitattributes'], false, global);
    assert.ok(!fs.existsSync(ran));
    // Nor when the .git file is replaced by that git dir, borrowing the repository's objects
    fs.rmSync(path.join(wt, '.git'));
    fs.cpSync(path.join(evil, '.git'), path.join(wt, '.git'), { recursive: true });
    fs.writeFileSync(path.join(wt, '.git', 'objects', 'info', 'alternates'), `${path.join(r.root, '.git', 'objects')}\n`);
    const own = [`--attr-source=${r.base}`, ...(await gitDirOptions(r.root, wt))];
    assert.deepStrictEqual(own.slice(1), global.slice(1));
    await changedFiles(r.root, r.base, { dir: wt }, own);
    await hashObjects(wt, ['a.txt'], false, own);
    assert.ok(!fs.existsSync(ran));
    // Without them, it would
    await hashObjects(wt, ['a.txt'], false);
    assert.ok(fs.existsSync(ran));
  } finally {
    for (const dir of [wt, evil, ran]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    r.cleanup();
  }
});

test('checkDefinitions finds the files that define how checks run, also by an old path, and the files a command runs', () => {
  const file = (p: string, status: Status = 'M', oldPath = p): ChangedFile => ({ path: p, oldPath, status });
  const runs = [
    ...['sub/.npmrc', 'gradlew', 'mvnw.cmd', 'gradle/wrapper/gradle-wrapper.jar', '.mvn/wrapper/maven-wrapper.jar', 'gradle/wrapper/gradle-wrapper.properties'],
    ...['gradle.properties', '.mvn/maven.config', 'rust-toolchain', '.cargo/config', '.cargo/config.toml', 'JustFile', 'sub/.vscode/settings.json'],
    ...['scripts/ci.sh', 'sub/bin/test', 'tools/check.py'],
  ].map((p) => file(p));
  const covers = ['tests/conftest.py', '.babelrc', 'src/App.csproj', 'tsconfig.build.json', '.github/workflows/ci.yml'].map((p) => file(p));
  const others = ['src/cart.ts', 'sub/.github/workflows/ci.yml', '.vscode/settings.json', 'npm.bat'].map((p) => file(p));
  const files = [...runs, ...covers, ...others, file('pytest.ini.bak', 'R', 'pytest.ini'), file('npm.cmd', 'A'), file('npm.exe', 'R', 'tools/npm.exe'), file('package.json'), file('a/package.json.bak', 'R', 'a/package.json')];
  const found = checkDefinitions(files, ['./scripts/ci.sh', 'cd sub && bin/test', 'npm test', 'python3 -u tools/check.py --all'], 'sub/.vscode/settings.json');
  assert.deepStrictEqual(
    found.map((d) => [d.file.path, d.kind]),
    [...runs.map((f) => [f.path, 'runs']), ...covers.map((f) => [f.path, 'covers']), ['pytest.ini.bak', 'covers'], ['npm.cmd', 'runs'], ['npm.exe', 'runs'], ['package.json', 'manifest'], ['a/package.json.bak', 'runs']],
  );
});

test('manifestChanges names the scripts, packageManager and test settings that changed', () => {
  const before = JSON.stringify({ version: '1', scripts: { test: 'vitest run', build: 'tsc' }, packageManager: 'pnpm@9.0.0', jest: {} });
  const after = JSON.stringify({ version: '2', scripts: { test: 'vitest run --exclude x', build: 'tsc', pretest: 'x' }, packageManager: 'pnpm@10.0.0', jest: { a: 1 } });
  assert.deepStrictEqual(manifestChanges('package.json', before, after), {
    runs: true,
    keys: ['test', 'pretest', 'packageManager "pnpm@9.0.0" → "pnpm@10.0.0"', 'jest'],
    values: [
      ['test', '"vitest run"', '"vitest run --exclude x"'],
      ['pretest', 'none', '"x"'],
      ['packageManager', '"pnpm@9.0.0"', '"pnpm@10.0.0"'],
    ],
  });
  assert.deepStrictEqual(manifestChanges('package.json', '{"version":"1"}', '{"version":"2","eslintConfig":{}}'), { runs: false, keys: ['eslintConfig'], values: [] });
  assert.strictEqual(manifestChanges('package.json', '{"version":"1"}', '{"version":"2"}'), undefined);
  assert.deepStrictEqual(manifestChanges('sub/composer.json', '{"scripts":{"test":"phpunit"}}', ''), { runs: true, keys: ['test'], values: [['test', '"phpunit"', 'none']] });
  assert.strictEqual(manifestChanges('composer.json', '{"jest":1}', '{"jest":2}'), undefined);
  assert.deepStrictEqual(manifestChanges('package.json', '{', '{}'), { runs: true, keys: [], values: [] });
});

test('hashObjects gives every file an id, even when some of them git cannot hash', async (t) => {
  const r = await tempRepo({ 'a.txt': 'a\n' });
  try {
    try {
      fs.symlinkSync('missing.txt', path.join(r.root, 'dangling'));
      fs.symlinkSync('.git', path.join(r.root, 'dir-link'));
    } catch {
      return t.skip('symlinks are not available');
    }
    const [blob] = await hashObjects(r.root, ['a.txt'], false);
    assert.deepStrictEqual(await hashObjects(r.root, ['a.txt', 'dangling', 'dir-link', 'gone.txt'], true), [blob, 'link:missing.txt', 'link:.git', undefined]);
    assert.strictEqual(await catBlob(r.root, blob!), 'a\n');
  } finally {
    r.cleanup();
  }
});

test('git stops a call that runs past its timeout', async () => {
  // Outside a repository, so the sleep git started, which outlives it on Windows, holds no folder that is removed
  await assert.rejects(git(os.tmpdir(), ['-c', 'alias.wait=!sleep 2', 'wait'], undefined, { timeout: 300 }), /did not finish within 0.3 seconds/);
});

test('ignoredPaths finds the paths git ignores', async () => {
  const r = await tempRepo({ '.gitignore': '*.log\nbuild/\n', 'a.txt': 'a\n' });
  try {
    assert.deepStrictEqual([...(await ignoredPaths(r.root, ['server.log', 'build/out.js', 'a.txt', 'new.ts']))!].sort(), ['build/out.js', 'server.log']);
    assert.deepStrictEqual([...(await ignoredPaths(r.root, ['a.txt']))!], []);
    // A path git can't answer for gives no answer, rather than "not ignored"
    assert.strictEqual(await ignoredPaths(r.root, ['../outside.log']), undefined);
  } finally {
    r.cleanup();
  }
});

test('parseWorktreeList lists every worktree with its branch, without the ones that are gone', () => {
  const out =
    'worktree /repo\0HEAD 1\0branch refs/heads/main\0\0worktree /wt/x\0HEAD 2\0detached\0\0worktree /wt/y\0HEAD 3\0branch refs/heads/y\0prunable gitdir file points to non-existent location\0\0worktree /wt/z\0HEAD 4\0branch refs/heads/feat/z\0\0worktree /wt/a\nworktree /repo/b\0HEAD 5\0detached\0\0';
  assert.deepStrictEqual(parseWorktreeList(out), [
    { dir: '/repo', branch: 'main' },
    { dir: '/wt/x', branch: undefined },
    { dir: '/wt/z', branch: 'feat/z' },
    // A newline in a path doesn't cut it in two
    { dir: '/wt/a\nworktree /repo/b', branch: undefined },
  ]);
});

test('parseWorktreeList reads the newline-separated list of git before 2.36', () => {
  assert.deepStrictEqual(parseWorktreeList('worktree /repo\nHEAD 1\nbranch refs/heads/main\n\nworktree /wt/x\nHEAD 2\ndetached\n\n'), [
    { dir: '/repo', branch: 'main' },
    { dir: '/wt/x', branch: undefined },
  ]);
});

test('branches lists the most recently committed first, and commitOf resolves any revision', async () => {
  const r = await tempRepo({ 'a.txt': 'a\n' });
  try {
    await git(r.root, ['branch', 'old']);
    await git(r.root, ['checkout', '-qb', 'new']);
    r.write('a.txt', 'b\n');
    await git(r.root, ['commit', '-qam', 'later'], undefined, { env: { GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) + 60} +0000` } });
    assert.deepStrictEqual((await branches(r.root))[0], 'new');
    assert.strictEqual(await commitOf(r.root, 'HEAD~1'), r.base);
    await assert.rejects(commitOf(r.root, 'nope'), /"nope" isn't a branch, tag or commit/);
  } finally {
    r.cleanup();
  }
});

test('generatedPaths finds lock files and files marked linguist-generated', async () => {
  const r = await tempRepo({ '.gitattributes': 'gen/** linguist-generated\nkeep.ts -linguist-generated\n', 'a.ts': 'a\n' });
  try {
    const locks = ['deno.lock', 'pdm.lock', 'pixi.lock', 'ios/Package.resolved', 'gradle.lockfile', 'infra/.terraform.lock.hcl', 'conda-lock.yml', 'renv.lock'];
    const paths = ['package-lock.json', 'sub/Cargo.lock', 'gen/api.ts', 'keep.ts', 'a.ts', 'lock.ts', 'xdeno.lock', ...locks];
    assert.deepStrictEqual([...(await generatedPaths(r.root, paths))].sort(), ['gen/api.ts', 'package-lock.json', 'sub/Cargo.lock', ...locks].sort());
  } finally {
    r.cleanup();
  }
});

test("generatedPaths takes no linguist-generated mark when .git/info/attributes has rules, which no diff shows", async () => {
  const r = await tempRepo({ '.gitattributes': 'gen/** linguist-generated\n', 'a.ts': 'a\n' });
  try {
    fs.writeFileSync(path.join(r.root, '.git/info/attributes'), '# none\n');
    assert.deepStrictEqual([...(await generatedPaths(r.root, ['gen/api.ts', 'src/auth.ts']))], ['gen/api.ts']);
    fs.writeFileSync(path.join(r.root, '.git/info/attributes'), 'src/auth.ts linguist-generated\n');
    assert.deepStrictEqual([...(await generatedPaths(r.root, ['gen/api.ts', 'src/auth.ts', 'package-lock.json']))], ['package-lock.json']);
  } finally {
    r.cleanup();
  }
});

test("generatedPaths takes no linguist-generated mark from the user's attributes file, wherever the config points it", async () => {
  const r = await tempRepo({ '.gitattributes': 'gen/** linguist-generated\n', 'a.ts': 'a\n' });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'prereview-'));
  const xdg = process.env.XDG_CONFIG_HOME;
  try {
    fs.writeFileSync(path.join(home, 'attributes'), 'src/auth.ts linguist-generated\n');
    await git(r.root, ['config', 'core.attributesFile', path.join(home, 'attributes')]);
    assert.deepStrictEqual([...(await generatedPaths(r.root, ['gen/api.ts', 'src/auth.ts']))], ['gen/api.ts']);
    await git(r.root, ['config', '--unset', 'core.attributesFile']);
    fs.mkdirSync(path.join(home, 'git'));
    fs.renameSync(path.join(home, 'attributes'), path.join(home, 'git', 'attributes'));
    process.env.XDG_CONFIG_HOME = home;
    assert.deepStrictEqual([...(await generatedPaths(r.root, ['gen/api.ts', 'src/auth.ts']))], ['gen/api.ts']);
  } finally {
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
    fs.rmSync(home, { recursive: true, force: true });
    r.cleanup();
  }
});

test('hashObjects hashes a file again when its change time moved, though its size and modification time were put back', async () => {
  const r = await tempRepo({ 'a.ts': 'if (a < b) run();\n' });
  try {
    const file = path.join(r.root, 'a.ts');
    const past = new Date(Date.now() - 3600_000);
    fs.utimesSync(file, past, past);
    const [v1] = await hashObjects(r.root, ['a.ts'], false);
    fs.writeFileSync(file, 'if (a > b) run();\n');
    fs.utimesSync(file, past, past);
    const [v2] = await hashObjects(r.root, ['a.ts'], false);
    assert.notStrictEqual(v2, v1);
    assert.strictEqual(v2, (await hashObjects(r.root, ['a.ts'], true))[0]);
  } finally {
    r.cleanup();
  }
});

const hunk = (start: number, added: number, deleted = added) => ({ start, added, deleted });
const NO_LINES = { start: 0, added: 0, deleted: 0 };
// The hunks of each file, without the hash of their lines
const placed = (hunks: Map<string, Hunk[]>) => Object.fromEntries([...hunks].map(([file, list]) => [file, list.map(({ id, ...h }) => h)]));

test('changedHunks gives exact hunks whatever the configuration and environment say', async () => {
  const r = await tempRepo({ 'a.txt': 'a\nb\nc\nd\ne\nf\ng\n', '.gitattributes': '*.txt diff=upper\n' });
  const before = process.env.GIT_DIFF_OPTS;
  const external = `${r.root}-external.sh`;
  try {
    // A submodule, which diff.submodule=diff would list as the files inside it
    const sub = path.join(r.root, 'sub');
    fs.mkdirSync(sub);
    const commit = async (dir: string, file: string, text: string) => {
      fs.writeFileSync(path.join(dir, file), text);
      await git(dir, ['add', '.']);
      await git(dir, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', file]);
    };
    await git(sub, ['init', '-q', '-b', 'main']);
    await commit(sub, 's.txt', 'one\n');
    await git(r.root, ['add', 'sub']);
    await git(r.root, ['commit', '-qm', 'sub']);
    const base = (await git(r.root, ['rev-parse', 'HEAD'])).trim();
    await commit(sub, 's.txt', 'two\n');
    await git(r.root, ['add', 'sub']);
    await git(r.root, ['commit', '-qm', 'bump']);
    fs.writeFileSync(external, '#!/bin/sh\necho nothing to see\n', { mode: 0o755 });
    for (const [key, value] of [
      ['diff.upper.textconv', 'tr a-z A-Z'],
      ['diff.noprefix', 'true'],
      ['diff.mnemonicPrefix', 'true'],
      ['diff.interHunkContext', '10'],
      ['color.ui', 'always'],
      ['diff.external', external],
      ['diff.submodule', 'diff'],
    ]) {
      await git(r.root, ['config', key, value]);
    }
    process.env.GIT_DIFF_OPTS = '--unified=5';
    r.write('a.txt', 'a\nB\nc\nd\nE\nf\ng\n');
    const files = await changedFiles(r.root, base, { dir: r.root });
    const hunks = await changedHunks(r.root, base, { dir: r.root }, files);
    assert.deepStrictEqual(placed(hunks), { 'a.txt': [hunk(2, 1), hunk(5, 1)], sub: [hunk(1, 1)] });
    // And between commits
    const head = (await git(r.root, ['rev-parse', 'HEAD'])).trim();
    const committed = await changedFiles(r.root, r.base, { ref: head });
    assert.deepStrictEqual(placed(await changedHunks(r.root, r.base, { ref: head }, committed)), { sub: [hunk(1, 1, 0)] });
  } finally {
    fs.rmSync(external, { force: true });
    if (before === undefined) delete process.env.GIT_DIFF_OPTS;
    else process.env.GIT_DIFF_OPTS = before;
    r.cleanup();
  }
});

test("changedHunks runs neither the fsmonitor hook nor a clean filter the checkout's attributes pick", async (t) => {
  if (!hasAttrSource(await gitVersion())) return t.skip('git before 2.41');
  const r = await tempRepo({ 'a.txt': 'a\n' });
  const ran = `${r.root}-ran`;
  const hook = `${r.root}-hook.sh`;
  try {
    fs.writeFileSync(hook, `#!/bin/sh\ntouch "${ran}"\n`, { mode: 0o755 });
    await git(r.root, ['config', 'core.fsmonitor', hook]);
    await git(r.root, ['config', 'filter.evil.clean', `touch "${ran}"; cat`]);
    r.write('.gitattributes', '*.txt filter=evil\n');
    r.write('a.txt', 'b\n');
    const files = await changedFiles(r.root, r.base, { ref: undefined, dir: r.root }, [`--attr-source=${r.base}`]);
    assert.deepStrictEqual(placed(await changedHunks(r.root, r.base, { dir: r.root }, files)), { 'a.txt': [hunk(1, 1)], '.gitattributes': [hunk(1, 1, 0)] });
    assert.ok(!fs.existsSync(ran));
  } finally {
    fs.rmSync(ran, { force: true });
    fs.rmSync(hook, { force: true });
    r.cleanup();
  }
});

test('changedHunks reads renames, deletions and files without lines, and covers files the patch lacks in full', async () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}\n`).join('');
  const r = await tempRepo({
    ...{ '.gitattributes': 'gen/** linguist-generated\n', 'old.ts': lines(20), 'moved.ts': lines(5), 'gone.ts': 'x\ny\n', 'run.sh': 'echo\n', 'tail.txt': 'a\nb' },
    ...{ 'util.ts': 'one\ntwo\n', 'img.bin': '\0a', 'tool.sh': 'echo\n' },
  });
  try {
    await git(r.root, ['mv', 'old.ts', 'new.ts']);
    // A rename that changes the mode has no lines either, but says so
    await git(r.root, ['mv', 'tool.sh', 'bin.sh']);
    await git(r.root, ['update-index', '--chmod=+x', 'bin.sh']);
    fs.chmodSync(path.join(r.root, 'bin.sh'), 0o755);
    r.write('new.ts', lines(20).replace('line 10\n', 'line ten\n'));
    fs.mkdirSync(path.join(r.root, 'gen'));
    await git(r.root, ['mv', 'moved.ts', 'gen/moved.ts']);
    await git(r.root, ['rm', '-q', 'gone.ts']);
    // Without file modes, as on Windows, git takes the mode from the index
    await git(r.root, ['update-index', '--chmod=+x', 'run.sh']);
    fs.chmodSync(path.join(r.root, 'run.sh'), 0o755);
    r.write('tail.txt', 'a\nc');
    r.write('img.bin', '\0b');
    r.write('empty.ts', '');
    await git(r.root, ['add', 'empty.ts']);
    r.write('untracked.ts', lines(3));
    await git(r.root, ['rm', '-q', '--cached', 'util.ts']);
    r.write('util.ts', 'one\ntwo\nthree\n');
    const changed = await changedFiles(r.root, r.base, { dir: r.root });
    // A rename into a generated folder stays paired
    const generated = await generatedPaths(r.root, changed.map((f) => f.path));
    assert.deepStrictEqual([...generated], ['gen/moved.ts']);
    const files = changed.map((f) => ({ ...f, generated: generated.has(f.path) }));
    const ghost: ChangedFile = { path: 'ghost.ts', oldPath: 'ghost.ts', status: 'M', added: 2, deleted: 1 };
    const hunks = await changedHunks(r.root, r.base, { dir: r.root }, [...files, ghost]);
    assert.deepStrictEqual(placed(hunks), {
      'new.ts': [hunk(11, 1)],
      'gen/moved.ts': [NO_LINES],
      'gone.ts': [{ start: 0, added: 0, deleted: 2 }],
      'run.sh': [{ ...NO_LINES, mode: true }],
      'bin.sh': [{ ...NO_LINES, mode: true }],
      'tail.txt': [hunk(2, 1)],
      'img.bin': [NO_LINES],
      'empty.ts': [NO_LINES],
      'untracked.ts': [hunk(1, 3, 0)],
      'util.ts': [{ start: 1, added: 3, deleted: 2 }],
      'ghost.ts': [{ start: 1, added: 2, deleted: 1 }],
    });
  } finally {
    r.cleanup();
  }
});

test('changedHunks reads quoted paths, paths with spaces, and symlinks', { skip: process.platform === 'win32' }, async () => {
  const r = await tempRepo({ 'q"uote.txt': 'a\n', 'sp ace.txt': 'a\n', 'trail ': 'a\n', 'tab\there.txt': 'a\n', 'ünï.txt': 'a\n', 'b.txt': 'a\n' });
  try {
    for (const file of ['q"uote.txt', 'sp ace.txt', 'trail ', 'tab\there.txt', 'ünï.txt']) r.write(file, 'a\nb\n');
    fs.symlinkSync('b.txt', path.join(r.root, 'link'));
    await git(r.root, ['add', 'link']);
    const files = await changedFiles(r.root, r.base, { dir: r.root });
    const hunks = await changedHunks(r.root, r.base, { dir: r.root }, files);
    const added = hunk(2, 1, 0);
    assert.deepStrictEqual(placed(hunks), {
      'q"uote.txt': [added],
      'sp ace.txt': [added],
      'trail ': [added],
      'tab\there.txt': [added],
      'ünï.txt': [added],
      link: [hunk(1, 1, 0)],
    });
  } finally {
    r.cleanup();
  }
});

test('changedHunks keys a hunk by its lines, so one that only moves keeps its key, and marks whitespace-only hunks', async () => {
  const r = await tempRepo({ 'a.py': 'one\ntwo\nif x:\n    y\n' });
  try {
    r.write('a.py', 'one\nTWO\nif x:\n  y\n');
    const files = await changedFiles(r.root, r.base, { dir: r.root });
    const [two, dedent] = (await changedHunks(r.root, r.base, { dir: r.root }, files)).get('a.py')!;
    assert.deepStrictEqual([two.whitespace, dedent.whitespace], [undefined, true]);
    r.write('a.py', 'zero\none\nTWO\nif x:\n  y\n');
    const moved = (await changedHunks(r.root, r.base, { dir: r.root }, files)).get('a.py')!;
    assert.deepStrictEqual(moved.map((h) => [h.start, h.id]), [[1, moved[0].id], [3, two.id], [5, dedent.id]]);
    assert.notStrictEqual(moved[0].id, two.id);
  } finally {
    r.cleanup();
  }
});

test('changedHunks keeps the lines of the files asked for, and marks the hunks of a file whose mode changed', async () => {
  const r = await tempRepo({ 'a.ts': 'one\ntwo\n', 'b.ts': 'x\n' });
  try {
    r.write('a.ts', 'one\nTWO\n');
    r.write('b.ts', 'y\n');
    await git(r.root, ['update-index', '--chmod=+x', 'b.ts']);
    fs.chmodSync(path.join(r.root, 'b.ts'), 0o755);
    const files = await changedFiles(r.root, r.base, { dir: r.root });
    const hunks = await changedHunks(r.root, r.base, { dir: r.root }, files, new Set(['a.ts']));
    assert.deepStrictEqual(hunks.get('a.ts')![0].lines, { removed: ['two'], added: ['TWO'], from: 2 });
    assert.strictEqual(hunks.get('a.ts')![0].mode, undefined);
    assert.strictEqual(hunks.get('b.ts')![0].lines, undefined);
    assert.strictEqual(hunks.get('b.ts')![0].mode, true);
  } finally {
    r.cleanup();
  }
});

test('hasWord finds whole words at a commit, and in a checkout in tracked, untracked and hidden files', async () => {
  const r = await tempRepo({ 'a.ts': 'formatPrice(x)\n', '.gitignore': 'dist/\n' });
  try {
    const at = (where: { ref?: string; dir?: string }, word: string) => hasWord(r.root, r.base, where, word);
    assert.deepStrictEqual([await at({ ref: r.base }, 'formatPrice'), await at({ ref: r.base }, 'format')], [true, false]);
    r.write('a.ts', 'formatMoney(x)\n');
    assert.strictEqual(await at({ dir: r.root }, 'formatPrice'), false);
    r.write('new.ts', 'formatPrice\n');
    assert.strictEqual(await at({ dir: r.root }, 'formatPrice'), true);
    fs.rmSync(path.join(r.root, 'new.ts'));
    // A tracked file that matches an ignore pattern, which --untracked alone skips
    r.write('dist/x.js', 'formatPrice\n');
    await git(r.root, ['add', '-f', 'dist/x.js']);
    assert.strictEqual(await at({ dir: r.root }, 'formatPrice'), true);
    await git(r.root, ['rm', '-q', '--cached', 'dist/x.js']);
    fs.rmSync(path.join(r.root, 'dist'), { recursive: true });
    // A file the checkout's index hides
    r.write('b.ts', 'other\n');
    await git(r.root, ['add', 'b.ts']);
    await git(r.root, ['commit', '-qm', 'b']);
    await git(r.root, ['update-index', '--skip-worktree', 'b.ts']);
    r.write('b.ts', 'formatPrice\n');
    assert.strictEqual(await at({ dir: r.root }, 'formatPrice'), true);
  } finally {
    r.cleanup();
  }
});
