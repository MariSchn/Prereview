import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { orderFiles } from '../fileTree';
import { ChangedFile, Hunk, git } from '../git';
import { CodeRef, ReviewData, Step } from '../model';
import {
  TourContext,
  checkHunk,
  checkableRenames,
  completedFiles,
  coverage,
  entryFlag,
  entryLines,
  existingFiles,
  filesInSteps,
  fixRequest,
  mechanicalNeeds,
  hunkKey,
  isStopOf,
  notInWalkthrough,
  notePlace,
  readingRank,
  renameKey,
  renameable,
  stepChange,
  stepHash,
  stepState,
  stopKeys,
  threadInStep,
  tourSteps,
  unsafeNames,
  walkthroughState,
  writtenEntries,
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

test('a step is stale when code under its entries changed since its record and the agent left it as it was', () => {
  const step = entries('cart', [{ file: 'src/cart.ts', startLine: 4, endLine: 9, note: 'total()' }, { file: 'test/cart.test.ts' }]);
  const record = { hash: stepHash(step), title: 'cart', written: writtenEntries(step), lines: entryLines(step), blobs: {} };
  assert.strictEqual(stepChange(step, record, []), undefined);
  assert.deepStrictEqual(stepChange(step, record, ['src/cart.ts']), { kind: 'stale', files: ['src/cart.ts'] });
  // New line numbers alone don't change what the step says
  const moved = { ...step, code: [{ ...step.code[0], startLine: 6, endLine: 11 }, step.code[1]] };
  assert.deepStrictEqual(stepChange(moved, record, ['src/cart.ts']), { kind: 'stale', files: ['src/cart.ts'] });
  assert.deepStrictEqual(stepChange({ ...step, body: 'Rewritten' }, record, ['src/cart.ts']), { kind: 'rewritten' });
  assert.strictEqual(stepChange(entries('new', [{ file: 'src/cart.ts' }]), undefined, ['src/cart.ts']), undefined);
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

const tour = (context: Partial<TourContext> = {}): TourContext => ({ present: new Set(), visited: new Set(), reviewed: () => false, since: () => undefined, ...context });

test('the tour takes the steps in order, then the changes no step claims, then the mechanical steps, one stop per entry', () => {
  const files = [changed('a.ts'), changed('b.ts'), changed('c.ts'), { ...changed('gone.ts'), status: 'D' as const }];
  const hunks = new Map([
    ['a.ts', [lines(10, 2), lines(30, 1)]],
    ['b.ts', [lines(5, 1)]],
    ['c.ts', [lines(1, 3, 0)]],
    ['gone.ts', [{ start: 0, added: 0, deleted: 4 }]],
  ]);
  const list = [
    entries('rename', [{ file: 'c.ts' }], true),
    entries('cart', [{ file: 'a.ts', startLine: 10, endLine: 11, note: 'total()' }, { file: 'README.md', startLine: 4, endLine: 6 }, { file: 'nowhere.ts' }]),
    entries('api', [{ file: 'b.ts' }, { file: 'gone.ts' }]),
  ];
  const steps = tourSteps(list, files, hunks, tour({ present: new Set(['README.md']) }));
  assert.deepStrictEqual(
    steps.map((t) => [t.step?.id, t.number, t.stops.map((s) => [s.file, s.note, s.line])]),
    [
      // A file that doesn't exist isn't a stop; one that is unchanged opens as it is
      ['cart', 2, [['a.ts', 9, 10], ['README.md', 3, 4]]],
      ['api', 3, [['b.ts', 4, 5], ['gone.ts', 0, 1]]],
      [undefined, undefined, [['a.ts', 29, 30]]],
      // An added file's note goes above its first line
      ['rename', 1, [['c.ts', 0, 1]]],
    ],
  );
  assert.deepStrictEqual([steps[0].stops[0].key, steps[2].stops[0].key], [stopKeys(list[1])[0], hunkKey('a.ts', hunks.get('a.ts')!, hunks.get('a.ts')![1])]);
});

test("a note goes above the entry's first changed line, after the line a deletion follows, or above the entry without changes", () => {
  assert.deepStrictEqual(notePlace({ startLine: 12 }, [lines(10, 5)]), { note: 11, line: 12 });
  assert.deepStrictEqual(notePlace({}, [lines(20, 1), { start: 7, added: 0, deleted: 2 }]), { note: 7, line: 7 });
  assert.deepStrictEqual(notePlace({ startLine: 40 }, []), { note: 39, line: 40 });
  assert.deepStrictEqual(notePlace({}, [{ start: 0, added: 0, deleted: 0 }]), { note: 1, line: 1 });
});

test('changes no step claims are visited by their content, and a step changed since reviewed has stops only in its changed files', () => {
  const files = [changed('a.ts'), changed('b.ts'), changed('new.ts')];
  const moved = { ...lines(3, 1), id: 'x' };
  const hunks = new Map([['a.ts', [lines(1, 1)]], ['b.ts', [lines(1, 1)]], ['new.ts', [moved]]]);
  const list = [entries('s', [{ file: 'a.ts' }, { file: 'b.ts' }])];
  const before = { ...lines(9, 1), id: 'x' };
  const visited = new Set([hunkKey('new.ts', [before], before)]);
  const steps = tourSteps(list, files, hunks, tour({ visited, since: () => ['b.ts'] }));
  assert.deepStrictEqual(steps[0].stops.map((s) => [s.file, s.since]), [['b.ts', true]]);
  assert.strictEqual(steps[1].reviewed, true);
  assert.strictEqual(tourSteps(list, files, new Map([...hunks, ['new.ts', [{ ...moved, id: 'y' }]]]), tour({ visited }))[1].reviewed, false);
});

test('changes no step claims with the same content in one file are stops of their own', () => {
  const hunks = new Map([['x.ts', [{ ...lines(2, 1, 1), id: 'same' }, { ...lines(10, 1, 1), id: 'same' }]]]);
  const [rest] = tourSteps([], [changed('x.ts')], hunks, tour());
  assert.deepStrictEqual(rest.stops.map((s) => s.line), [2, 10]);
  assert.strictEqual(new Set(rest.stops.map((s) => s.key)).size, 2);
});

test("a step is reviewed when its files are viewed or its mark matches, and changed since reviewed once it doesn't", () => {
  const s = entries('s', [{ file: 'a.ts', note: 'n' }]);
  const files = [changed('a.ts')];
  const same = () => false;
  const mark = { hash: stepHash(s), blobs: { 'a.ts': 'b1' } };
  assert.strictEqual(stepState(s, files, undefined, same, () => true), 'reviewed');
  assert.strictEqual(stepState(s, files, undefined, same, () => false), 'unreviewed');
  assert.strictEqual(stepState(s, files, mark, same, () => false), 'reviewed');
  assert.strictEqual(stepState(s, files, mark, () => true, () => false), 'changed');
  assert.strictEqual(stepState({ ...s, body: 'rewritten' }, files, mark, same, () => false), 'changed');
  // New line numbers alone don't count
  assert.strictEqual(stepState(entries('s', [{ file: 'a.ts', startLine: 3, endLine: 4, note: 'n' }]), files, mark, same, () => false), 'reviewed');
});

test('a file is complete once a reviewed step claims each of its hunks, or no step does and the tour visited it', () => {
  const files = [changed('cart.ts'), changed('promo.ts'), changed('yarn.lock', true)];
  const hunks = new Map([['cart.ts', [lines(10, 2), lines(40, 1), lines(80, 1)]], ['promo.ts', [lines(1, 1)]], ['yarn.lock', [lines(1, 1)]]]);
  const list = [entries('a', [{ file: 'cart.ts', startLine: 10, endLine: 12 }]), entries('b', [{ file: 'cart.ts', startLine: 40, endLine: 40 }, { file: 'yarn.lock' }])];
  const done = (reviewed: string[], visited: number[]) =>
    completedFiles(list, (s) => reviewed.includes(s.id), files, hunks, (_, h) => visited.includes(h.start)).map((f) => f.path);
  assert.deepStrictEqual(done(['a'], []), []);
  assert.deepStrictEqual(done(['a', 'b'], []), []);
  assert.deepStrictEqual(done(['a', 'b'], [80]), ['cart.ts']);
  assert.deepStrictEqual(done([], [1]), ['promo.ts']);
});

test("a file waits for every step that names it, so marking one step never makes another reviewed", () => {
  const files = [changed('a.ts'), changed('b.ts')];
  const hunks = new Map([['a.ts', [lines(3, 1), lines(15, 1)]], ['b.ts', [lines(1, 1)]]]);
  const list = [
    entries('overview', [{ file: 'a.ts' }]),
    entries('detail', [{ file: 'a.ts', startLine: 15, endLine: 15 }]),
    // Lines that claim no hunk
    entries('context', [{ file: 'b.ts', startLine: 9, endLine: 9 }]),
  ];
  const done = (reviewed: string[]) => completedFiles(list, (s) => reviewed.includes(s.id), files, hunks, () => true).map((f) => f.path);
  assert.deepStrictEqual(done(['overview']), []);
  assert.deepStrictEqual(done(['overview', 'detail']), ['a.ts']);
  assert.deepStrictEqual(done([]), []);
  assert.deepStrictEqual(done(['context']), ['b.ts']);
  const twice = [entries('one', [{ file: 'a.ts' }]), entries('two', [{ file: 'a.ts' }])];
  assert.deepStrictEqual(completedFiles(twice, (s) => s.id === 'one', files, hunks, () => false), []);
});

test("a visit stays with its entry when the agent rewrites the step, and a stop with real changes isn't whitespace-only", () => {
  const files = [changed('a.ts'), changed('b.ts'), changed('c.ts')];
  const hunks = new Map([['a.ts', [lines(3, 1)]], ['b.ts', [lines(1, 1), { ...lines(5, 1, 1), whitespace: true as const }]], ['c.ts', [lines(1, 1)]]]);
  const before = tourSteps([entries('other', [{ file: 'b.ts' }, { file: 'c.ts' }])], files, hunks, tour())[0];
  const visited = new Set([before.stops[0].key]);
  const after = tourSteps([entries('other', [{ file: 'a.ts', startLine: 3, endLine: 3 }, { file: 'b.ts' }, { file: 'c.ts' }])], files, hunks, tour({ visited }))[0];
  assert.deepStrictEqual(after.stops.map((s) => [s.file, visited.has(s.key), s.whitespace]), [['a.ts', false, undefined], ['b.ts', true, undefined], ['c.ts', false, undefined]]);
  assert.strictEqual(after.stops[2].key, before.stops[1].key);
  // Entries alike are stops of their own
  assert.strictEqual(new Set(tourSteps([entries('s', [{ file: 'a.ts' }, { file: 'a.ts' }])], files, hunks, tour())[0].stops.map((s) => s.key)).size, 2);
  const [only] = tourSteps([entries('w', [{ file: 'b.ts', startLine: 5, endLine: 5 }])], files, hunks, tour())[0].stops;
  assert.strictEqual(only.whitespace, true);
});

// A hunk with its lines, `added` and `removed` as diffs show them
const diff = (start: number, removed: string[], added: string[]): Hunk => ({ start, added: added.length, deleted: removed.length, lines: { removed, added } });
const check = (file: string, hunk: Hunk, renames: Record<string, string> = {}, unchecked: string[] = []) => {
  const { result, reason } = checkHunk(changed(file), hunk, new Map(Object.entries(renames)), unchecked);
  return `${result}: ${reason}`;
};
const RENAME = { formatPrice: 'formatMoney' };

test('a hunk of a mechanical step is confirmed when it is only the declared renames, in code', () => {
  assert.strictEqual(check('a.ts', diff(3, ['  return formatPrice(total);'], ['  return formatMoney(total);']), RENAME), 'confirmed: only the declared renames');
  assert.strictEqual(check('a.tsx', diff(3, ['<p>{formatPrice(x)}</p>'], ['<p>{formatMoney(x)}</p>']), RENAME), 'confirmed: only the declared renames');
  // A renamed word in element text is text users see
  assert.strictEqual(check('a.tsx', diff(3, ['<p>Use formatPrice here</p>'], ['<p>Use formatMoney here</p>']), RENAME), 'not confirmed: a rename in element text, which users may see');
  assert.strictEqual(check('a.tsx', diff(3, ['const f = (x) => formatPrice(x);'], ['const f = (x) => formatMoney(x);']), RENAME), 'confirmed: only the declared renames');
  // As whole words only
  assert.strictEqual(check('a.ts', diff(3, ['formatPrices(x)'], ['formatMoneys(x)']), RENAME), 'not confirmed: more than the declared renames');
  // Code inside a template literal is code, and a string the rename leaves alone is fine
  assert.strictEqual(check('a.ts', diff(3, ['`${formatPrice(x)} €`'], ['`${formatMoney(x)} €`']), RENAME), 'confirmed: only the declared renames');
  assert.strictEqual(check('a.ts', diff(3, ['log("formatPrice"); formatPrice(x)'], ['log("formatPrice"); formatMoney(x)']), RENAME), 'confirmed: only the declared renames');
  // A rename inside a string changes behavior, such as a key
  assert.strictEqual(check('a.ts', diff(3, ["t('formatPrice')"], ["t('formatMoney')"]), RENAME), 'disproved: renamed inside a string: read it');
  assert.strictEqual(check('a.json', diff(3, ['  "formatPrice": 1'], ['  "formatMoney": 1']), RENAME), 'disproved: renamed inside a string: read it');
  assert.strictEqual(check('a.ts', diff(3, ['`price: ${x} formatPrice`'], ['`price: ${x} formatMoney`']), RENAME), 'disproved: renamed inside a string: read it');
  assert.strictEqual(check('a.ts', diff(3, ['return /formatPrice/.test(s);'], ['return /formatMoney/.test(s);']), RENAME), 'disproved: renamed inside a string: read it');
  assert.strictEqual(check('a.go', diff(3, ['cmd := `echo ${formatPrice}`'], ['cmd := `echo ${formatMoney}`']), RENAME), 'disproved: renamed inside a string: read it');
  // Also of a rename Prereview can't check
  assert.strictEqual(check('a.ts', diff(3, ["t('formatPrice')"], ["t('formatMoney')"]), {}, ['formatPrice']), 'disproved: renamed inside a string: read it');
  // Prose has no strings
  assert.strictEqual(check('README.md', diff(3, ["Don't call formatPrice twice."], ["Don't call formatMoney twice."]), RENAME), 'confirmed: only the declared renames');
});

test("renames Prereview can't check leave a hunk with the old name not confirmed", () => {
  assert.deepStrictEqual(
    [['formatPrice', 'formatMoney'], ['false', 'true'], ['10', '100'], ['a.b', 'c'], ['x', 'x'], ['$el', '_el']].map(([from, to]) => renameable(from, to)),
    [true, false, false, false, false, true],
  );
  assert.strictEqual(check('a.ts', diff(3, ['retry = false;'], ['retry = true;']), {}, ['false']), "not confirmed: can't check the rename");
  assert.strictEqual(check('a.ts', diff(3, ['limit = 10;'], ['limit = 100;']), {}, ['10']), "not confirmed: can't check the rename");
  assert.strictEqual(check('a.ts', diff(3, ['limit = 10;'], ['limit = 100;'])), 'not confirmed: different code');
  assert.strictEqual(check('a.ts', diff(3, ['a.b = 1;'], ['c = 1;']), {}, ['a.b']), "not confirmed: can't check the rename");
  const steps = [{ ...entries('r', [{ file: 'a.ts' }, { file: 'gone.ts' }], true), renames: { formatPrice: 'formatMoney', false: 'true' } }, entries('s', [{ file: 'b.ts' }])];
  assert.deepStrictEqual(mechanicalNeeds(steps, [changed('a.ts'), changed('b.ts')]), { files: ['a.ts'], renames: [['formatPrice', 'formatMoney']] });
});

test('a rename is checked only when the new name is new and the old one is gone, at a commit and in a checkout', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prereview-')));
  try {
    const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
    await git(root, ['init', '-q', '-b', 'main']);
    write('a.ts', 'export function formatPrice() {}\nexport function total() {}\nexport function round() {}\nexport function sum() {}\n');
    write('b.ts', 'export function cents() {}\n');
    await git(root, ['add', '.']);
    await git(root, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base']);
    const base = (await git(root, ['rev-parse', 'HEAD'])).trim();
    // Renamed; total onto cents, which the base has; round kept beside its new name; sum renamed only here
    write('a.ts', 'export function formatMoney() {}\nexport function cents() {}\nexport function round() {}\nexport function roundUp() {}\n');
    const renames: [string, string][] = [['formatPrice', 'formatMoney'], ['total', 'cents'], ['round', 'roundUp'], ['sum', 'add']];
    const found = await checkableRenames(root, base, { dir: root }, renames);
    assert.deepStrictEqual([...found], [renameKey('formatPrice', 'formatMoney'), renameKey('sum', 'add')]);
    // The same at a commit
    await git(root, ['add', '.']);
    await git(root, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'rename']);
    const head = (await git(root, ['rev-parse', 'HEAD'])).trim();
    assert.deepStrictEqual([...(await checkableRenames(root, base, { ref: head }, renames))], [...found]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('whitespace within lines is confirmed only outside literals and only where the file type never depends on it', () => {
  const indent = diff(3, ['  a = formatPrice(1);', 'if (x)  y();'], ['    a = formatMoney(1);', 'if (x) y();']);
  assert.strictEqual(check('a.ts', indent, RENAME), 'confirmed: only the declared renames and whitespace');
  assert.strictEqual(check('a.go', diff(3, ['\tx := 1'], ['    x := 1'])), 'confirmed: only whitespace');
  for (const file of ['a.tsx', 'a.py', 'a.yaml', 'Makefile', 'a.md']) {
    assert.strictEqual(check(file, diff(3, ['  x = 1 '], ['  x = 1'])), 'not confirmed: whitespace, which this type of file can depend on', file);
  }
  assert.strictEqual(check('a.ts', diff(3, ['a = "x  y";'], ['a = "x y";'])), 'not confirmed: whitespace inside a string');
  assert.strictEqual(check('a.ts', diff(3, ['a = `x  ${y}`;'], ['a = `x ${y}`;'])), 'not confirmed: whitespace inside a string');
  assert.strictEqual(check('a.ts', diff(3, ['re = /a  b/;'], ['re = /a b/;'])), 'not confirmed: whitespace inside a string');
  // After an operator a / starts a regular expression, after a postfix ++ a division
  assert.strictEqual(check('a.ts', diff(3, ['s = x + /a  b/.source;'], ['s = x + /a b/.source;'])), 'not confirmed: whitespace inside a string');
  assert.strictEqual(check('a.ts', diff(3, ['y = i++ /  2;'], ['y = i++ / 2;'])), 'confirmed: only whitespace');
  assert.strictEqual(check('a.ts', diff(3, ['return /^a b$/.test(s);'], ['return /^a  b$/.test(s);'])), 'not confirmed: whitespace inside a string');
  assert.strictEqual(check('a.ts', diff(3, ['const f = () => /^a b$/;'], ['const f = () => /^a  b$/;'])), 'not confirmed: whitespace inside a string');
  // A line that ends inside a literal may have lost track of a string
  for (const [file, removed, added] of [
    ['a.ts', ['const  s = `a', 'x  y`;'], ['const s = `a', 'x y`;']],
    ['a.go', ['s  := `a', 'x  y`'], ['s := `a', 'x y`']],
    ['a.ts', ["return'a  b';"], ["return'a b';"]],
    ['a.rs', ['let s = r#"a "  b"#;'], ['let s = r#"a " b"#;']],
    ['a.rs', [`let s: &'static str = "it's  fine";`], [`let s: &'static str = "it's fine";`]],
  ] as const) {
    assert.strictEqual(check(file, diff(3, [...removed], [...added])), 'not confirmed: whitespace inside a string', removed[0]);
  }
  // Only ASCII whitespace separates tokens: JavaScript ends a line at U+2028, and CSS keeps a non-breaking space in a name
  assert.strictEqual(check('a.ts', diff(3, ['  return x + 1;'], ['  return x + 1;'])), 'not confirmed: different code');
  assert.strictEqual(check('a.css', diff(3, ['.a .b {}'], ['.a .b {}'])), 'not confirmed: different code');
  // Whitespace in a comment, or around a division, is outside literals
  assert.strictEqual(check('a.ts', diff(3, ['x = a  / b; // it  is'], ['x = a / b; // it is'])), 'confirmed: only whitespace');
  // Splitting or joining tokens is more than whitespace
  assert.strictEqual(check('a.ts', diff(3, ['f(a,b)'], ['f(a, b)'])), 'not confirmed: different code');
});

test('a changed line break and a hunk with only added or removed lines are not confirmed', () => {
  assert.strictEqual(check('a.ts', diff(3, ['return x + 1;'], ['return', 'x + 1;'])), 'not confirmed: a changed line break');
  // Only the line break at the end of the file differs
  assert.strictEqual(check('a.ts', diff(3, ['x'], ['x'])), 'not confirmed: a changed line break');
  assert.strictEqual(check('a.ts', diff(3, [], ['a();', 'b();'])), 'not confirmed: only added lines, possibly moved code');
  assert.strictEqual(check('a.ts', diff(3, ['a();'], [])), 'not confirmed: only removed lines, possibly moved code');
  // A moved file whose import paths changed
  const moved: ChangedFile = { path: 'src/b/x.ts', oldPath: 'src/x.ts', status: 'R', added: 1, deleted: 1 };
  assert.strictEqual(checkHunk(moved, diff(1, ["import { y } from './y';"], ["import { y } from '../y';"]), new Map(), []).reason, 'different code');
});

test('of hunks without lines, only a file moved unchanged is confirmed', () => {
  const none: Hunk = { start: 0, added: 0, deleted: 0 };
  const file = (f: Partial<ChangedFile>): ChangedFile => ({ path: 'b.ts', oldPath: 'a.ts', status: 'R', added: 0, deleted: 0, ...f });
  const reason = (f: ChangedFile, h: Hunk) => checkHunk(f, h, new Map(), []);
  assert.deepStrictEqual(reason(file({}), none), { result: 'confirmed', reason: 'moved unchanged' });
  // A rename that changes the mode, a binary file and a mode change
  assert.strictEqual(reason(file({}), { ...none, mode: true }).result, 'not confirmed');
  assert.strictEqual(reason(file({ added: undefined, deleted: undefined }), none).result, 'not confirmed');
  assert.strictEqual(reason(file({ status: 'M', oldPath: 'b.ts' }), { ...none, mode: true }).result, 'not confirmed');
});

test("in the example, receipt.ts:18 isn't confirmed and the other files of the rename are, so they are skimmed", () => {
  const files = ['src/utils/money.ts', 'src/ui/CartView.tsx', 'src/ui/OrderSummary.tsx', 'src/emails/receipt.ts', 'src/cart.ts'].map((p) => changed(p));
  const renamed = (start: number, line: string) => diff(start, [line], [line.replace('formatPrice', 'formatMoney')]);
  const hunks = new Map([
    ['src/utils/money.ts', [renamed(4, 'export function formatPrice(cents: number): string {')]],
    ['src/ui/CartView.tsx', [renamed(12, '<span>{formatPrice(total)}</span>')]],
    ['src/ui/OrderSummary.tsx', [renamed(30, '<td>{formatPrice(line.total)}</td>')]],
    ['src/emails/receipt.ts', [diff(18, ['  return `${formatPrice(total)} €`;'], ['  return `${formatMoney(total)}`;'])]],
    ['src/cart.ts', [renamed(3, "import { formatPrice } from './utils/money';"), lines(40, 50, 8)]],
  ]);
  const rename = { ...entries('rename', ['src/utils/money.ts', 'src/ui/CartView.tsx', 'src/ui/OrderSummary.tsx', 'src/emails/receipt.ts', 'src/cart.ts:3'].map((c) => {
    const [file, line] = c.split(':');
    return line ? { file, startLine: Number(line), endLine: Number(line) } : { file };
  }), true), renames: RENAME };
  const list = [entries('cart', [{ file: 'src/cart.ts', startLine: 40, endLine: 96 }]), rename];
  const result = coverage(list, files, hunks, new Set([renameKey('formatPrice', 'formatMoney')]));
  assert.deepStrictEqual(
    result.steps[1].checks.map((c) => [c.file, c.check.result, c.check.reason]),
    [
      ['src/utils/money.ts', 'confirmed', 'only the declared renames'],
      ['src/ui/CartView.tsx', 'confirmed', 'only the declared renames'],
      ['src/ui/OrderSummary.tsx', 'confirmed', 'only the declared renames'],
      ['src/emails/receipt.ts', 'not confirmed', 'more than the declared renames'],
      ['src/cart.ts', 'confirmed', 'only the declared renames'],
    ],
  );
  // cart.ts has changes a step that isn't mechanical claims, so it is read
  assert.deepStrictEqual([...result.confirmed], ['src/utils/money.ts', 'src/ui/CartView.tsx', 'src/ui/OrderSummary.tsx']);
  assert.deepStrictEqual([result.read, result.skim], [58 + 2, 8]);
  const found = filesInSteps(list, files, new Set(), result.checked);
  assert.deepStrictEqual(files.map((f) => found.get(f.path)?.label), ['mechanical, confirmed', 'mechanical, confirmed', 'mechanical, confirmed', 'mechanical, not confirmed', undefined]);
  // Without the rename checked, nothing is skimmed
  assert.deepStrictEqual([coverage(list, files, hunks, new Set()).skim, coverage(list, files, hunks).skim], [0, 0]);
});

test('a mechanical step tours only the changes Prereview could not confirm, and none another step also claims', () => {
  const files = [changed('a.ts'), changed('b.ts'), changed('c.ts')];
  const bad = diff(9, ["t('formatPrice')"], ["t('formatMoney')"]);
  const hunks = new Map([
    ['a.ts', [diff(1, ['formatPrice()'], ['formatMoney()']), bad]],
    ['b.ts', [diff(5, ['x = formatPrice'], ['x = formatMoney + 1'])]],
    ['c.ts', [diff(2, ['old()'], ['formatMoney()'])]],
  ]);
  const rename = { ...entries('rename', [{ file: 'a.ts' }, { file: 'b.ts' }, { file: 'c.ts' }], true), renames: RENAME };
  const list = [rename, entries('c', [{ file: 'c.ts' }])];
  const covered = coverage(list, files, hunks, new Set([renameKey('formatPrice', 'formatMoney')]));
  assert.strictEqual(covered.checks.has(hunks.get('c.ts')![0]), false);
  assert.deepStrictEqual(covered.uncovered, []);
  const plan = tourSteps(list, files, hunks, tour({ checks: covered.checks }));
  const mechanical = plan.find((t) => t.step?.id === 'rename')!;
  assert.deepStrictEqual(
    mechanical.stops.map((s) => [s.file, s.line, s.entry, s.check?.result]),
    [
      ['a.ts', 9, 0, 'disproved'],
      ['b.ts', 5, 1, 'not confirmed'],
    ],
  );
  assert.ok(mechanical.stops.every((s) => isStopOf(rename, s.key)));
  // Once every change is confirmed, the step has no stops
  const fine = new Map([...hunks, ['a.ts', [hunks.get('a.ts')![0]]], ['b.ts', [diff(5, ['x = formatPrice'], ['x = formatMoney'])]]]);
  const all = coverage(list, files, fine, new Set([renameKey('formatPrice', 'formatMoney')]));
  assert.deepStrictEqual(tourSteps(list, files, fine, tour({ checks: all.checks })).find((t) => t.step?.id === 'rename')!.stops, []);
  // c.ts has a change the other step claims, so it isn't confirmed as a file
  assert.deepStrictEqual([...all.confirmed], ['a.ts', 'b.ts']);
});

test("a rename where Prereview can't tell strings from code is not confirmed, never disproved", () => {
  const unsure = "not confirmed: can't tell whether it renames inside a string";
  const rename = (file: string, line: string) => check(file, diff(3, [line], [line.replace('formatPrice', 'formatMoney')]), RENAME);
  // Other languages' strings, with interpolation or // as floor division
  assert.strictEqual(rename('a.py', 'x = cents // 100; key = "formatPrice"'), unsure);
  assert.strictEqual(rename('a.py', 'print(f"{formatPrice(x)}")'), unsure);
  assert.strictEqual(rename('a.cs', 'var s = $"{formatPrice(x)}";'), unsure);
  assert.strictEqual(rename('a.kt', 'val s = "${formatPrice(x)}"'), unsure);
  // A quote that doesn't close on its line, as for a Rust lifetime or a template literal that goes on
  assert.strictEqual(rename('a.rs', 'fn show(s: &\'static str) -> String { formatPrice(s) }'), unsure);
  assert.strictEqual(rename('a.ts', 'const s = `total: ${x} formatPrice'), unsure);
  // An apostrophe isn't a quote
  assert.strictEqual(rename('a.ts', " * Formats the order's total with formatPrice."), 'confirmed: only the declared renames');
  assert.strictEqual(rename('a.py', "# Don't call formatPrice here"), 'confirmed: only the declared renames');
  assert.strictEqual(rename('a.tsx', "<p>Don't pay {formatPrice(x)}</p>"), 'confirmed: only the declared renames');
  assert.strictEqual(rename('a.tsx', "<p>Don't</p> {t('formatPrice')}"), 'disproved: renamed inside a string: read it');
  // A file whose mode changed
  assert.strictEqual(check('a.ts', { ...diff(3, ['formatPrice()'], ['formatMoney()']), mode: true }, RENAME), 'not confirmed: a changed mode');
});

test('a change Prereview confirmed holds no file up, so a file a mechanical step shares completes with the other step', () => {
  const files = [changed('money.ts'), changed('cart.ts')];
  const renamed = (start: number, line: string) => diff(start, [line], [line.replace('formatPrice', 'formatMoney')]);
  const hunks = new Map([
    ['money.ts', [renamed(4, 'export function formatPrice() {')]],
    ['cart.ts', [renamed(3, "import { formatPrice } from './money';"), lines(40, 8)]],
  ]);
  const rename = { ...entries('rename', [{ file: 'money.ts' }, { file: 'cart.ts', startLine: 3, endLine: 3 }], true), renames: RENAME };
  const list = [entries('cart', [{ file: 'cart.ts', startLine: 40, endLine: 47 }]), rename];
  const { checks } = coverage(list, files, hunks, new Set([renameKey('formatPrice', 'formatMoney')]));
  const done = (reviewed: string[], hunks: Map<string, Hunk[]>) =>
    completedFiles(list, (s) => reviewed.includes(s.id), files, hunks, (_, h) => checks.get(h)?.result === 'confirmed').map((f) => f.path);
  assert.deepStrictEqual(done([], hunks), ['money.ts']);
  assert.deepStrictEqual(done(['cart'], hunks), ['money.ts', 'cart.ts']);
  // A change of the rename left to read waits for it
  const open = new Map([...hunks, ['cart.ts', [diff(3, ['a'], ['b']), lines(40, 8)]]]);
  assert.deepStrictEqual(done(['cart'], open), ['money.ts']);
  assert.deepStrictEqual(done(['cart', 'rename'], open), ['money.ts', 'cart.ts']);
});
