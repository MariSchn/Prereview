import { removeDir, tempDir } from './temp';
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { test } from 'node:test';
import { changeTests, countsIn, parseLcov, readLcov } from '../coverage';

const root = path.resolve('/repo');

test('an lcov file gives the times each line ran, by file from the repository root', () => {
  const text = [
    // As node --test writes it, from where it ran
    'TN:',
    'SF:src/models/discount.ts',
    'FN:10,isApplicable',
    'FNDA:2,isApplicable',
    'BRDA:12,4,0,0',
    'DA:10,2',
    'DA:12,0',
    'LH:1',
    'LF:2',
    'end_of_record',
    // As other tools write it: absolute, with a checksum, and on Windows with CRLF
    `SF:${path.join(root, 'src', 'cart.ts')}\r`,
    'DA:3,1,abc\r',
    'DA:x,1',
    'DA:4,-1',
    'end_of_record\r',
    // The same file again, as merged reports have it, adds up
    'SF:./src/models/discount.ts',
    'DA:10,3',
    'DA:11,0',
    'end_of_record',
    // Outside the checkout
    'SF:../hooks.mjs',
    'DA:1,1',
    'end_of_record',
    `SF:${path.resolve('/elsewhere/a.ts')}`,
    'DA:1,1',
    'end_of_record',
    // Lines before a file
    'DA:1,1',
  ].join('\n');
  const hits = parseLcov(text, [root]);
  assert.deepStrictEqual(
    [...hits].map(([file, lines]) => [file, [...lines]]),
    [
      [
        'src/models/discount.ts',
        [
          [10, 5],
          [12, 0],
          [11, 0],
        ],
      ],
      ['src/cart.ts', [[3, 1]]],
    ],
  );
});

test('the source paths of a command run in a subfolder are from that folder', () => {
  const text = ['SF:src/a.ts', 'DA:1,1', 'end_of_record', 'SF:../shared/b.ts', 'DA:2,0', 'end_of_record', `SF:${path.join(root, 'c.ts')}`, 'DA:3,1', 'end_of_record'].join('\n');
  assert.deepStrictEqual([...parseLcov(text, [root], 'web').keys()], ['web/src/a.ts', 'shared/b.ts', 'c.ts']);
});

test('several lcov files add up', () => {
  const a = parseLcov('SF:a.ts\nDA:1,1\nDA:2,0\nend_of_record\n', [root]);
  const b = parseLcov('SF:a.ts\nDA:2,4\nDA:3,0\nend_of_record\nSF:b.ts\nDA:1,1\nend_of_record\n', [root]);
  assert.deepStrictEqual(
    [...countsIn([a, b], 'a.ts')!],
    [
      [1, 1],
      [2, 4],
      [3, 0],
    ],
  );
  assert.strictEqual(countsIn([a, b], 'b.ts'), b.get('b.ts'));
  assert.strictEqual(countsIn([a, b], 'c.ts'), undefined);
});

test('a change counts the lines the tests ran of those the report measures', () => {
  // Line 4 isn't measured, such as a comment for some tools
  const counts = new Map([
    [1, 2],
    [2, 0],
    [3, 0],
    [5, 0],
    [6, 1],
    [7, 0],
  ]);
  assert.deepStrictEqual(changeTests({ start: 1, end: 7 }, counts), {
    tested: 'some',
    ran: 2,
    measured: 6,
    untested: [
      { start: 2, end: 5 },
      { start: 7, end: 7 },
    ],
  });
  assert.strictEqual(changeTests({ start: 1, end: 1 }, counts).tested, 'all');
  assert.deepStrictEqual(changeTests({ start: 2, end: 4 }, counts), { tested: 'none', ran: 0, measured: 2, untested: [{ start: 2, end: 3 }] });
  // Lines it doesn't measure, a file it doesn't have, a change that only removes lines
  for (const [lines, of] of [
    [{ start: 4, end: 4 }, counts],
    [{ start: 1, end: 3 }, undefined],
    [undefined, counts],
  ] as const) {
    assert.deepStrictEqual(changeTests(lines, of), { tested: 'unmeasured', ran: 0, measured: 0, untested: [] });
  }
});

test('an lcov file is read again once it changed', async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'lcov.info');
    assert.strictEqual(await readLcov(file, [dir]), undefined);
    fs.writeFileSync(file, 'SF:a.ts\nDA:1,1\nend_of_record\n');
    const first = await readLcov(file, [dir]);
    assert.deepStrictEqual([...first!.get('a.ts')!], [[1, 1]]);
    assert.strictEqual(await readLcov(file, [dir]), first);
    fs.writeFileSync(file, 'SF:a.ts\nDA:1,0\nDA:2,1\nend_of_record\n');
    assert.deepStrictEqual(
      [...(await readLcov(file, [dir]))!.get('a.ts')!],
      [
        [1, 0],
        [2, 1],
      ],
    );
  } finally {
    removeDir(dir);
  }
});
