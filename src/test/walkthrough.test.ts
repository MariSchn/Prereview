import { removeDir, tempDir } from './temp';
import * as assert from 'assert';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { test } from 'node:test';
import { orderFiles } from '../fileTree';
import { ChangedFile, Hunk, git } from '../git';
import { CodeRef, Flow, ReviewData, Sequence, Step, Table } from '../model';
import {
  TourContext,
  Coverage,
  MoveCheck,
  checkHunk,
  checkLabel,
  completedFiles,
  coverage,
  entryFlag,
  entryLines,
  existingFiles,
  filesInSteps,
  fixRequest,
  hunkKey,
  hunkSpan,
  moveLabel,
  moves,
  notInWalkthrough,
  notePlace,
  readingRank,
  stepChange,
  stepHash,
  stepState,
  stopKeys,
  threadInStep,
  tourSteps,
  uncoveredChanges,
  unsafeNames,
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
const check = (file: string, removed: string[], added: string[], renames: Record<string, string> = {}) =>
  checkLabel(checkHunk(changed(file), diff(3, removed, added), Object.entries(renames)));
const RENAME = { formatPrice: 'formatMoney' };
const RENAMED = 'Looks like only the declared renames: `formatPrice` → `formatMoney`';

test('a change looks mechanical when its lines are the same apart from whitespace and the declared renames, which its label names', () => {
  assert.strictEqual(check('a.ts', ['  return formatPrice(total);'], ['  return formatMoney(total);'], RENAME), RENAMED);
  assert.strictEqual(check('a.ts', ['a = formatPrice(1);', 'if (x)  y();'], ['  a = formatMoney(1);', 'if (x) y();'], RENAME), 'Looks like only whitespace and the declared renames: `formatPrice` → `formatMoney`');
  assert.strictEqual(check('a.go', ['\tx := 1\r'], ['    x := 1'], RENAME), 'Looks like only whitespace');
  // At once, so two names can change places
  assert.strictEqual(check('a.ts', ['$a - b'], ['b - $a'], { $a: 'b', b: '$a' }), 'Looks like only the declared renames: `$a` → `b`, `b` → `$a`');
  // As whole words, and of names only, not values
  for (const [removed, added] of [['formatPrices(x)', 'formatMoneys(x)'], ['formatPrice(x)', 'formatMoney(y)'], ['retry = false;', 'retry = true;'], ['limit = 10;', 'limit = 100;']]) {
    assert.strictEqual(check('a.ts', [removed], [added], { ...RENAME, false: 'true', 10: '100' }), "Can't tell: more than the declared renames");
  }
  assert.strictEqual(check('a.ts', ['limit = 10;'], ['limit = 100;']), "Can't tell: different code");
});

test("Prereview can't tell about a change inside quotes, line breaks, indentation where it has a meaning, or lines only added or removed", () => {
  const QUOTES = "Can't tell: a change inside quotes";
  assert.strictEqual(check('a.ts', ["t('formatPrice')"], ["t('formatMoney')"], RENAME), QUOTES);
  assert.strictEqual(check('a.json', ['  "a": "x  y"'], ['  "a": "x y"']), QUOTES);
  assert.strictEqual(check('a.ts', ["log('x'); formatPrice(x)"], ["log('x');  formatMoney(x)"], RENAME), 'Looks like only whitespace and the declared renames: `formatPrice` → `formatMoney`');
  // An unclosed quote before many backslashes takes no time to rule out
  const slashes = `"${'\\'.repeat(5000)}`;
  assert.strictEqual(check('a.ts', [slashes], [` ${slashes}`]), 'Looks like only whitespace');
  assert.strictEqual(check('a.ts', ['return x + 1;'], ['return', 'x + 1;']), "Can't tell: changed line breaks");
  // Only the line break at the end of the file differs
  assert.strictEqual(check('a.ts', ['x'], ['x']), "Can't tell: changed line breaks");
  for (const file of ['a.py', 'a.yaml', 'Makefile']) {
    assert.strictEqual(check(file, ['  x = 1'], ['    x = 1']), "Can't tell: indentation, which has a meaning in this type of file", file);
    assert.strictEqual(check(file, ['  x = 1 '], ['  x  = 1']), 'Looks like only whitespace', file);
  }
  assert.strictEqual(check('a.ts', [], ['a();', 'b();']), "Can't tell: only added lines, possibly moved code");
  assert.strictEqual(check('a.ts', ['a();'], []), "Can't tell: only removed lines, possibly moved code");
});

test('no change of a moved file, a symlink, a mode or without lines looks mechanical', () => {
  const respaced = diff(1, ['export const  x = 1;'], ['export const x = 1;']);
  const reason = (file: Partial<ChangedFile>, hunk: Partial<Hunk> = {}) => checkHunk({ ...changed('src/a.ts'), mode: '100644', ...file }, { ...respaced, ...hunk }, []).reason;
  assert.deepStrictEqual(
    [reason({}), reason({ status: 'R', oldPath: 'src/a.test.ts' }), reason({ mode: '120000' }), reason({ mode: '160000' }), reason({}, { mode: true }), reason({}, { lines: undefined })],
    [
      'only whitespace',
      'a moved file, whose name or place can change what runs',
      'a symlink or submodule',
      'a symlink or submodule',
      'a changed mode',
      'no lines to compare',
    ],
  );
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
  const result = coverage(list, files, hunks);
  assert.deepStrictEqual(
    result.steps[1].checks.map((c) => [c.file, checkLabel(c.check)]),
    [
      ['src/utils/money.ts', RENAMED],
      ['src/ui/CartView.tsx', RENAMED],
      ['src/ui/OrderSummary.tsx', RENAMED],
      ['src/emails/receipt.ts', "Can't tell: more than the declared renames"],
      ['src/cart.ts', RENAMED],
    ],
  );
  // Changes only a mechanical step claims are read like any other, also those that look mechanical
  assert.strictEqual(result.read, 58 + 2 + 8);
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
  const covered = coverage(list, files, hunks);
  // A change another step also claims is read there and not checked
  assert.strictEqual(covered.checks.has(hunks.get('c.ts')![0]), false);
  assert.deepStrictEqual(covered.uncovered, []);
  const stops = (hunks: Map<string, Hunk[]>, covered: Coverage) => tourSteps(list, files, hunks, tour({ covered })).find((t) => t.step?.id === 'rename')!.stops;
  const plan = stops(hunks, covered);
  assert.deepStrictEqual(
    plan.map((s) => [s.file, s.line, s.entry, s.hints]),
    [
      ['a.ts', 1, 0, [RENAMED, "Can't tell (line 9): a change inside quotes"]],
      ['b.ts', 5, 1, ["Can't tell (line 5): more than the declared renames"]],
      ['c.ts', 2, 2, undefined],
    ],
  );
  assert.deepStrictEqual(plan.map((s) => s.key), stopKeys(rename));
  // Also once every change looks mechanical
  const fine = new Map([...hunks, ['a.ts', [hunks.get('a.ts')![0]]], ['b.ts', [diff(5, ['x = formatPrice'], ['x = formatMoney'])]]]);
  assert.deepStrictEqual(
    stops(fine, coverage(list, files, fine)).map((s) => [s.file, s.hints]),
    [
      ['a.ts', [RENAMED]],
      ['b.ts', [RENAMED]],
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

test('a file a mechanical step shares waits for that step, also where its changes look mechanical', () => {
  const files = [changed('money.ts'), changed('cart.ts')];
  const renamed = (start: number, line: string) => diff(start, [line], [line.replace('formatPrice', 'formatMoney')]);
  const hunks = new Map([
    ['money.ts', [renamed(4, 'export function formatPrice() {')]],
    ['cart.ts', [renamed(3, "import { formatPrice } from './money';"), lines(40, 8)]],
  ]);
  const rename = { ...entries('rename', [{ file: 'money.ts' }, { file: 'cart.ts', startLine: 3, endLine: 3 }], true), renames: RENAME };
  const list = [entries('cart', [{ file: 'cart.ts', startLine: 40, endLine: 47 }]), rename];
  const { checks } = coverage(list, files, hunks);
  assert.deepStrictEqual([...checks.values()].map((c) => c.result), ['looks mechanical', 'looks mechanical']);
  const done = (reviewed: string[]) => completedFiles(list, (s) => reviewed.includes(s.id), files, hunks, () => false).map((f) => f.path);
  assert.deepStrictEqual(done([]), []);
  assert.deepStrictEqual(done(['cart']), []);
  assert.deepStrictEqual(done(['cart', 'rename']), ['money.ts', 'cart.ts']);
});

