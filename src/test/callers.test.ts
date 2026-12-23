import './stubVscode';
import * as assert from 'assert';
import * as path from 'path';
import { test } from 'node:test';
import * as vscode from 'vscode';
import { unchangedCallers } from '../callers';
import { ChangedFile } from '../git';

const dir = path.resolve('/repo');
const range = (start: number, end = start) => new vscode.Range(start, 0, end, 0);
const symbol = (name: string, start: number, end: number, children: unknown[] = []) => ({ name, range: range(start, end), selectionRange: range(start), children });
const item = (name: string, file: string, line: number) => ({ name, uri: vscode.Uri.file(path.join(dir, file)), range: range(line, line + 3), selectionRange: range(line) });
const call = (from: ReturnType<typeof item>, ...lines: number[]) => ({ from, fromRanges: lines.map((n) => range(n)) });

// Everything a lookup gives, one answer per look
async function looks<T>(found: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const value of found) all.push(value);
  return all;
}

test('callers are the code outside the change that calls the functions it changes, as the call hierarchy finds them', async () => {
  const files: ChangedFile[] = [
    { path: 'src/new.ts', oldPath: 'src/new.ts', status: 'A' },
    { path: 'src/gen.ts', oldPath: 'src/gen.ts', status: 'M', generated: true },
    { path: 'src/cart.ts', oldPath: 'src/cart.ts', status: 'M' },
  ];
  const hunks = new Map([
    ['src/new.ts', [{ start: 1, added: 9, deleted: 0 }]],
    ['src/gen.ts', [{ start: 1, added: 1, deleted: 0 }]],
    ['src/cart.ts', [{ start: 12, added: 2, deleted: 0 }, { start: 22, added: 1, deleted: 1 }]],
  ]);
  // Lines from 0, as VS Code counts them: `off` is a variable in `total`, as some languages list them
  const cart = [symbol('Cart', 3, 25, [symbol('applyDiscount', 10, 14), symbol('total', 19, 24, [symbol('off', 21, 21)])])];
  const applyDiscount = item('applyDiscount', 'src/cart.ts', 10);
  const total = item('total', 'src/cart.ts', 19);
  const asked: string[] = [];
  const registered = [
    vscode.commands.registerCommand('vscode.executeDocumentSymbolProvider', (uri: vscode.Uri) => {
      asked.push(path.relative(dir, uri.fsPath).split(path.sep).join('/'));
      return cart;
    }),
    vscode.commands.registerCommand('vscode.prepareCallHierarchy', (_uri: vscode.Uri, at: vscode.Position) => (at.line === 10 ? [applyDiscount] : at.line === 19 ? [total] : [])),
    vscode.commands.registerCommand('vscode.provideIncomingCalls', (to: ReturnType<typeof item>) =>
      to === applyDiscount
        ? // One call from code the change doesn't touch, and one from a line it changes
          [call(item('checkout', 'src/api/checkout.ts', 15), 19), call(item('applyAll', 'src/cart.ts', 8), 12)]
        : [
            // Each caller once, at its first call outside the change; not the function calling itself, nor code
            // outside the checkout
            call(item('report', 'src/report.ts', 2), 21, 4, 8),
            call(total, 23),
            call({ ...item('vendored', 'x.ts', 0), uri: vscode.Uri.file(path.resolve('/elsewhere/x.ts')) }, 0),
            ...Array.from({ length: 30 }, (_, i) => call(item(`caller${i}`, 'src/many.ts', i * 5), i * 5 + 1)),
          ],
    ),
  ];
  try {
    const [{ callers, more }, ...after] = await looks(unchangedCallers(dir, files, hunks));
    assert.strictEqual(after.length, 0);
    assert.deepStrictEqual(asked, ['src/cart.ts']);
    assert.deepStrictEqual(callers.slice(0, 3), [
      { from: 'checkout', to: 'applyDiscount', file: 'src/api/checkout.ts', line: 20, changed: { file: 'src/cart.ts', line: 12 } },
      { from: 'report', to: 'total', file: 'src/report.ts', line: 5, changed: { file: 'src/cart.ts', line: 22 } },
      { from: 'caller0', to: 'total', file: 'src/many.ts', line: 2, changed: { file: 'src/cart.ts', line: 22 } },
    ]);
    assert.strictEqual(callers.length, 30);
    assert.strictEqual(more, 2);
  } finally {
    registered.forEach((r) => r.dispose());
  }
});

test('a file with no symbols is looked at again, as before VS Code starts its language features, and what was found shows meanwhile', async () => {
  const files: ChangedFile[] = [
    { path: 'a.ts', oldPath: 'a.ts', status: 'M' },
    { path: 'notes.md', oldPath: 'notes.md', status: 'M' },
  ];
  const hunks = new Map([
    ['a.ts', [{ start: 2, added: 1, deleted: 0 }]],
    ['notes.md', [{ start: 1, added: 1, deleted: 0 }]],
  ]);
  const f = item('f', 'a.ts', 0);
  const heading = item('Notes', 'notes.md', 0);
  const asked: string[] = [];
  const registered = [
    vscode.commands.registerCommand('vscode.executeDocumentSymbolProvider', (uri: vscode.Uri) => {
      const file = path.basename(uri.fsPath);
      asked.push(file);
      // Markdown answers at once, TypeScript once it started
      return file === 'notes.md' ? [symbol('Notes', 0, 2)] : asked.filter((a) => a === file).length > 1 ? [symbol('f', 0, 3)] : [];
    }),
    vscode.commands.registerCommand('vscode.prepareCallHierarchy', (uri: vscode.Uri) => (path.basename(uri.fsPath) === 'a.ts' ? [f] : [heading])),
    vscode.commands.registerCommand('vscode.provideIncomingCalls', (to: ReturnType<typeof item>) => (to === f ? [call(item('g', 'b.ts', 0), 1)] : [call(item('Index', 'index.md', 3), 4)])),
  ];
  try {
    const all = await looks(unchangedCallers(dir, files, hunks));
    assert.deepStrictEqual(asked, ['a.ts', 'notes.md', 'a.ts']);
    assert.deepStrictEqual(
      all.map(({ callers }) => callers.map((c) => [c.from, c.to, c.file, c.line])),
      [
        [['Index', 'Notes', 'index.md', 5]],
        [
          ['Index', 'Notes', 'index.md', 5],
          ['g', 'f', 'b.ts', 2],
        ],
      ],
    );
  } finally {
    registered.forEach((r) => r.dispose());
  }
});

test('lines removed after a function change what holds them, not the function above them', async () => {
  const files: ChangedFile[] = [{ path: 'c.ts', oldPath: 'c.ts', status: 'M' }];
  // Removes the method after a(), which ends on line 4, the line above the removed ones; the class ends below them
  const hunks = new Map([['c.ts', [{ start: 4, added: 0, deleted: 4 }]]]);
  const c = item('C', 'c.ts', 0);
  const prepared: number[] = [];
  const registered = [
    vscode.commands.registerCommand('vscode.executeDocumentSymbolProvider', () => [symbol('C', 0, 4, [symbol('a', 1, 3)])]),
    vscode.commands.registerCommand('vscode.prepareCallHierarchy', (_uri: vscode.Uri, at: vscode.Position) => {
      prepared.push(at.line);
      return at.line === 0 ? [c] : [item('a', 'c.ts', 1)];
    }),
    vscode.commands.registerCommand('vscode.provideIncomingCalls', () => [call(item('main', 'main.ts', 0), 2)]),
  ];
  try {
    const [{ callers }] = await looks(unchangedCallers(dir, files, hunks));
    assert.deepStrictEqual(prepared, [0]);
    assert.deepStrictEqual(callers, [{ from: 'main', to: 'C', file: 'main.ts', line: 3, changed: { file: 'c.ts', line: 4 } }]);
  } finally {
    registered.forEach((r) => r.dispose());
  }
});

test('once it knows as many functions as it asks about, it looks at no more files', async () => {
  const files = Array.from({ length: 60 }, (_, i): ChangedFile => ({ path: `f${i}.ts`, oldPath: `f${i}.ts`, status: 'M' }));
  const hunks = new Map(files.map((f) => [f.path, [{ start: 1, added: 1, deleted: 0 }]]));
  let asked = 0;
  const registered = [
    // The first file has no symbols, for which it would look again
    vscode.commands.registerCommand('vscode.executeDocumentSymbolProvider', () => (asked++ ? [symbol('f', 0, 3)] : [])),
    vscode.commands.registerCommand('vscode.prepareCallHierarchy', (uri: vscode.Uri) => [item('f', path.basename(uri.fsPath), 0)]),
    vscode.commands.registerCommand('vscode.provideIncomingCalls', () => []),
  ];
  try {
    assert.strictEqual((await looks(unchangedCallers(dir, files, hunks))).length, 1);
    assert.strictEqual(asked, 41);
  } finally {
    registered.forEach((r) => r.dispose());
  }
});
