import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { orderFiles } from '../fileTree';
import { git } from '../git';
import { ReviewData, Step } from '../model';
import { entryFlag, existingFiles, notInWalkthrough, readingRank, unsafeNames, walkthroughState } from '../walkthrough';

const step = (id: string, files: string[], mechanical?: boolean): Step => ({ id, title: id, mechanical, code: files.map((file) => ({ file })) });
const review = (data: Partial<ReviewData>): ReviewData => ({ title: '', description: '', base: 'main', target: null, threads: [], ...data });

test('the reading order follows the steps, then files in no step, files only in mechanical steps and generated files', () => {
  const files = ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'package-lock.json'].map((p) => ({ path: p, generated: p === 'package-lock.json' }));
  const steps = [step('rename', ['a.ts', 'e.ts'], true), step('model', ['d.ts', 'package-lock.json']), step('cart', ['b.ts', 'd.ts', 'e.ts'])];
  assert.deepStrictEqual(orderFiles(files, readingRank(steps)).map((f) => f.path), ['d.ts', 'b.ts', 'e.ts', 'c.ts', 'a.ts', 'package-lock.json']);
  assert.deepStrictEqual(orderFiles(files, readingRank([])), orderFiles(files));
});

test('changed files no step names are listed, but lock and generated files are not', () => {
  const files = [{ path: 'a.ts' }, { path: 'b.ts' }, { path: 'yarn.lock', generated: true }];
  assert.deepStrictEqual(notInWalkthrough([step('one', ['a.ts', 'unchanged.ts'])], files).map((f) => f.path), ['b.ts']);
});

test('entries are flagged in generated, unchanged and missing files', () => {
  const files = [{ path: 'a.ts' }, { path: 'yarn.lock', generated: true }];
  const flag = (file: string) => entryFlag({ file }, files, new Set(['README.md']));
  assert.deepStrictEqual(['a.ts', 'yarn.lock', 'README.md', 'gone.ts'].map(flag), [undefined, 'generated', 'context', 'not found']);
});

test('a renamed file named by its old path counts as named', () => {
  const files = [{ path: 'b.ts' }, { path: 'new.ts', oldPath: 'old.ts' }];
  const steps = [step('one', ['old.ts'])];
  assert.deepStrictEqual(notInWalkthrough(steps, files).map((f) => f.path), ['b.ts']);
  assert.deepStrictEqual(orderFiles(files, readingRank(steps)).map((f) => f.path), ['new.ts', 'b.ts']);
  assert.strictEqual(entryFlag({ file: 'old.ts' }, files, new Set()), undefined);
});

test('only files count as there, in a checkout and at a commit, not folders', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prereview-')));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'a\n');
    fs.writeFileSync(path.join(root, 'x blob 1'), '');
    await git(root, ['init', '-q', '-b', 'main']);
    await git(root, ['add', '.']);
    await git(root, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'files']);
    const asked = ['src/a.ts', 'src', 'missing.ts', 'x blob 1', 'x blob 2', 'bad\nsrc/a.ts'];
    assert.deepStrictEqual([...(await existingFiles(root, { dir: root }, asked))].sort(), ['src/a.ts', 'x blob 1']);
    const head = (await git(root, ['rev-parse', 'HEAD'])).trim();
    assert.deepStrictEqual([...(await existingFiles(root, { ref: head }, asked))].sort(), ['src/a.ts', 'x blob 1']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the walkthrough prompt is not offered for branch names a shell would act on', () => {
  assert.strictEqual(unsafeNames({ base: 'origin/main', target: 'agent/discount-codes_2.0' }), false);
  assert.strictEqual(unsafeNames({ base: 'main', target: null }), false);
  for (const target of ['x$(touch pwned)', 'a;b', 'a|b', "it's", 'a`b`', 'a&b']) assert.strictEqual(unsafeNames({ base: 'main', target }), true);
  assert.strictEqual(walkthroughState(review({ target: 'x$(id)' })), 'unsafeNames');
  assert.strictEqual(walkthroughState(review({ walkthrough: { steps: [] } })), 'none');
  assert.strictEqual(walkthroughState(review({ walkthrough: 'unreadable' })), 'unreadable');
  assert.strictEqual(walkthroughState(review({ target: 'x$(id)', walkthrough: { steps: [step('a', [])] } })), 'steps');
});
