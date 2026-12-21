import * as assert from 'assert';
import { test } from 'node:test';
import { ChangedFile, Hunk } from '../git';
import { CodeRef, Flow, Step } from '../model';
import { changeMap, codeState, flowLayers, lineAfter, removedState } from '../visual';
import { hunkKey, stopKeys } from '../walkthrough';

const file = (path: string, status: ChangedFile['status'] = 'M', generated?: boolean): ChangedFile => ({ path, oldPath: path, status, generated });
const hunk = (start: number, added: number, deleted = 0): Hunk => ({ start, added, deleted });

test('code a picture points at is new, changed or unchanged by the lines the change adds and removes', () => {
  const files = [file('a.ts'), file('new.ts', 'A'), file('gone.ts', 'D'), file('yarn.lock', 'M', true), { ...file('moved.ts', 'R'), oldPath: 'old.ts' }];
  const hunks = new Map([
    ['a.ts', [hunk(10, 5), hunk(30, 2, 1), hunk(50, 0, 3)]],
    ['moved.ts', [hunk(1, 1, 1)]],
  ]);
  const state = (ref: CodeRef) => codeState(ref, files, hunks, new Set(['README.md']));
  assert.deepStrictEqual(
    [
      { file: 'a.ts', startLine: 11, endLine: 14 },
      { file: 'a.ts', startLine: 10, endLine: 15 },
      { file: 'a.ts', startLine: 30, endLine: 31 },
      { file: 'a.ts', startLine: 20, endLine: 25 },
      { file: 'a.ts', startLine: 50, endLine: 50 },
      { file: 'a.ts' },
      { file: 'new.ts', startLine: 3 },
      { file: 'gone.ts' },
      { file: 'yarn.lock' },
      { file: 'old.ts', startLine: 1 },
      { file: 'README.md', startLine: 1 },
      { file: 'nowhere.ts' },
    ].map(state),
    ['new', 'changed', 'changed', 'unchanged', 'changed', 'changed', 'new', 'removed', 'generated', 'changed', 'unchanged', 'not found'],
  );
  // Without the hunks, code in a changed file counts as changed
  assert.strictEqual(codeState({ file: 'a.ts', startLine: 20 }, files, undefined, new Set()), 'changed');
});

test('lines before the change are found after it, and those it removes at their hunk', () => {
  // Adds 5 lines above line 10, puts 2 lines for line 25 and removes lines 45 to 47
  const hunks = [hunk(10, 5), hunk(30, 2, 1), hunk(50, 0, 3)];
  assert.deepStrictEqual(
    [9, 10, 24, 25, 26, 44, 45, 47, 48].map((line) => lineAfter(line, hunks)),
    [
      { line: 9, removed: false },
      { line: 15, removed: false },
      { line: 29, removed: false },
      { line: 30, removed: true },
      { line: 32, removed: false },
      { line: 50, removed: false },
      { line: 50, removed: true },
      { line: 50, removed: true },
      { line: 51, removed: false },
    ],
  );
  // Removing the first lines leaves no line above them
  assert.deepStrictEqual([1, 3].map((line) => lineAfter(line, [hunk(0, 0, 2)])), [
    { line: 1, removed: true },
    { line: 1, removed: false },
  ]);

  const files = [file('a.ts'), file('new.ts', 'A'), file('gone.ts', 'D'), file('yarn.lock', 'M', true), { ...file('moved.ts', 'R'), oldPath: 'old.ts' }];
  const byFile = new Map([
    ['a.ts', hunks],
    ['moved.ts', [hunk(1, 1, 1)]],
  ]);
  assert.deepStrictEqual(
    [
      { file: 'a.ts', startLine: 45, endLine: 47 },
      { file: 'a.ts', startLine: 44, endLine: 46 },
      { file: 'a.ts', startLine: 10, endLine: 20 },
      { file: 'a.ts' },
      { file: 'gone.ts' },
      { file: 'new.ts', startLine: 3 },
      { file: 'yarn.lock' },
      { file: 'old.ts', startLine: 1 },
      { file: 'README.md', startLine: 1 },
      { file: 'nowhere.ts' },
    ].map((ref) => removedState(ref, files, byFile, new Set(['README.md']))),
    ['removed', 'changed', 'unchanged', 'changed', 'removed', 'not found', 'generated', 'removed', 'unchanged', 'not found'],
  );
});

const flow = (ids: string[], edges: [string, string][]): Flow => ({ nodes: ids.map((id) => ({ id, label: id })), edges: edges.map(([from, to]) => ({ from, to })) });

test('a flow is laid out in rows, each box below the boxes with arrows into it, apart from arrows that close a loop', () => {
  const diamond = flow(['a', 'b', 'c', 'd'], [['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd'], ['a', 'd']]);
  assert.deepStrictEqual(flowLayers(diamond), [['a'], ['b', 'c'], ['d']]);
  // An arrow back up, or to the box itself, places nothing
  assert.deepStrictEqual(flowLayers(flow(['a', 'b', 'c'], [['a', 'b'], ['b', 'c'], ['c', 'a'], ['b', 'b']])), [['a'], ['b'], ['c']]);
  assert.deepStrictEqual(flowLayers(flow(['x', 'a', 'y'], [])), [['x', 'a', 'y']]);
  // In a row, boxes come in the order of the boxes their arrows come from
  assert.deepStrictEqual(flowLayers(flow(['a', 'b', 'from b', 'from a'], [['b', 'from b'], ['a', 'from a']])), [['a', 'b'], ['from a', 'from b']]);
});

test('the map has every change by file in the reading order, with the steps that claim it and the stops that open it', () => {
  const files = [file('a.ts'), file('b.ts'), file('yarn.lock', 'M', true), file('c.ts')];
  const hunks = new Map([
    ['a.ts', [hunk(1, 2), hunk(20, 1)]],
    ['b.ts', [hunk(5, 1)]],
    ['yarn.lock', [hunk(1, 9)]],
    ['c.ts', [hunk(3, 0, 2)]],
  ]);
  const steps: Step[] = [
    { id: 'one', title: 'One', code: [{ file: 'b.ts' }, { file: 'a.ts', startLine: 1, endLine: 2 }] },
    { id: 'two', title: 'Two', code: [{ file: 'a.ts', startLine: 2, endLine: 2 }] },
  ];
  const [one, two] = steps.map(stopKeys);
  const own = (path: string, i: number) => hunkKey(path, hunks.get(path)!, hunks.get(path)![i]);
  assert.deepStrictEqual(changeMap(steps, files, hunks), [
    { path: 'b.ts', changes: [{ steps: ['one'], keys: [one[0]], lines: { start: 5, end: 5 }, added: 1, deleted: 0 }] },
    {
      path: 'a.ts',
      changes: [
        { steps: ['one', 'two'], keys: [one[1], two[0]], lines: { start: 1, end: 2 }, added: 2, deleted: 0 },
        { steps: [], keys: [own('a.ts', 1)], lines: { start: 20, end: 20 }, added: 1, deleted: 0 },
      ],
    },
    { path: 'c.ts', changes: [{ steps: [], keys: [own('c.ts', 0)], lines: { start: 3, end: 3 }, added: 0, deleted: 2 }] },
  ]);
});
