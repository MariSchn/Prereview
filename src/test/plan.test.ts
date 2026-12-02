import * as assert from 'assert';
import { test } from 'node:test';
import { Step } from '../model';
import { PlanApproval, approvedStep, notBuiltRequest, planChanges, planHash, stepText, textDiff } from '../plan';

const step = (id: string, title: string, rest: Partial<Step> = {}): Step => ({ id, title, code: [], ...rest });

test('the steps are compared with the approved plan by id: their text changed, steps added, and steps dropped by their place', () => {
  const approved = [step('model', 'Model', { body: 'B' }), step('cart', 'Cart', { attention: 'Rounding?' }), step('docs', 'Docs'), step('x', 'Step 4', { untitled: true })];
  const approval: PlanApproval = { at: '', steps: approved.map(approvedStep), blobs: {}, viewed: [], comment: '' };
  const now = [
    // Only its code changed
    step('model', 'Model', { body: 'B', code: [{ file: 'a.ts', startLine: 1, endLine: 2 }] }),
    step('cart', 'Cart', { attention: 'Rounded half up.' }),
    step('extra', 'Extra'),
    // Its filled-in title changed with its place, which doesn't count
    step('x', 'Step 3', { untitled: true }),
  ];
  const { changed, added, dropped } = planChanges(now, approval);
  assert.deepStrictEqual([[...changed.keys()], changed.get('cart')?.attention, [...added]], [['cart'], 'Rounding?', ['extra']]);
  assert.deepStrictEqual(dropped, [{ number: 3, step: { id: 'docs', title: 'Docs', body: undefined, attention: undefined } }]);
});

test('what a plan says hashes the same whatever its entries point at, and differently once its text changes', () => {
  const a = [step('a', 'A', { body: 'B', code: [{ file: 'x.ts' }] })];
  assert.strictEqual(planHash(a), planHash([{ ...a[0], code: [{ file: 'y.ts', startLine: 3, endLine: 9 }] }]));
  assert.notStrictEqual(planHash(a), planHash([{ ...a[0], body: 'C' }]));
  assert.notStrictEqual(planHash(a), planHash([...a, step('b', 'B')]));
});

test("a changed step shows the lines of its text it lost and gained", () => {
  const then = stepText({ title: 'Cart', body: 'One code.\nReplaces the last.', attention: 'Rounding?' });
  const now = stepText({ title: 'Cart', body: 'One code.\nRaises on a second one.' });
  assert.deepStrictEqual(then, ['Cart', '', 'One code.', 'Replaces the last.', '', 'Look closely: Rounding?']);
  assert.deepStrictEqual(textDiff(then, now), { removed: ['Replaces the last.', '', 'Look closely: Rounding?'], added: ['Raises on a second one.'] });
});

test('the request about steps not built names them as the fix request does', () => {
  assert.strictEqual(notBuiltRequest([]), undefined);
  assert.strictEqual(notBuiltRequest(['cart']), 'Step `cart` of the approved plan has no change under it. Please build it, or say in the step why not.');
  assert.match(notBuiltRequest(['a', 'b', 'c'])!, /^Steps `a`, `b` and `c` of the approved plan have no change under them\./);
});
