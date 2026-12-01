import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { orderFiles } from '../fileTree';
import { ChangedFile, Hunk, git } from '../git';
import { CodeRef, ReviewData, Step } from '../model';
import {
  coverage,
  entryFlag,
  existingFiles,
  filesInSteps,
  fixRequest,
  notInWalkthrough,
  readingRank,
  stepChange,
  stepHash,
  threadInStep,
  unsafeNames,
  walkthroughState,
} from '../walkthrough';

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

const changed = (p: string, generated?: boolean): ChangedFile => ({ path: p, oldPath: p, status: 'M', generated });
const lines = (start: number, added: number, deleted = 0): Hunk => ({ start, added, deleted });
const entries = (id: string, code: CodeRef[], mechanical?: boolean): Step => ({ id, title: id, mechanical, code });

test('entries claim the hunks they overlap, deletions next to them and, with a bare path, all of them', () => {
  const deletion: Hunk = { start: 30, added: 0, deleted: 4 };
  const hunks = new Map([['a.ts', [lines(10, 3), lines(20, 1), deletion]]]);
  const claims = (ref: Omit<CodeRef, 'file'>) => coverage([entries('s', [{ file: 'a.ts', ...ref }])], [changed('a.ts')], hunks).steps[0].claims[0];
  assert.deepStrictEqual(
    [{ startLine: 12, endLine: 15 }, { startLine: 13, endLine: 19 }, { startLine: 9, endLine: 21 }, { startLine: 30, endLine: 30 }, { startLine: 31, endLine: 40 }, { startLine: 32, endLine: 40 }, {}].map(claims),
    [1, 0, 2, 1, 1, 0, 3],
  );
});

test('a hunk without lines is claimed by any entry naming its file, and generated files need no step', () => {
  const files = [changed('img.png'), changed('a.ts'), changed('yarn.lock', true)];
  const hunks = new Map([
    ['img.png', [{ start: 0, added: 0, deleted: 0 }]],
    ['a.ts', [lines(1, 2), lines(40, 1)]],
    ['yarn.lock', [lines(1, 12, 3)]],
  ]);
  const result = coverage([entries('s', [{ file: 'img.png', startLine: 5, endLine: 5 }, { file: 'a.ts', startLine: 1, endLine: 1 }, { file: 'yarn.lock' }])], files, hunks);
  assert.deepStrictEqual(result.steps[0].claims, [1, 1, 0]);
  assert.deepStrictEqual(result.uncovered.map((u) => [u.file.path, u.hunks]), [['a.ts', [lines(40, 1)]]]);
  assert.deepStrictEqual([result.read, result.generated], [3, 15]);
});

test('steps add up the hunks they claim, a hunk two steps claim counts once in the budget, and a large step is flagged', () => {
  const files = [changed('a.ts'), changed('b.ts')];
  const hunks = new Map([
    ['a.ts', [lines(1, 300, 20), lines(400, 90)]],
    ['b.ts', [lines(5, 10, 2)]],
  ]);
  const steps = [entries('one', [{ file: 'a.ts' }, { file: 'b.ts', startLine: 5, endLine: 6 }]), entries('two', [{ file: 'a.ts', startLine: 400, endLine: 420 }])];
  const result = coverage(steps, files, hunks);
  assert.deepStrictEqual(
    result.steps.map((s) => [s.claims, s.added, s.deleted, s.large]),
    [
      [[2, 1], 400, 22, true],
      [[1], 90, 0, false],
    ],
  );
  assert.deepStrictEqual([result.read, result.uncovered], [422, []]);
});

test('a step is stale when a file it names changed since the hand-off and the agent left it as it was', () => {
  const step = entries('cart', [{ file: 'src/cart.ts', startLine: 4, endLine: 9, note: 'total()' }, { file: 'test/cart.test.ts' }]);
  const kept = { cart: { hash: stepHash(step), title: 'cart' } };
  assert.strictEqual(stepChange(step, kept, []), undefined);
  assert.deepStrictEqual(stepChange(step, kept, [changed('src/cart.ts'), changed('other.ts')]), { kind: 'stale', files: ['src/cart.ts'] });
  // New line numbers alone don't change what the step says
  const moved = { ...step, code: [{ ...step.code[0], startLine: 6, endLine: 11 }, step.code[1]] };
  assert.deepStrictEqual(stepChange(moved, kept, [changed('src/cart.ts')]), { kind: 'stale', files: ['src/cart.ts'] });
  assert.deepStrictEqual(stepChange({ ...step, body: 'Rewritten' }, kept, [changed('src/cart.ts')]), { kind: 'rewritten' });
  assert.strictEqual(stepChange(entries('new', [{ file: 'src/cart.ts' }]), kept, [changed('src/cart.ts')]), undefined);
  // A title Prereview filled in moves with the step's place without making it rewritten
  const untitled = { ...step, title: 'Step 2', untitled: true };
  assert.strictEqual(stepHash({ ...untitled, title: 'Step 3' }), stepHash(untitled));
});

test('the request to fix the walkthrough names the stale steps and the changes no step explains', () => {
  assert.strictEqual(
    fixRequest(['checkout', 'rename'], ['src/legacy/promo.ts:12-14', 'test/api/fixtures.ts']),
    'Please check whether steps `checkout` and `rename` still match their code, change a step only if it doesn\'t, and say which in your reply. ' +
      'No step explains `src/legacy/promo.ts:12-14` or `test/api/fixtures.ts`; add each to the step it belongs to, or to a new one.',
  );
  assert.match(fixRequest(['cart'], [])!, /^Please check whether step `cart` still matches its code/);
  assert.strictEqual(fixRequest([], []), undefined);
});

test('threads are listed under the steps whose entries their lines overlap, and under the step they were left on', () => {
  const step = entries('cart', [{ file: 'a.ts', startLine: 10, endLine: 20 }, { file: 'b.ts' }]);
  const thread = (t: object) => ({ id: 't', resolved: false, comments: [], ...t });
  const files = [changed('a.ts'), changed('b.ts')];
  const cases = [
    [{ file: 'a.ts' }, { start: 20, end: 22 }],
    [{ file: 'a.ts' }, { start: 21, end: 22 }],
    [{ file: 'a.ts', side: 'base' }, { start: 12, end: 12 }],
    // Deleted lines are within an entry that names the whole file
    [{ file: 'b.ts', side: 'base' }, { start: 5, end: 5 }],
    [{ file: 'b.ts' }, { start: 99, end: 99 }],
    [{ step: 'cart' }, undefined],
    [{}, undefined],
  ] as const;
  assert.deepStrictEqual(
    cases.map(([t, span]) => threadInStep(step, thread(t), span, files)),
    [true, false, false, true, true, true, false],
  );
});

test('Changed Files gives each file its steps, its first note and what the walkthrough leaves out', () => {
  const files = [changed('a.ts'), changed('b.ts'), changed('c.ts'), changed('d.ts'), changed('yarn.lock', true)];
  const steps = [entries('one', [{ file: 'a.ts', note: 'The type' }, { file: 'b.ts', startLine: 3, endLine: 4 }]), entries('two', [{ file: 'b.ts', note: 'Its use' }]), entries('rename', [{ file: 'c.ts' }], true)];
  const found = filesInSteps(steps, files, new Set(['b.ts']));
  assert.deepStrictEqual(
    files.map((f) => [found.get(f.path)?.steps, found.get(f.path)?.label, found.get(f.path)?.note]),
    [
      [[1], undefined, 'The type'],
      [[1, 2], 'partly not in the walkthrough', 'Its use'],
      [[3], 'mechanical, not confirmed', undefined],
      [[], 'not in the walkthrough', undefined],
      [[], undefined, undefined],
    ],
  );
  assert.deepStrictEqual(found.get('b.ts')?.entries, ['Step 1 · one, lines 3–4', 'Step 2 · two: Its use']);
  assert.strictEqual(filesInSteps([], files).size, 0);
});
