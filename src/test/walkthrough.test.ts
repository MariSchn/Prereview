import { removeDir, tempDir } from './temp';
import * as assert from 'assert';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { test } from 'node:test';
import { orderFiles } from '../fileTree';
import { ChangedFile, Hunk, changedFiles, changedHunks, git } from '../git';
import { CodeRef, Flow, ReviewData, Sequence, Step, Table } from '../model';
import {
  TourContext,
  Checking,
  Coverage,
  MoveCheck,
  checkHunk,
  checkLabel,
  checkableRenames,
  completedFiles,
  coverage,
  entryFlag,
  entryLines,
  existingFiles,
  filesInSteps,
  fileText,
  fixRequest,
  mechanicalNeeds,
  hunkKey,
  hunkSpan,
  moveLabel,
  moves,
  notInWalkthrough,
  notePlace,
  readingRank,
  renameKey,
  reflection,
  renameable,
  stepChange,
  stepHash,
  stepState,
  stopKeys,
  threadInStep,
  tourSteps,
  uncoveredChanges,
  unsafeNames,
  valueRenames,
  hintPlace,
  walkthroughHints,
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
  const root = tempDir();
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
    removeDir(root);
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

test("a step's pictures count toward what it says, without their line numbers, and a step without them means what it did", () => {
  const step = entries('cart', [{ file: 'src/cart.ts', startLine: 4, endLine: 9 }]);
  // What a step hashed to before steps could have pictures, so marks and records taken then still match
  const before = createHash('sha1').update(JSON.stringify(['cart', undefined, undefined, undefined, undefined, [['src/cart.ts', undefined]]])).digest('hex');
  assert.strictEqual(stepHash(step), before);
  const flow: Flow = { nodes: [{ id: 'a', label: 'A', code: { file: 'src/cart.ts', startLine: 4, endLine: 9 } }], edges: [] };
  const drawn = { ...step, flow };
  assert.notStrictEqual(stepHash(drawn), before);
  const moved = { ...step, flow: { ...flow, nodes: [{ ...flow.nodes[0], code: { file: 'src/cart.ts', startLine: 6, endLine: 11 } }] } };
  assert.strictEqual(stepHash(moved), stepHash(drawn));
  assert.notStrictEqual(stepHash({ ...step, flow: { ...flow, nodes: [{ ...flow.nodes[0], label: 'B' }] } }), stepHash(drawn));
  assert.notStrictEqual(stepHash({ ...step, flow: { ...flow, nodes: [{ ...flow.nodes[0], change: 'removed' }] } }), stepHash(drawn));
  const cell = (line: number) => ({ text: `src/cart.ts:${line}`, code: { file: 'src/cart.ts', startLine: line, endLine: line } });
  const table: Table = { columns: ['Case'], rows: [{ cells: [cell(4)] }] };
  assert.strictEqual(stepHash({ ...step, table: { ...table, rows: [{ cells: [cell(8)] }] } }), stepHash({ ...step, table }));
  const pin = (line: number) => ({ file: 'test/cart.test.ts', startLine: line, endLine: line + 2 });
  const judged: Table = { ...table, rows: [{ cells: [cell(4)], verdict: 'better', test: pin(3) }] };
  assert.notStrictEqual(stepHash({ ...step, table: judged }), stepHash({ ...step, table }));
  assert.strictEqual(stepHash({ ...step, table: { ...judged, rows: [{ ...judged.rows[0], test: pin(7) }] } }), stepHash({ ...step, table: judged }));
  assert.notStrictEqual(stepHash({ ...step, table: { ...judged, rows: [{ ...judged.rows[0], note: 'Why' }] } }), stepHash({ ...step, table: judged }));
  assert.notStrictEqual(stepHash({ ...step, table: 'unreadable' }), stepHash({ ...step, table }));
  assert.notStrictEqual(stepHash({ ...drawn, flow: { ...flow, cases: [{ label: 'First', nodes: ['a'] }] } }), stepHash(drawn));
  const sequence: Sequence = {
    participants: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', code: { file: 'src/cart.ts', startLine: 4 } }],
    messages: [{ from: 'a', to: 'b', label: 'calls', code: { file: 'src/cart.ts', startLine: 5, endLine: 5 } }],
  };
  const told = stepHash({ ...step, sequence });
  const message = sequence.messages[0];
  assert.strictEqual(stepHash({ ...step, sequence: { ...sequence, messages: [{ ...message, code: { file: 'src/cart.ts', startLine: 9, endLine: 9 } }] } }), told);
  assert.notStrictEqual(stepHash({ ...step, sequence: { ...sequence, messages: [{ ...message, event: true }] } }), told);
  assert.notStrictEqual(stepHash({ ...step, sequence: { ...sequence, cases: [{ label: 'First', messages: [1] }] } }), told);
  // Recorded values count too, and the test that recorded them, but not its line
  const valued = { ...step, code: [{ ...step.code[0], values: { total: '9' } }] };
  assert.notStrictEqual(stepHash(valued), before);
  assert.notStrictEqual(stepHash({ ...valued, code: [{ ...step.code[0], values: { total: '10' } }] }), stepHash(valued));
  const recorded = { ...valued, recorded: { file: 'test/cart.test.ts', startLine: 11 } };
  assert.notStrictEqual(stepHash(recorded), stepHash(valued));
  assert.strictEqual(stepHash({ ...recorded, recorded: { file: 'test/cart.test.ts', startLine: 14 } }), stepHash(recorded));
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
  const found = filesInSteps(steps, files, { ...coverage([], files, new Map()), uncovered: [{ file: files[1], hunks: [] }] });
  assert.deepStrictEqual(
    files.map((f) => [found.get(f.path)?.steps, found.get(f.path)?.label, found.get(f.path)?.note]),
    [
      [[1], undefined, 'The type'],
      [[1, 2], 'partly not in the walkthrough', 'Its use'],
      [[3], 'mechanical', undefined],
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

test("hints name the step and note at each entry's first changed line, and the changes no step claims, except where the tour shows notes", () => {
  const files = [changed('a.ts'), changed('b.ts'), { ...changed('gone.ts'), status: 'D' as const }];
  const hunks = new Map([
    ['a.ts', [lines(10, 2), lines(30, 1)]],
    ['b.ts', [lines(5, 1)]],
    ['gone.ts', [{ start: 0, added: 0, deleted: 4 }]],
  ]);
  const list = [
    { ...entries('cart', [{ file: 'a.ts', startLine: 10, endLine: 11, note: 'total()\nand more' }, { file: 'README.md' }]), title: 'The\ncart' },
    entries('api', [{ file: 'b.ts' }, { file: 'gone.ts' }, { file: 'a.ts', startLine: 11, endLine: 11 }]),
  ];
  const hints = (shown?: [string, number][]) => walkthroughHints(list, files, hunks, new Set((shown ?? []).map(([file, line]) => hintPlace({ file, line })))).map((h) => [h.file, h.line, h.text]);
  assert.deepStrictEqual(hints(), [
    // An unchanged file has no diff to show a hint in
    ['a.ts', 10, 'Step 1 · The cart: total() and more'],
    ['b.ts', 5, 'Step 2 · api'],
    ['gone.ts', 1, 'Step 2 · api'],
    ['a.ts', 11, 'Step 2 · api'],
    ['a.ts', 30, 'Not in the walkthrough'],
  ]);
  // Only where the tour shows a note there's no hint, such as at a re-reviewed step's changed stops but not its others
  assert.deepStrictEqual(hints([['a.ts', 10]]).map((h) => h[2]), ['Step 2 · api', 'Step 2 · api', 'Step 2 · api', 'Not in the walkthrough']);
  assert.deepStrictEqual(hints([['a.ts', 30]]).map((h) => h[2]), ['Step 1 · The cart: total() and more', 'Step 2 · api', 'Step 2 · api', 'Step 2 · api']);
  // Without a walkthrough there are no hints
  assert.deepStrictEqual(walkthroughHints([], files, undefined), []);
  // Steps naming the same line share its hint, and a step without a title goes by its number
  const same = [entries('one', [{ file: 'b.ts' }]), { ...entries('two', [{ file: 'b.ts', note: 'Its use' }]), title: 'Step 2', untitled: true }];
  assert.deepStrictEqual(walkthroughHints(same, files, hunks).filter((h) => h.file === 'b.ts').map((h) => h.text), ['Step 1 · one; Step 2: Its use']);
});

test('the changes no step claims are listed by file in the reading order, with their lines where a step names the file', () => {
  const files = [changed('a.ts'), changed('b.ts'), changed('c.ts'), changed('yarn.lock', true)];
  const hunks = new Map([
    ['a.ts', [lines(10, 2), lines(30, 1)]],
    ['b.ts', [lines(5, 1)]],
    ['c.ts', [lines(1, 1)]],
    ['yarn.lock', [lines(1, 1)]],
  ]);
  const list = [entries('one', [{ file: 'c.ts' }, { file: 'a.ts', startLine: 10, endLine: 11 }])];
  assert.deepStrictEqual(uncoveredChanges(list, files, coverage(list, files, hunks)), [
    { file: 'a.ts', lines: [{ start: 30, end: 30 }] },
    { file: 'b.ts', lines: [] },
  ]);
  // Without hunks, the files no step names
  assert.deepStrictEqual(uncoveredChanges(list, files, undefined), [{ file: 'b.ts', lines: [] }]);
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

// A hunk with its lines, `added` and `removed` as diffs show them, on the same lines of both versions
const diff = (start: number, removed: string[], added: string[]): Hunk => ({ start, added: added.length, deleted: removed.length, lines: { removed, added, from: start } });
// A file's two versions as far as its hunks show them, with blank lines elsewhere
const textOf = (file: string, hunks: Hunk[]) => {
  const side = (pick: (h: Hunk) => [number, string[]]) => {
    const out: string[] = [];
    for (const h of hunks.filter((h) => h.lines)) {
      const [at, list] = pick(h);
      list.forEach((line, i) => (out[at - 1 + i] = line));
    }
    return Array.from(out, (line) => line ?? '').join('\n');
  };
  return fileText(file, side((h) => [h.lines!.from, h.lines!.removed]), side((h) => [h.start, h.lines!.added]));
};
const check = (file: string, hunk: Hunk, renames: Record<string, string> = {}, unchecked: string[] = [], text = textOf(file, [hunk])) => {
  return checkLabel(checkHunk(changed(file), hunk, new Map(Object.entries(renames)), unchecked, text));
};
// What checking takes when git finds the names of these renames as needed
const checking = (hunks: Map<string, Hunk[]>, renames: Record<string, string>): Checking => ({
  renamable: new Set(Object.entries(renames).map(([from, to]) => renameKey(from, to))),
  texts: new Map([...hunks].map(([file, list]) => [file, textOf(file, list)])),
});
const RENAME = { formatPrice: 'formatMoney' };
const UNSURE = "Can't tell: it may rename inside a string";
const ELEMENT_TEXT = "Can't tell: a rename that may be element text, which users may see";
const PROPERTY = "Can't tell: a rename of a property, key or imported name, which Prereview can't check";

test('a hunk of a mechanical step looks mechanical when it is only the declared renames, in code', () => {
  assert.strictEqual(check('a.ts', diff(3, ['  return formatPrice(total);'], ['  return formatMoney(total);']), RENAME), 'Looks like only the declared renames');
  assert.strictEqual(check('a.tsx', diff(3, ['<p>{formatPrice(x)}</p>'], ['<p>{formatMoney(x)}</p>']), RENAME), 'Looks like only the declared renames');
  // A renamed word in element text is text users see, and in markup only code in {…} is surely not element text
  assert.strictEqual(check('a.tsx', diff(3, ['<p>Use formatPrice here</p>'], ['<p>Use formatMoney here</p>']), RENAME), ELEMENT_TEXT);
  assert.strictEqual(check('a.tsx', diff(3, ['const f = (x) => formatPrice(x);'], ['const f = (x) => formatMoney(x);']), RENAME), ELEMENT_TEXT);
  // As whole words only
  assert.strictEqual(check('a.ts', diff(3, ['formatPrices(x)'], ['formatMoneys(x)']), RENAME), "Can't tell: more than the declared renames");
  // Code inside a template literal is code, and a string the rename leaves alone is fine
  assert.strictEqual(check('a.ts', diff(3, ['`${formatPrice(x)} €`'], ['`${formatMoney(x)} €`']), RENAME), 'Looks like only the declared renames');
  assert.strictEqual(check('a.ts', diff(3, ['log("formatPrice"); formatPrice(x)'], ['log("formatPrice"); formatMoney(x)']), RENAME), 'Looks like only the declared renames');
  // A rename inside a string changes behavior, such as a key
  assert.strictEqual(check('a.ts', diff(3, ["t('formatPrice')"], ["t('formatMoney')"]), RENAME), 'Disproved: renamed inside a string: read it');
  assert.strictEqual(check('a.json', diff(3, ['  "formatPrice": 1'], ['  "formatMoney": 1']), RENAME), 'Disproved: renamed inside a string: read it');
  assert.strictEqual(check('a.ts', diff(3, ['`price: ${x} formatPrice`'], ['`price: ${x} formatMoney`']), RENAME), 'Disproved: renamed inside a string: read it');
  assert.strictEqual(check('a.ts', diff(3, ['return /formatPrice/.test(s);'], ['return /formatMoney/.test(s);']), RENAME), 'Disproved: renamed inside a string: read it');
  assert.strictEqual(check('a.go', diff(3, ['cmd := `echo ${formatPrice}`'], ['cmd := `echo ${formatMoney}`']), RENAME), 'Disproved: renamed inside a string: read it');
  // Also of a rename Prereview can't check
  assert.strictEqual(check('a.ts', diff(3, ["t('formatPrice')"], ["t('formatMoney')"]), {}, ['formatPrice']), 'Disproved: renamed inside a string: read it');
  // Prose is text users read
  assert.strictEqual(check('README.md', diff(3, ["Don't call formatPrice twice."], ["Don't call formatMoney twice."]), RENAME), "Can't tell: a rename in text users may read");
});

test("Prereview can't tell about a hunk with the old name of a rename it can't check", () => {
  assert.deepStrictEqual(
    [['formatPrice', 'formatMoney'], ['false', 'true'], ['10', '100'], ['a.b', 'c'], ['x', 'x'], ['$el', '$root']].map(([from, to]) => renameable(from, to)),
    [true, false, false, false, false, true],
  );
  assert.strictEqual(check('a.ts', diff(3, ['retry = false;'], ['retry = true;']), {}, ['false']), "Can't tell: a rename Prereview can't check");
  assert.strictEqual(check('a.ts', diff(3, ['limit = 10;'], ['limit = 100;']), {}, ['10']), "Can't tell: a rename Prereview can't check");
  assert.strictEqual(check('a.ts', diff(3, ['limit = 10;'], ['limit = 100;'])), "Can't tell: different code");
  assert.strictEqual(check('a.ts', diff(3, ['a.b = 1;'], ['c = 1;']), {}, ['a.b']), "Can't tell: a rename Prereview can't check");
  const steps = [{ ...entries('r', [{ file: 'a.ts' }, { file: 'gone.ts' }], true), renames: { formatPrice: 'formatMoney', false: 'true' } }, entries('s', [{ file: 'b.ts' }])];
  assert.deepStrictEqual(mechanicalNeeds(steps, [changed('a.ts'), changed('b.ts')]), { files: ['a.ts'], renames: [['formatPrice', 'formatMoney']] });
});

test('a rename is checked only when the new name is new and the old one is gone, at a commit and in a checkout', async () => {
  const root = tempDir();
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
    const hunksOf = async (target: { ref?: string; dir?: string }) => {
      const files = await changedFiles(root, base, target);
      return changedHunks(root, base, target, files, new Set(files.map((f) => f.path)));
    };
    const found = await checkableRenames(root, base, { dir: root }, renames, await hunksOf({ dir: root }));
    assert.deepStrictEqual([...found], [renameKey('formatPrice', 'formatMoney'), renameKey('sum', 'add')]);
    // The same at a commit
    await git(root, ['add', '.']);
    await git(root, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'rename']);
    const head = (await git(root, ['rev-parse', 'HEAD'])).trim();
    assert.deepStrictEqual([...(await checkableRenames(root, base, { ref: head }, renames, await hunksOf({ ref: head })))], [...found]);
    // A second declaration of the new name, added beside the renamed one, binds it too
    write('b.ts', 'export function cents() {}\nexport function formatMoney() { return 2; }\n');
    assert.deepStrictEqual([...(await checkableRenames(root, base, { dir: root }, renames, await hunksOf({ dir: root })))], [renameKey('sum', 'add')]);
  } finally {
    removeDir(root);
  }
});

test('whitespace within lines looks mechanical only outside literals and only where the file type never depends on it', () => {
  const indent = diff(3, ['  a = formatPrice(1);', 'if (x)  y();'], ['    a = formatMoney(1);', 'if (x) y();']);
  assert.strictEqual(check('a.ts', indent, RENAME), 'Looks like only the declared renames and whitespace');
  assert.strictEqual(check('a.go', diff(3, ['\tx := 1'], ['    x := 1'])), 'Looks like only whitespace');
  for (const file of ['a.tsx', 'a.py', 'a.yaml', 'Makefile', 'a.md']) {
    assert.strictEqual(check(file, diff(3, ['  x = 1 '], ['  x = 1'])), "Can't tell: whitespace, which this type of file can depend on", file);
  }
  assert.strictEqual(check('a.ts', diff(3, ['a = "x  y";'], ['a = "x y";'])), "Can't tell: whitespace inside a string");
  assert.strictEqual(check('a.ts', diff(3, ['a = `x  ${y}`;'], ['a = `x ${y}`;'])), "Can't tell: whitespace inside a string");
  assert.strictEqual(check('a.ts', diff(3, ['re = /a  b/;'], ['re = /a b/;'])), "Can't tell: whitespace inside a string");
  // After an operator a / starts a regular expression, after a postfix ++ a division
  assert.strictEqual(check('a.ts', diff(3, ['s = x + /a  b/.source;'], ['s = x + /a b/.source;'])), "Can't tell: whitespace inside a string");
  assert.strictEqual(check('a.ts', diff(3, ['y = i++ /  2;'], ['y = i++ / 2;'])), 'Looks like only whitespace');
  assert.strictEqual(check('a.ts', diff(3, ['return /^a b$/.test(s);'], ['return /^a  b$/.test(s);'])), "Can't tell: whitespace inside a string");
  assert.strictEqual(check('a.ts', diff(3, ['const f = () => /^a b$/;'], ['const f = () => /^a  b$/;'])), "Can't tell: whitespace inside a string");
  // A line that ends inside a literal may have lost track of a string
  for (const [file, removed, added] of [
    ['a.ts', ['const  s = `a', 'x  y`;'], ['const s = `a', 'x y`;']],
    ['a.go', ['s  := `a', 'x  y`'], ['s := `a', 'x y`']],
    ['a.rs', ['let s = r#"a "  b"#;'], ['let s = r#"a " b"#;']],
    ['a.rs', [`let s: &'static str = "it's  fine";`], [`let s: &'static str = "it's fine";`]],
  ] as const) {
    assert.strictEqual(check(file, diff(3, [...removed], [...added])), "Can't tell: whitespace inside a string", removed[0]);
  }
  // Outside markup a quote after a letter is a quote, not an apostrophe
  assert.strictEqual(check('a.ts', diff(3, ["return'a  b';"], ["return'a b';"])), "Can't tell: whitespace inside a string");
  // Only ASCII whitespace separates tokens: JavaScript ends a line at U+2028, and CSS keeps a non-breaking space in a name
  assert.strictEqual(check('a.ts', diff(3, ['  return x + 1;'], ['  return x + 1;'])), "Can't tell: different code");
  assert.strictEqual(check('a.css', diff(3, ['.a .b {}'], ['.a .b {}'])), "Can't tell: different code");
  // Whitespace around a division is outside literals; in a comment, which tools read, only the indentation of a line
  // inside it and whitespace at the end of a line can change
  assert.strictEqual(check('a.ts', diff(3, ['x = a  / b;   // it is '], ['x = a / b; // it is'])), 'Looks like only whitespace');
  assert.strictEqual(edit('a.ts', ['  /**', '   * It is.', '   */'], 2, '     * It is.'), 'Looks like only whitespace');
  assert.strictEqual(check('a.ts', diff(3, ['x = a / b; // it  is'], ['x = a / b; // it is'])), "Can't tell: whitespace inside a comment, which tools can read");
  // Splitting or joining tokens is more than whitespace
  assert.strictEqual(check('a.ts', diff(3, ['f(a,b)'], ['f(a, b)'])), "Can't tell: different code");
});

test("Prereview can't tell about whitespace that a compiler or tool can read", () => {
  const DEPENDS = "Can't tell: whitespace, which this type of file can depend on";
  const COMMENT = "Can't tell: whitespace inside a comment, which tools can read";
  // A carriage return ends a line in JavaScript, C, Java and C#, but not for git, also elsewhere in the file
  const CR = "Can't tell: a carriage return inside a line, which can end it";
  assert.strictEqual(check('a.js', diff(2, ['// note x = 2;'], ['// note\rx = 2;'])), CR);
  assert.strictEqual(check('a.ts', diff(2, ['  return\r1;'], ['  return 1;'])), CR);
  assert.strictEqual(check('a.ts', diff(2, ['  x = 1;\r'], ['    x = 1;\r'])), 'Looks like only whitespace');
  const lone = fileText('a.js', '// x\r`\na  b\n`;\n', '// x\r`\na b\n`;\n');
  assert.strictEqual(check('a.js', diff(2, ['a  b'], ['a b']), {}, [], lone), "Can't tell: the whitespace may be inside a string");
  const separator = fileText('a.js', '// x\u2028`\na  b\n`;\n', '// x\u2028`\na b\n`;\n');
  assert.strictEqual(check('a.js', diff(2, ['a  b'], ['a b']), {}, [], separator), "Can't tell: the whitespace may be inside a string");
  // Only spaces and tabs: JSON doesn't take a vertical tab or form feed as whitespace
  assert.strictEqual(check('a.json', diff(2, ['  "a": 1'], ['\v"a": 1'])), "Can't tell: different code");
  // After a spread or a division a slash starts a regular expression, and after one that may be a division, either
  assert.strictEqual(check('a.js', diff(3, ['console.log([.../a b/.source]);'], ['console.log([.../a  b/.source]);'])), "Can't tell: whitespace inside a string");
  const EITHER = "Can't tell: the whitespace may be inside a string";
  assert.strictEqual(check('a.js', diff(3, ['console.log(4 / /a b/.source.length);'], ['console.log(4 / /a  b/.source.length);'])), EITHER);
  // After TypeScript's postfix !, a slash can be a division
  assert.strictEqual(check('a.ts', diff(3, ['y = x! / 2 / "a  b" + "c";'], ['y = x! / 2 / "a b" + "c";'])), EITHER);
  // In CSS whitespace after a backslash is part of a name, and .m can be MATLAB
  assert.strictEqual(check('a.css', diff(3, ['.foo\\ bar { color: red; }'], ['.foo\\  bar { color: red; }'])), DEPENDS);
  assert.strictEqual(check('report.m', diff(2, ["A = B'; label = 'max  value'; C = D';"], ["A = B'; label = 'max value'; C = D';"])), DEPENDS);
  // Comments tools and compilers read: a webpack magic comment, a TypeScript reference, a cgo preamble, a //line directive
  assert.strictEqual(check('a.ts', diff(3, ['import(/* webpackChunkName: "my chunk" */ "./b");'], ['import(/* webpackChunkName: "my  chunk" */ "./b");'])), COMMENT);
  assert.strictEqual(check('a.ts', diff(1, ['/// <reference path="my types.d.ts" />'], ['/// <reference path="my  types.d.ts" />'])), COMMENT);
  const preamble = ['package main', '', '/*', '#include <stdio.h>', 'static void hi() { printf("hello world\\n"); }', '*/', 'import "C"', '', 'func main() {', '\tC.hi()', '}'];
  assert.strictEqual(edit('main.go', preamble, 5, 'static void hi() { printf("hello  world\\n"); }'), COMMENT);
  assert.strictEqual(edit('main.go', preamble, 10, '    C.hi()'), "Can't tell: whitespace in a file that uses cgo, whose comments hold C code");
  assert.strictEqual(edit('a.go', ['package a', '//line other.go:100', 'func f() {}'], 2, '\t//line other.go:100'), "Can't tell: whitespace on a //line directive");
  // A preprocessor line can hold a file name, and a backslash at the end of a line joins the next to it
  assert.strictEqual(check('a.c', diff(1, ['#include <my file.h>'], ['#include <my  file.h>'])), "Can't tell: whitespace on a preprocessor line, which can be part of a file name");
  assert.strictEqual(edit('a.c', ['int f(int b) {', '  int a = -\\', '-b;', '  return a;', '}'], 3, ' -b;'), "Can't tell: whitespace next to a line a backslash continues");
  // Java reads \u escapes first, and a .ts file starting with < is a Qt translation file
  assert.strictEqual(edit('A.java', ['class A {', '  String s = \\u0022a  b\\u0022;', '}'], 2, '  String s = \\u0022a b\\u0022;'), EITHER);
  assert.strictEqual(edit('app_de.ts', ['<TS>', '<message><source>a</source><translation>Hallo  Welt</translation></message>', '</TS>'], 2, '<message><source>a</source><translation>Hallo Welt</translation></message>'), EITHER);
});

test("Prereview can't tell about a changed line break or a hunk with only added or removed lines", () => {
  assert.strictEqual(check('a.ts', diff(3, ['return x + 1;'], ['return', 'x + 1;'])), "Can't tell: a changed line break");
  // Only the line break at the end of the file differs
  assert.strictEqual(check('a.ts', diff(3, ['x'], ['x'])), "Can't tell: a changed line break");
  assert.strictEqual(check('a.ts', diff(3, [], ['a();', 'b();'])), "Can't tell: only added lines, possibly moved code");
  assert.strictEqual(check('a.ts', diff(3, ['a();'], [])), "Can't tell: only removed lines, possibly moved code");
});

test('no hunk without lines and no hunk of a moved file looks mechanical', () => {
  const none: Hunk = { start: 0, added: 0, deleted: 0 };
  const file = (f: Partial<ChangedFile>): ChangedFile => ({ path: 'src/b/a.ts', oldPath: 'src/a.ts', status: 'R', added: 0, deleted: 0, mode: '100644', ...f });
  const reason = (f: ChangedFile, h: Hunk) => checkHunk(f, h, new Map(), []);
  const MOVED = { result: "can't tell", reason: 'a moved file, whose name or place can change what runs' };
  // Where a file is can decide what runs, and other files can name it by its path, as CI runs ./scripts/deploy.sh
  for (const [from, to] of [
    ['src/money.ts', 'src/utils/money.ts'],
    ['scripts/deploy.sh', 'tools/deploy.sh'],
    ['shop/management/commands/send_reminders.py', 'shop/legacy/send_reminders.py'],
    ['pkg/register.go', 'pkg/testdata/register.go'],
  ]) {
    assert.deepStrictEqual(reason(file({ oldPath: from, path: to }), none), MOVED, `${from} -> ${to}`);
  }
  // Also with lines that only differ in whitespace, as the test it moves out of discovery
  const moved = file({ oldPath: 'src/add.test.ts', path: 'src/add.ts.old/add.ts', added: 1, deleted: 1 });
  const respaced = diff(1, ['export const  x = 1;'], ['export const x = 1;']);
  assert.deepStrictEqual(checkHunk(moved, respaced, new Map(), [], textOf('src/add.ts.old/add.ts', [respaced])), MOVED);
  assert.strictEqual(checkHunk({ ...moved, oldPath: moved.path }, respaced, new Map(), [], textOf(moved.path, [respaced])).result, 'looks mechanical');
  // A rename that changes the mode, a binary file and a mode change
  assert.strictEqual(reason(file({}), { ...none, mode: true }).result, "can't tell");
  assert.strictEqual(reason(file({ status: 'M', oldPath: 'src/b/a.ts', added: undefined, deleted: undefined }), none).reason, 'no lines to compare');
  assert.strictEqual(reason(file({ status: 'M', oldPath: 'src/b/a.ts' }), { ...none, mode: true }).result, "can't tell");
});

test('in the example, receipt.ts:18 has more than the declared renames, the other changes of the rename look mechanical, and all count under Read', () => {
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
  const result = coverage(list, files, hunks, checking(hunks, RENAME));
  assert.deepStrictEqual(
    result.steps[1].checks.map((c) => [c.file, c.check.result, c.check.reason]),
    [
      ['src/utils/money.ts', 'looks mechanical', 'only the declared renames'],
      ['src/ui/CartView.tsx', 'looks mechanical', 'only the declared renames'],
      ['src/ui/OrderSummary.tsx', 'looks mechanical', 'only the declared renames'],
      ['src/emails/receipt.ts', "can't tell", 'more than the declared renames'],
      ['src/cart.ts', 'looks mechanical', 'only the declared renames'],
    ],
  );
  // Changes only a mechanical step claims are read like any other, also those that look mechanical
  assert.deepStrictEqual([result.read, coverage(list, files, hunks).read], [58 + 2 + 8, 58 + 2 + 8]);
  const found = filesInSteps(list, files, result);
  assert.deepStrictEqual(files.map((f) => found.get(f.path)?.label), [
    'mechanical, looks like it',
    'mechanical, looks like it',
    'mechanical, looks like it',
    'mechanical',
    undefined,
  ]);
});

test('a mechanical step stops at each of its entries, as other steps do, with the labels of their changes', () => {
  const files = [changed('a.ts'), changed('b.ts'), changed('c.ts')];
  const bad = diff(9, ["t('formatPrice')"], ["t('formatMoney')"]);
  const hunks = new Map([
    ['a.ts', [diff(1, ['function formatPrice() {}'], ['function formatMoney() {}']), bad]],
    ['b.ts', [diff(5, ['x = formatPrice'], ['x = formatMoney + 1'])]],
    ['c.ts', [diff(2, ['old()'], ['formatMoney()'])]],
  ]);
  const rename = { ...entries('rename', [{ file: 'a.ts' }, { file: 'b.ts' }, { file: 'c.ts' }], true), renames: RENAME };
  const list = [rename, entries('c', [{ file: 'c.ts' }])];
  const covered = coverage(list, files, hunks, checking(hunks, RENAME));
  // A change another step also claims is read there and not checked
  assert.strictEqual(covered.checks.has(hunks.get('c.ts')![0]), false);
  assert.deepStrictEqual(covered.uncovered, []);
  const stops = (hunks: Map<string, Hunk[]>, covered: Coverage) => tourSteps(list, files, hunks, tour({ covered })).find((t) => t.step?.id === 'rename')!.stops;
  const plan = stops(hunks, covered);
  assert.deepStrictEqual(
    plan.map((s) => [s.file, s.line, s.entry, s.hints]),
    [
      ['a.ts', 1, 0, ['Looks like only the declared renames', 'Disproved (line 9): renamed inside a string: read it']],
      ['b.ts', 5, 1, ["Can't tell (line 5): more than the declared renames"]],
      ['c.ts', 2, 2, undefined],
    ],
  );
  assert.deepStrictEqual(plan.map((s) => s.key), stopKeys(rename));
  // Also once every change looks mechanical
  const fine = new Map([...hunks, ['a.ts', [hunks.get('a.ts')![0]]], ['b.ts', [diff(5, ['x = formatPrice'], ['x = formatMoney'])]]]);
  assert.deepStrictEqual(
    stops(fine, coverage(list, files, fine, checking(fine, RENAME))).map((s) => [s.file, s.hints]),
    [
      ['a.ts', ['Looks like only the declared renames']],
      ['b.ts', ['Looks like only the declared renames']],
      ['c.ts', undefined],
    ],
  );
});

test('a step whose changes mostly make the same edit, apart from indentation, says so, and each change stays a stop counted under Read', () => {
  const files = [changed('a.ts'), changed('b.ts')];
  const call = (start: number, indent = '') => diff(start, [`${indent}log(x);`], [`${indent}logger.info(x);`]);
  const odd = diff(30, ['log(y);'], ['logger.warn(y);']);
  const hunks = new Map([
    ['a.ts', [call(3), call(10, '  '), odd]],
    ['b.ts', [call(5, '    '), call(8, '\t')]],
  ]);
  const list = [entries('log', [{ file: 'a.ts' }, { file: 'b.ts' }])];
  const covered = coverage(list, files, hunks);
  const { edit, differ } = covered.steps[0].same!;
  const where = (claims: { file: string; hunk: Hunk }[]) => claims.map((c) => `${c.file}:${c.hunk.start}`);
  assert.deepStrictEqual([where(edit), where(differ), covered.read], [['a.ts:3', 'a.ts:10', 'b.ts:5', 'b.ts:8'], ['a.ts:30'], 10]);
  const [step] = tourSteps(list, files, hunks, tour({ covered }));
  assert.deepStrictEqual(
    step.stops.map((s) => [s.file, s.hints]),
    [
      ['a.ts', ['The same edit as 3 other changes in this step', 'Not the same edit as 4 other changes in this step (line 30)']],
      ['b.ts', ['The same edit as 3 other changes in this step']],
    ],
  );
  // Not for fewer than three alike, as many alike as not, or blank lines alone
  const blank = (start: number) => diff(start, [], ['', '  ']);
  for (const few of [[call(3), call(10), odd], [call(3), call(10), call(20), odd, diff(40, ['a'], ['b']), diff(50, ['c'], ['d'])], [blank(3), blank(10), blank(20)]]) {
    assert.strictEqual(coverage(list, files, new Map([['a.ts', few]])).steps[0].same, undefined);
  }
});

test('code one change removes and another adds, apart from indentation, looks moved, and the rest of a change is not only moved', () => {
  const files = [changed('a.ts'), changed('b.ts'), changed('c.ts'), changed('yarn.lock', true)];
  const wrap = (start: number) => diff(start, ['a();', 'b();', 'c();'], ['if (x) {', '  a();', '  b();', '  c();', '}']);
  const fn = ['function total(cart) {', '  let sum = 0;', '  for (const line of cart) sum += line.price;', '  return sum;', '}'];
  const hunks = new Map([
    ['a.ts', [diff(10, fn, [])]],
    // Into a class, with a line of its own after it
    ['b.ts', [diff(3, [], [...fn.map((line) => `  ${line}`), '  audit();'])]],
    // Indented into a block within one change, also when other changes do the same, or only braces alike, isn't a move
    ['c.ts', [wrap(5), diff(20, ['}', '}', '}'], []), diff(40, [], ['  }', '  }', '  }']), wrap(60)]],
    // Nor lines of generated files
    ['yarn.lock', [diff(1, [], fn)]],
  ]);
  const list = [entries('total', [{ file: 'a.ts' }])];
  const covered = coverage(list, files, hunks);
  const labels = (found: Map<Hunk, MoveCheck>) => [...found].map(([h, move]) => moveLabel(move, hunkSpan(h)?.start));
  assert.deepStrictEqual(labels(covered.moves), ['Looks moved to `b.ts:3`', 'Not only moved (line 3): some of it looks moved from `a.ts`']);
  // Up to the closing braces of a nested block
  const nested = ['function f(x) {', '  if (x) {', '    a(x);', '  }', '}'];
  const pair = [changed('a.ts'), changed('b.ts')];
  assert.deepStrictEqual(labels(moves(pair, new Map([['a.ts', [diff(10, nested, [])]], ['b.ts', [diff(40, [], nested)]]]))), [
    'Looks moved to `b.ts:40`',
    'Looks moved from `a.ts`',
  ]);
  // Lines a change indents into a block are still in place, so another change adding them copies them
  const copy = diff(20, [], ['a();', 'b();', 'c();']);
  assert.strictEqual(moves(pair, new Map([['a.ts', [wrap(5)]], ['b.ts', [copy]]])).size, 0);
  assert.deepStrictEqual(covered.steps[0].moved.map((c) => c.file), ['a.ts']);
  // Every change is still read
  assert.strictEqual(covered.read, 5 + 6 + 8 + 3 + 3 + 8);
  // In the tour's notes, also of the changes no step claims, and in Changed Files
  const plan = tourSteps(list, files, hunks, tour({ covered }));
  assert.deepStrictEqual(
    plan.map((t) => t.stops.map((s) => [s.file, s.hints])),
    [
      [['a.ts', ['Looks moved to `b.ts:3`']]],
      [
        ['b.ts', ['Not only moved (line 3): some of it looks moved from `a.ts`']],
        ['c.ts', undefined],
        ['c.ts', undefined],
        ['c.ts', undefined],
        ['c.ts', undefined],
      ],
    ],
  );
  const found = filesInSteps(list, files, covered);
  assert.deepStrictEqual(files.map((f) => found.get(f.path)?.moved), ['looks moved', 'not only moved', undefined, undefined]);
});

test("a rename where Prereview can't tell strings from code is never disproved", () => {
  const rename = (file: string, line: string) => check(file, diff(3, [line], [line.replace('formatPrice', 'formatMoney')]), RENAME);
  // Other languages' strings, with interpolation or // as floor division, and a file type Prereview doesn't read
  assert.strictEqual(rename('a.py', 'x = cents // 100; key = "formatPrice"'), UNSURE);
  assert.strictEqual(rename('a.py', 'print(f"{formatPrice(x)}")'), UNSURE);
  assert.strictEqual(rename('a.cs', 'var s = $"{formatPrice(x)}";'), UNSURE);
  assert.strictEqual(rename('a.kt', 'val s = "${formatPrice(x)}"'), UNSURE);
  // A template literal that goes on to the end of the file; a Rust lifetime is no quote
  assert.strictEqual(rename('a.ts', 'const s = `total: ${x} formatPrice'), UNSURE);
  assert.strictEqual(rename('a.rs', 'fn show(s: &\'static str) -> String { formatPrice(s) }'), 'Looks like only the declared renames');
  // In markup an apostrophe isn't a quote
  assert.strictEqual(rename('a.tsx', "<p>Don't pay {formatPrice(x)}</p>"), 'Looks like only the declared renames');
  assert.strictEqual(rename('a.tsx', "<p>Don't</p> {t('formatPrice')}"), 'Disproved: renamed inside a string: read it');
  // A file whose mode changed
  assert.strictEqual(check('a.ts', { ...diff(3, ['formatPrice()'], ['formatMoney()']), mode: true }, RENAME), "Can't tell: a changed mode");
});

test('a file a mechanical step shares waits for that step, also where its changes look mechanical', () => {
  const files = [changed('money.ts'), changed('cart.ts')];
  const renamed = (start: number, line: string) => diff(start, [line], [line.replace('formatPrice', 'formatMoney')]);
  const hunks = new Map([
    ['money.ts', [renamed(4, 'export function formatPrice() {')]],
    ['cart.ts', [renamed(3, "import { formatPrice } from './money';"), lines(40, 8)]],
  ]);
  const rename = { ...entries('rename', [{ file: 'money.ts' }, { file: 'cart.ts', startLine: 3, endLine: 3 }], true), renames: RENAME };
  const list = [entries('cart', [{ file: 'cart.ts', startLine: 40, endLine: 47 }]), rename];
  const { checks } = coverage(list, files, hunks, checking(hunks, RENAME));
  assert.deepStrictEqual([...checks.values()].map((c) => c.result), ['looks mechanical', 'looks mechanical']);
  const done = (reviewed: string[]) => completedFiles(list, (s) => reviewed.includes(s.id), files, hunks, () => false).map((f) => f.path);
  assert.deepStrictEqual(done([]), []);
  assert.deepStrictEqual(done(['cart']), []);
  assert.deepStrictEqual(done(['cart', 'rename']), ['money.ts', 'cart.ts']);
});

test("a line inside a multi-line string is a string, as the whole file shows, and Prereview can't tell about strings it does not read", () => {
  // The middle line of a literal, on line 2 of a file that opens it on line 1 and closes it on line 3
  const middle = (file: string, [open, close]: [string, string], removed: string, added: string, renames: Record<string, string> = {}) =>
    check(file, diff(2, [removed], [added]), renames, [], fileText(file, [open, removed, close].join('\n'), [open, added, close].join('\n')));
  const ACCOUNT = { user_id: 'account_id' };
  assert.strictEqual(middle('a.ts', ['const s = `', '`;'], '    Hello   world', '    Hello world'), "Can't tell: whitespace inside a string");
  assert.strictEqual(middle('a.ts', ['const q = sql`', '`;'], 'SELECT user_id FROM t', 'SELECT account_id FROM t', ACCOUNT), 'Disproved: renamed inside a string: read it');
  assert.strictEqual(middle('a.go', ['q := `', '`'], '  a   b', '  a b'), "Can't tell: whitespace inside a string");
  assert.strictEqual(middle('a.rs', ['let q = "', '";'], '  a   b', '  a b'), "Can't tell: whitespace inside a string");
  assert.strictEqual(middle('a.py', ['q = """', '"""'], 'SELECT user_id FROM t', 'SELECT account_id FROM t', ACCOUNT), UNSURE);
  // Strings Prereview doesn't read: C++'s raw strings, Java's text blocks, C#'s verbatim strings
  assert.strictEqual(middle('a.cpp', ['auto q = R"(', ')";'], 'SELECT user_id', 'SELECT account_id', ACCOUNT), UNSURE);
  assert.strictEqual(middle('a.java', ['String q = """', '""";'], 'SELECT user_id', 'SELECT account_id', ACCOUNT), UNSURE);
  assert.strictEqual(middle('a.cs', ['var q = @"', '";'], '  a   b', '  a b'), "Can't tell: the whitespace may be inside a string");
  // On one line too
  assert.strictEqual(check('a.rs', diff(3, ['let s = r#"say "foo  bar" now"#;'], ['let s = r#"say "foo bar" now"#;'])), "Can't tell: whitespace inside a string");
  assert.strictEqual(check('a.cpp', diff(3, ['auto s = R"(say "foo" now)";'], ['auto s = R"(say "bar" now)";']), { foo: 'bar' }), UNSURE);
  assert.strictEqual(check('a.py', diff(3, ['s = """use "foo" here"""'], ['s = """use "bar" here"""']), { foo: 'bar' }), UNSURE);
  // A slash after a closing bracket can start a regular expression, unless that can't end on its line
  assert.strictEqual(check('a.ts', diff(3, ['if (ok) /a  b/.test(s)'], ['if (ok) /a b/.test(s)'])), "Can't tell: the whitespace may be inside a string");
  assert.strictEqual(check('a.ts', diff(3, ['x = (a + b)  / 2;'], ['x = (a + b) / 2;'])), 'Looks like only whitespace');
  // A hunk whose lines the file doesn't have there, as after the file changed again, isn't read from it
  const elsewhere = fileText('a.ts', 'x;\nconst s = `\n  a  b\n`;', 'x;\nconst s = `\n  a b\n`;');
  assert.strictEqual(check('a.ts', diff(1, ['  a  b'], ['  a b']), {}, [], elsewhere), "Can't tell: the whitespace may be inside a string");
});

test("in a JavaScript file with JSX, and on lines of markup outside {…}, Prereview can't tell about renames and whitespace", () => {
  const PAYMENT = { Checkout: 'Payment' };
  assert.strictEqual(check('a.js', diff(3, ['return <h1>Checkout</h1>;'], ['return <h1>Payment</h1>;']), PAYMENT), ELEMENT_TEXT);
  assert.strictEqual(check('a.js', diff(3, ['<pre>a   b</pre>'], ['<pre>a b</pre>'])), "Can't tell: whitespace, which this type of file can depend on");
  // Element text on its own line, as Prettier lays it out
  assert.strictEqual(check('a.tsx', diff(3, ['      Welcome to Checkout'], ['      Welcome to Payment']), PAYMENT), ELEMENT_TEXT);
  assert.strictEqual(check('a.tsx', diff(3, ['      {count} items in Checkout'], ['      {count} items in Payment']), PAYMENT), ELEMENT_TEXT);
  assert.strictEqual(check('a.html', diff(3, ['      Welcome to Checkout'], ['      Welcome to Payment']), PAYMENT), UNSURE);
  // Code in {…} is code
  assert.strictEqual(check('a.js', diff(3, ['  <p>{formatPrice(x)}</p>'], ['  <p>{formatMoney(x)}</p>']), RENAME), 'Looks like only the declared renames');
});

// What Prereview makes of each hunk of these steps, with git finding their renames' names as needed
const checkSteps = (list: Step[], changes: Record<string, [string[], string[]][]>) => {
  const files = Object.keys(changes).map((p) => changed(p));
  const hunks = new Map(Object.entries(changes).map(([p, list]) => [p, list.map(([removed, added], i) => diff(10 * i + 1, removed, added))]));
  const renamable = new Set(list.flatMap((s) => Object.entries(s.renames ?? {}).map(([from, to]) => renameKey(from, to))));
  const covered = coverage(list, files, hunks, { ...checking(hunks, {}), renamable });
  return files.flatMap((f) => hunks.get(f.path)!.map((h) => checkLabel(covered.checks.get(h)!)));
};
const mechanicalStep = (id: string, files: string[], renames: Record<string, string>): Step => ({ ...entries(id, files.map((file) => ({ file })), true), renames });

test('a rename is checked only when the step renames a declaration of it, and never as a property, key or imported name', () => {
  const step = (renames: Record<string, string>, changes: Record<string, [string[], string[]][]>) => checkSteps([mechanicalStep('m', Object.keys(changes), renames)], changes);
  const looks = 'Looks like only the declared renames';
  const cant = "Can't tell: a rename Prereview can't check";
  // Without a declaration in the step, a rename can be of what the repository doesn't declare
  assert.deepStrictEqual(step({ clamp: 'limit' }, { 'a.ts': [[['y = Math.clamp(x);'], ['y = Math.limit(x);']]] }), [cant]);
  assert.deepStrictEqual(step({ clamp: 'limit' }, { 'a.ts': [[['y = clamp(x);'], ['y = limit(x);']]] }), [cant]);
  // A declaration only in a comment doesn't count
  assert.deepStrictEqual(step({ clamp: 'limit' }, { 'a.ts': [[['// function clamp(x)'], ['// function limit(x)']], [['y = clamp(x);'], ['y = limit(x);']]] }), [cant, cant]);
  // With one, its uses are checked, but not as a property, key, keyword argument or name imported from a package
  const declared = (line: string, renamed: string, renames: Record<string, string>) => {
    const [from, to] = Object.entries(renames)[0];
    return step(renames, { 'a.ts': [[[`function ${from}() {}`], [`function ${to}() {}`]]], 'b.ts': [[[line], [renamed]]] })[1];
  };
  assert.strictEqual(declared('y = clamp(x);', 'y = limit(x);', { clamp: 'limit' }), looks);
  assert.strictEqual(declared("import { clamp } from './a';", "import { limit } from './a';", { clamp: 'limit' }), looks);
  assert.strictEqual(declared('y = Math.clamp(x);', 'y = Math.limit(x);', { clamp: 'limit' }), PROPERTY);
  assert.strictEqual(declared('const k = process.env.API_KEY;', 'const k = process.env.SERVICE_KEY;', { API_KEY: 'SERVICE_KEY' }), PROPERTY);
  assert.strictEqual(declared('res.json({ userId });', 'res.json({ accountId });', { userId: 'accountId' }), PROPERTY);
  assert.strictEqual(declared('res.json({ userId: id });', 'res.json({ accountId: id });', { userId: 'accountId' }), PROPERTY);
  assert.strictEqual(declared("import { clamp as f } from 'lodash';", "import { limit as f } from 'lodash';", { clamp: 'limit' }), PROPERTY);
  assert.strictEqual(step({ timeout: 'limit' }, { 'a.py': [[['def timeout():'], ['def limit():']], [['get(url, timeout=5)'], ['get(url, limit=5)']]] })[1], PROPERTY);
  // Also across lines, as in an object or an import over several lines
  const object = fileText('b.ts', 'res.json({\n  userId,\n});', 'res.json({\n  accountId,\n});');
  assert.strictEqual(check('b.ts', diff(2, ['  userId,'], ['  accountId,']), { userId: 'accountId' }, [], object), PROPERTY);
  const imported = fileText('b.py', 'from math import (\n    floor,\n)', 'from math import (\n    ceil,\n)');
  assert.strictEqual(check('b.py', diff(2, ['    floor,'], ['    ceil,']), { floor: 'ceil' }, [], imported), PROPERTY);
  // Names code finds by their spelling, and names told apart by case alone or by the case of their first letter
  assert.deepStrictEqual(
    [['serialize', 'toJSON'], ['resolve', 'then'], ['equals', '__eq__'], ['Name', 'String'], ['DisplayName', 'displayName'], ['DisplayName', 'displayname'], ['DisplayName', 'FullName']].map(([from, to]) =>
      renameable(from, to),
    ),
    [false, false, false, false, false, false, true],
  );
  assert.deepStrictEqual(step({ serialize: 'toJSON' }, { 'a.ts': [[['  serialize() {'], ['  toJSON() {']]] }), [cant]);
  // A Go struct field is no declaration, as encoding/json takes its name, nor is a Go method, which an interface can name
  assert.deepStrictEqual(step({ DisplayName: 'FullName' }, { 'a.go': [[['\tDisplayName string'], ['\tFullName string']]] }), [cant]);
  assert.deepStrictEqual(step({ Display: 'Show' }, { 'a.go': [[['func (u User) Display() string {'], ['func (u User) Show() string {']]] }), [cant]);
});

test('renames that steps declare differently are not checked', () => {
  const changes: Record<string, [string[], string[]][]> = {
    'a.ts': [[['export function compute() {}'], ['export function computeTotal() {}']]],
    'b.ts': [[['compute(x);'], ['computeSum(x);']]],
  };
  const cant = "Can't tell: a rename Prereview can't check";
  assert.deepStrictEqual(checkSteps([mechanicalStep('one', ['a.ts'], { compute: 'computeTotal' }), mechanicalStep('two', ['b.ts'], { compute: 'computeSum' })], changes), [cant, cant]);
  // Two old names onto one new name
  const onto: Record<string, [string[], string[]][]> = {
    'a.ts': [[['export function sum() {}'], ['export function total() {}']]],
    'b.ts': [[['export function add() {}'], ['export function total() {}']]],
  };
  assert.deepStrictEqual(checkSteps([mechanicalStep('one', ['a.ts'], { sum: 'total' }), mechanicalStep('two', ['b.ts'], { add: 'total' })], onto), [cant, cant]);
  // Declared alike, they are checked
  assert.deepStrictEqual(
    checkSteps([mechanicalStep('one', ['a.ts'], { compute: 'computeTotal' }), mechanicalStep('two', ['a.ts', 'b.ts'], { compute: 'computeTotal' })], {
      ...changes,
      'b.ts': [[['compute(x);'], ['computeTotal(x);']]],
    }),
    ['Looks like only the declared renames', 'Looks like only the declared renames'],
  );
});

// What Prereview makes of each changed line of these files, each line a hunk, in a mechanical step naming them all,
// read with the whole files and with git finding the renames' names as needed; and the files whose every change looks
// mechanical
const renamedIn = (renames: Record<string, string>, versions: Record<string, [string[], string[]]>, extra: Partial<Checking> = {}) => {
  const files = Object.keys(versions).map((p) => changed(p));
  const hunks = new Map(
    Object.entries(versions).map(([p, [old, now]]) => [p, old.flatMap((line, i) => (line === now[i] ? [] : [diff(i + 1, [line], [now[i]])]))]),
  );
  const texts = new Map(Object.entries(versions).map(([p, [old, now]]) => [p, fileText(p, old.join('\n'), now.join('\n'))]));
  const renamable = new Set(Object.entries(renames).map(([from, to]) => renameKey(from, to)));
  const covered = coverage([mechanicalStep('m', Object.keys(versions), renames)], files, hunks, { renamable, texts, ...extra });
  const checks = files.flatMap((f) => hunks.get(f.path)!.map((h) => `${f.path}:${h.start} ${checkLabel(covered.checks.get(h)!)}`));
  return { checks, looks: [...covered.checked].filter(([, r]) => r === 'looks mechanical').map(([f]) => f) };
};
// What Prereview makes of changing line `n` of a file, read with the whole file
const edit = (file: string, text: string[], n: number, line: string, renames: Record<string, string> = {}) =>
  check(file, diff(n, [text[n - 1]], [line]), renames, [], fileText(file, text.join('\n'), text.map((l, i) => (i === n - 1 ? line : l)).join('\n')));
const TOTAL = { total: 'amount' };

test('in markup, a {…} holding an element is markup again, and an element is named by its tag', () => {
  const rename = (line: string, renames: Record<string, string> = TOTAL) => check('A.tsx', diff(3, [line], [line.replace(/\btotal\b|\bhidden\b/g, (w) => renames[w])]), renames);
  assert.strictEqual(rename('    {show && <span>total: {total()}</span>}'), ELEMENT_TEXT);
  assert.strictEqual(rename('<Tip content={<span>total</span>} />'), ELEMENT_TEXT);
  assert.strictEqual(rename('const A = () => { return <p>total</p>; };'), ELEMENT_TEXT);
  assert.strictEqual(rename('{x && <p hidden>secret</p>}', { hidden: 'concealed' }), ELEMENT_TEXT);
  assert.strictEqual(rename('{x && <total />}'), ELEMENT_TEXT);
  // Code in the innermost {…}, and a component, which is a name in code
  assert.strictEqual(rename('{show && <span>{total()}</span>}'), 'Looks like only the declared renames');
  assert.strictEqual(check('A.tsx', diff(3, ['{show && <Total />}'], ['{show && <Amount />}']), { Total: 'Amount' }), 'Looks like only the declared renames');
});

test('a slash after comments, default or < starts a regular expression, and outside markup a quote is a quote', () => {
  const WHITESPACE = "Can't tell: whitespace inside a string";
  assert.strictEqual(check('re.js', diff(3, ['export default /a  b/;'], ['export default /a b/;'])), WHITESPACE);
  assert.strictEqual(check('re.ts', diff(3, ['export const re = /* x */ /a  b/;'], ['export const re = /* x */ /a b/;'])), WHITESPACE);
  assert.strictEqual(check('re.ts', diff(3, ['ok = a < /a  b/.test(s);'], ['ok = a < /a b/.test(s);'])), WHITESPACE);
  assert.strictEqual(check('re.ts', diff(3, ['export const re = /* totals */ /total/i;'], ['export const re = /* totals */ /amount/i;']), TOTAL), 'Disproved: renamed inside a string: read it');
  // After only a comment it can be either
  assert.strictEqual(check('re.ts', diff(3, ['/* x */ /a  b/.test(s)'], ['/* x */ /a b/.test(s)'])), "Can't tell: the whitespace may be inside a string");
  assert.strictEqual(check('a.ts', diff(6, ["return'formatPrice'in o;"], ["return'formatMoney'in o;"]), RENAME), 'Disproved: renamed inside a string: read it');
});

test("Prereview can't tell about a rename in a comment, prose, CSS, a preprocessor line or an attribute", () => {
  const COMMENT = "Can't tell: a rename in a comment, which tools can read as a directive";
  const DIRECTIVE = "Can't tell: a rename on a preprocessor line or in an attribute, which can name a file or a build setting";
  assert.strictEqual(check('pkg/b.go', diff(1, ['//go:build debug'], ['//go:build trace']), { debug: 'trace' }), COMMENT);
  assert.strictEqual(check('a.ts', diff(3, [`import(/* webpackChunkName: "total" */ './money')`], [`import(/* webpackChunkName: "amount" */ './money')`]), TOTAL), COMMENT);
  assert.strictEqual(edit('a.ts', ['/**', " * Formats the order's total with formatPrice.", ' */'], 2, " * Formats the order's total with formatMoney.", RENAME), COMMENT);
  assert.strictEqual(check('a.py', diff(3, ["# Don't call formatPrice here"], ["# Don't call formatMoney here"]), RENAME), COMMENT);
  assert.strictEqual(check('src/usage.txt', diff(3, ['Prints the total of your cart.'], ['Prints the amount of your cart.']), TOTAL), "Can't tell: a rename in text users may read");
  assert.strictEqual(check('src/ui.css', diff(3, ['  visibility: hidden;'], ['  visibility: concealed;']), { hidden: 'concealed' }), "Can't tell: a rename in CSS, whose names can be CSS's own");
  assert.strictEqual(check('a.c', diff(1, ['#include <total.h>'], ['#include <amount.h>']), TOTAL), DIRECTIVE);
  assert.strictEqual(check('a.rs', diff(1, ['#[cfg(fast)]', 'fn fast() {}'], ['#[cfg(quick)]', 'fn quick() {}']), { fast: 'quick' }), DIRECTIVE);
  // Also where the step declares the rename in another file
  const css = renamedIn({ hidden: 'concealed' }, { 'src/ui.ts': [['export function hidden() {}'], ['export function concealed() {}']], 'src/ui.css': [['  visibility: hidden;'], ['  visibility: concealed;']] });
  assert.deepStrictEqual(css.looks, ['src/ui.ts']);
});

test("Prereview can't tell about a rename of a member, method, decorated or attributed declaration, or a macro argument", () => {
  const MEMBER = "Can't tell: a rename of a member or method, which frameworks, interfaces and serializers can find by name";
  const MACRO = "Can't tell: a rename inside a macro, which can turn it into text";
  const DECORATED = "Can't tell: a rename after a decorator, annotation or attribute, which can use the name";
  // Object keys, methods and getters, which code can look up by name
  assert.strictEqual(edit('cli.js', ['const commands = {', '  total() {', '    return 1;', '  },', '};'], 2, '  amount() {', TOTAL), PROPERTY);
  assert.strictEqual(edit('x.ts', ['export const cart = {', '  get total() {', '    return 1;', '  },', '};'], 2, '  get amount() {', TOTAL), PROPERTY);
  // An object's values and a block's code are code
  assert.strictEqual(edit('x.ts', ['const o = {', '  sum: total,', '};'], 2, '  sum: amount,', TOTAL), 'Looks like only the declared renames');
  assert.strictEqual(edit('x.ts', ['if (x) {', '  total();', '}'], 2, '  amount();', TOTAL), 'Looks like only the declared renames');
  // Members of classes, structs and interfaces, Python and Go methods
  assert.strictEqual(edit('Cart.java', ['public class Cart {', '  public int getTotal() {', '  }', '}'], 2, '  public int getAmount() {', { getTotal: 'getAmount' }), MEMBER);
  assert.strictEqual(edit('User.java', ['public class User {', '  private String displayName;', '}'], 2, '  private String fullName;', { displayName: 'fullName' }), MEMBER);
  assert.strictEqual(edit('user.go', ['type User struct {', '\tDisplayName string', '}'], 2, '\tFullName string', { DisplayName: 'FullName' }), MEMBER);
  assert.strictEqual(edit('upper.js', ['class Upper extends Transform {', '  _transform(chunk, enc, cb) {', '  }', '}'], 2, '  _convert(chunk, enc, cb) {', { _transform: '_convert' }), MEMBER);
  assert.strictEqual(edit('upper.js', ['class Upper extends mixin(Transform) {', '  _transform(chunk, enc, cb) {'], 2, '  _convert(chunk, enc, cb) {', { _transform: '_convert' }), MEMBER);
  assert.strictEqual(edit('P.java', ['record P(int x) {', '  int total() {'], 2, '  int amount() {', TOTAL), MEMBER);
  assert.strictEqual(edit('views.py', ['class Books(ListView):', '    def get_queryset(self):', '        pass'], 2, '    def fetch_queryset(self):', { get_queryset: 'fetch_queryset' }), MEMBER);
  assert.strictEqual(edit('shell.py', ['class Shell(cmd.Cmd):', '    def do_total(self, arg):', '        pass'], 2, '    def do_amount(self, arg):', { do_total: 'do_amount' }), MEMBER);
  assert.strictEqual(check('a.go', diff(3, ['func (w *Writer) Flush() error {'], ['func (w *Writer) Drain() error {']), { Flush: 'Drain' }), MEMBER);
  assert.strictEqual(edit('Svc.java', ['class Svc {', '  void run() {', '    new Comparator<A>() {', '      public int compare(A a, A b) {'], 4, '      public int order(A a, A b) {', { compare: 'order' }), MEMBER);
  // Decorated and attributed declarations, whose name the decorator or a derive can use
  assert.strictEqual(edit('a.rs', ['#[derive(Debug)]', 'struct Total(u32);'], 2, 'struct Amount(u32);', { Total: 'Amount' }), DECORATED);
  assert.strictEqual(edit('tasks.py', ['@app.task(', '    bind=True,', ')', 'def send_total(self):'], 4, 'def send_amount(self):', { send_total: 'send_amount' }), DECORATED);
  // Macro arguments, which can be turned into text
  assert.strictEqual(check('main.rs', diff(6, ['let label = stringify!(format_price);'], ['let label = stringify!(format_money);']), { format_price: 'format_money' }), MACRO);
  assert.strictEqual(check('a.c', diff(6, ['  puts(NAME(total));'], ['  puts(NAME(amount));']), TOTAL), MACRO);
  assert.strictEqual(check('a.cs', diff(6, ['var n = nameof(Total);'], ['var n = nameof(Amount);']), { Total: 'Amount' }), MACRO);
});

test("a declaration counts only where the repository defines the name and renaming it can be checked", () => {
  const cant = "Can't tell: a rename Prereview can't check";
  const looks = 'Looks like only the declared renames';
  const results = (renames: Record<string, string>, versions: Record<string, [string[], string[]]>) => renamedIn(renames, versions).checks.map((c) => c.slice(c.indexOf(' ') + 1));
  const call = { 'src/track.ts': [["gtag('event');"], ["track('event');"]] as [string[], string[]] };
  // Ambient and external declarations, prototypes and type declaration files
  assert.deepStrictEqual(results({ gtag: 'track' }, { 'src/globals.d.ts': [['export function gtag(): void {}'], ['export function track(): void {}']], ...call }), [cant, cant]);
  assert.deepStrictEqual(results({ gtag: 'track' }, { 'src/a.ts': [['declare function gtag(...args: unknown[]): void;'], ['declare function track(...args: unknown[]): void;']], ...call }), [cant, cant]);
  assert.deepStrictEqual(results({ gtag: 'track' }, { 'src/a.ts': [['declare global {', '  function gtag(): void', '}'], ['declare global {', '  function track(): void', '}']], ...call }), [cant, cant]);
  const main = { 'src/main.c': [['  curl_global_init(0);'], ['  net_init(0);']] as [string[], string[]] };
  assert.deepStrictEqual(results({ curl_global_init: 'net_init' }, { 'src/api.h': [['extern int curl_global_init(long flags);'], ['extern int net_init(long flags);']], ...main }), [cant, cant]);
  assert.deepStrictEqual(results({ curl_global_init: 'net_init' }, { 'src/api.h': [['int curl_global_init(long flags);'], ['int net_init(long flags);']], ...main }), [cant, cant]);
  // Methods, which a framework or interface can call by name
  assert.deepStrictEqual(results({ recalc: 'recompute' }, { 'A.java': [['class A {', '  static void recalc() {', '    recalc();'], ['class A {', '  static void recompute() {', '    recompute();']] }), [cant, cant]);
  // A void function of C is one, and JavaScript's void operator is no declaration
  assert.deepStrictEqual(results({ flush_cache: 'clear_cache' }, { 'a.c': [['void flush_cache(void) {', '  flush_cache();'], ['void clear_cache(void) {', '  clear_cache();']] }), [looks, looks]);
  assert.deepStrictEqual(results({ flush: 'drain' }, { 'a.js': [['void flush()', 'flush()'], ['void drain()', 'drain()']] }), [cant, cant]);
  // A relative import names a file that declares it, not one outside the step, such as a generated client
  const users = { 'src/users.ts': [['export function getUser() {}'], ['export function fetchUser() {}']] as [string[], string[]] };
  const imported = (from: string) => results({ getUser: 'fetchUser' }, { ...users, 'src/admin.ts': [[`import { getUser } from '${from}';`], [`import { fetchUser } from '${from}';`]] })[1];
  assert.strictEqual(imported('./users'), looks);
  assert.strictEqual(imported('./users.js'), looks);
  assert.strictEqual(imported('./generated/api'), PROPERTY);
  const python = (from: string) => results({ get_user: 'fetch_user' }, { 'app/users.py': [['def get_user():'], ['def fetch_user():']], 'app/admin.py': [[`from ${from} import get_user`], [`from ${from} import fetch_user`]] })[1];
  assert.strictEqual(python('.users'), looks);
  assert.strictEqual(python('.generated'), PROPERTY);
});

test('a rename onto or from a global or built-in, or one that changes leading underscores, is not checked', () => {
  assert.deepStrictEqual(
    [['helper', '_helper'], ['_x', '__x'], ['loc', 'location'], ['load', 'fetch'], ['open', 'openFile'], ['init', 'onload'], ['size', 'len'], ['total', 'amount']].map(([from, to]) => renameable(from, to)),
    [false, false, false, false, false, false, false, true],
  );
});

test('a rename is not checked where code can read the name, or find what it names by its spelling', () => {
  const cant = "Can't tell: a rename Prereview can't check";
  const looks = 'Looks like only the declared renames';
  const results = (renames: Record<string, string>, versions: Record<string, [string[], string[]]>, extra: Partial<Checking> = {}) =>
    renamedIn(renames, versions, extra).checks.map((c) => c.slice(c.indexOf(' ') + 1));
  // Classes, structs and other languages' types keep their names, which default output, `repr` and `%T` show
  assert.deepStrictEqual(results({ OrderLine: 'CartLine' }, { 'a.js': [['class OrderLine {}', 'console.log(new OrderLine(1));'], ['class CartLine {}', 'console.log(new CartLine(1));']] }), [cant, cant]);
  assert.deepStrictEqual(results({ OrderLine: 'CartLine' }, { 'a.js': [['const OrderLine = class {};'], ['const CartLine = class {};']] }), [cant]);
  assert.deepStrictEqual(results({ QuotaExceeded: 'LimitReached' }, { 'm.py': [['class QuotaExceeded(Exception):', 'raise QuotaExceeded("over")'], ['class LimitReached(Exception):', 'raise LimitReached("over")']] }), [cant, cant]);
  assert.deepStrictEqual(results({ celsius: 'degrees' }, { 'main.go': [['type celsius float64'], ['type degrees float64']] }), [cant]);
  // TypeScript's interfaces and type aliases compile away, also in an annotation followed by =
  assert.deepStrictEqual(results({ Opts: 'Options' }, { 'a.ts': [['interface Opts {}', 'let o: Opts = { n: 1 };'], ['interface Options {}', 'let o: Options = { n: 1 };']] }), [looks, looks]);
  // A function the base uses as a value, whose name code can read
  const total = { 'a.js': [['function computeTotal(xs) {}', 'computeTotal([1]);'], ['function sumAll(xs) {}', 'sumAll([1]);']] as [string[], string[]] };
  assert.deepStrictEqual(results({ computeTotal: 'sumAll' }, total), [looks, looks]);
  assert.deepStrictEqual(results({ computeTotal: 'sumAll' }, total, { asValue: new Set([renameKey('computeTotal', 'sumAll')]) }), [cant, cant]);
  // A variable's value carries no name
  assert.deepStrictEqual(results({ maxRows: 'rowLimit' }, { 'a.js': [['const maxRows = 10;', 'f(maxRows);'], ['const rowLimit = 10;', 'f(rowLimit);']] }, { asValue: new Set([renameKey('maxRows', 'rowLimit')]) }), [looks, looks]);
  // Code that reaches a file's names by their spelling
  const py = { 'cli.py': [['def cmd_build():', 'cmd_build()'], ['def run_build():', 'run_build()']] as [string[], string[]] };
  assert.deepStrictEqual(results({ cmd_build: 'run_build' }, py, { reflection: new Set(['py']) }), [cant, cant]);
  const js = { 'src/commands.js': [['export function deployApp() {}'], ['export function releaseApp() {}']] as [string[], string[]] };
  assert.deepStrictEqual(results({ deployApp: 'releaseApp' }, js, { reflection: new Set(['js:commands']) }), [cant]);
  assert.deepStrictEqual(results({ deployApp: 'releaseApp' }, js, { reflection: new Set(['js:react']) }), [looks]);
  const c = { 'ev.c': [['void handle_click(void) {'], ['void click_handler(void) {']] as [string[], string[]] };
  assert.deepStrictEqual(results({ handle_click: 'click_handler' }, c, { reflection: new Set(['c']) }), [cant]);
  // Files a framework finds by their path, and names it calls
  assert.deepStrictEqual(results({ fetchPage: 'readPage' }, { 'src/routes/+page.server.ts': [['export async function fetchPage() {}'], ['export async function readPage() {}']] }), [cant]);
  assert.deepStrictEqual(results({ add_slugs: 'make_slugs' }, { 'gatsby-node.js': [['export function add_slugs() {}'], ['export function make_slugs() {}']] }), [cant]);
  assert.deepStrictEqual(results({ apply_schema: 'run_schema' }, { 'migrations/versions/001_init.py': [['def apply_schema():'], ['def run_schema():']] }), [cant]);
  assert.deepStrictEqual(
    [['pytest_configure', 'configure_markers'], ['upgrade', 'apply_schema'], ['load', 'fetchPage'], ['post_fork', 'after_fork'], ['onCreateNode', 'addSlugs'], ['swap', 'exchange'], ['begin', 'first']].map(([from, to]) => renameable(from, to)),
    [false, false, false, false, false, false, false],
  );
  // A star import, dot import, using namespace or with binds names git grep can't see
  const SHADOWS = "Can't tell: a rename in a file whose star import, using namespace or with can bind the new name";
  assert.deepStrictEqual(
    results({ average: 'mean' }, { 'stats_util.py': [['def average(xs):', '    return 1', 'from statistics import *', 'print(average([1, 2]))'], ['def mean(xs):', '    return 1', 'from statistics import *', 'print(mean([1, 2]))']] }),
    [SHADOWS, SHADOWS],
  );
  // A symlink's text is a path
  const link = checkHunk({ ...changed('current.js'), mode: '120000' }, diff(1, ['lib/foo.js'], ['lib/bar.js']), new Map([['foo', 'bar']]), []);
  assert.strictEqual(checkLabel(link), "Can't tell: a symlink or submodule, whose target decides what runs");
});

test("C's assert and lowercase macros are macros, and a C function's declaration can span lines or hold its body", () => {
  const MACRO = "Can't tell: a rename inside a macro, which can turn it into text";
  const looks = 'Looks like only the declared renames';
  const results = (renames: Record<string, string>, versions: Record<string, [string[], string[]]>) => renamedIn(renames, versions).checks.map((c) => c.slice(c.indexOf(' ') + 1));
  const RENAME_C = { compute_total: 'sum_all' };
  assert.strictEqual(edit('u.c', ['int main(void) {', '  assert(compute_total(1) == 3);', '}'], 2, '  assert(sum_all(1) == 3);', RENAME_C), MACRO);
  assert.strictEqual(edit('u.c', ['#define show(x) puts(#x)', 'int main(void) {', '  show(compute_total(1));', '}'], 3, '  show(sum_all(1));', RENAME_C), MACRO);
  // The body on the line, the type on the line before, as GNU style puts it, and parameters over several lines
  assert.deepStrictEqual(results(RENAME_C, { 'u.c': [['static int compute_total(int x) { return x + 1; }'], ['static int sum_all(int x) { return x + 1; }']] }), [looks]);
  assert.deepStrictEqual(results(RENAME_C, { 'u.c': [['static int', 'compute_total (int x)', '{'], ['static int', 'sum_all (int x)', '{']] }), [looks]);
  assert.deepStrictEqual(results(RENAME_C, { 'u.c': [['static int compute_total(int x,', '    int y)', '{'], ['static int sum_all(int x,', '    int y)', '{']] }), [looks]);
  // An argument between commas is code, unless the bracket around it is a {
  const CHECK = { checkA: 'verifyA' };
  assert.deepStrictEqual(results(CHECK, { 'a.ts': [['function checkA() {}', '  g(1, checkA, 2);'], ['function verifyA() {}', '  g(1, verifyA, 2);']] }), [looks, looks]);
  assert.deepStrictEqual(results(CHECK, { 'a.ts': [['function checkA() {}', 'run(', '  checkA,', '  checkA,', ');'], ['function verifyA() {}', 'run(', '  verifyA,', '  verifyA,', ');']] }), [looks, looks, looks]);
});

test('valueRenames finds an old name used other than called, declared or imported, and reflection what reaches names by their spelling', async () => {
  const root = tempDir();
  try {
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    };
    await git(root, ['init', '-q', '-b', 'main']);
    write('a.js', 'function computeTotal(xs) {}\nconsole.log(computeTotal.name);\nfunction roundUp() {}\nroundUp();\nconst limit = 1;\n');
    write('b.ts', "import { roundUp } from './a';\nroundUp();\n");
    write('README.md', 'computeTotal and roundUp\n');
    await git(root, ['add', '.']);
    await git(root, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base']);
    const base = (await git(root, ['rev-parse', 'HEAD'])).trim();
    const renames: [string, string][] = [['computeTotal', 'sumAll'], ['roundUp', 'ceilTo'], ['limit', 'cap']];
    assert.deepStrictEqual([...(await valueRenames(root, base, renames))], [renameKey('computeTotal', 'sumAll')]);
    assert.deepStrictEqual([...(await reflection(root, base, { dir: root }))], []);
    write('cli.py', 'import sys\nglobals()["cmd_" + sys.argv[1]]()\n');
    write('cli.js', "import * as commands from './commands.js';\nconst fs = require('fs');\n");
    write('ev.c', '#define DISPATCH(ev) handle_##ev()\n');
    assert.deepStrictEqual([...(await reflection(root, base, { dir: root }))].sort(), ['c', 'js:commands', 'js:fs', 'py']);
    write('cli.js', 'const m = await import(`./cmds/${name}.js`);\n');
    assert.ok((await reflection(root, base, { dir: root })).has('js:*'));
  } finally {
    removeDir(root);
  }
});
