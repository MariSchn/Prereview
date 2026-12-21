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
    const { callers, more } = await unchangedCallers(dir, files, hunks);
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

test('callers are looked up again while a changed file has no symbols, as before VS Code starts its language features', async () => {
  const files: ChangedFile[] = [{ path: 'a.ts', oldPath: 'a.ts', status: 'M' }];
  const hunks = new Map([['a.ts', [{ start: 2, added: 1, deleted: 0 }]]]);
  const f = item('f', 'a.ts', 0);
  let asked = 0;
  const registered = [
    vscode.commands.registerCommand('vscode.executeDocumentSymbolProvider', () => (asked++ ? [symbol('f', 0, 3)] : [])),
    vscode.commands.registerCommand('vscode.prepareCallHierarchy', () => [f]),
    vscode.commands.registerCommand('vscode.provideIncomingCalls', () => [call(item('g', 'b.ts', 0), 1)]),
  ];
  try {
    const { callers } = await unchangedCallers(dir, files, hunks);
    assert.strictEqual(asked, 2);
    assert.deepStrictEqual(
      callers.map((c) => [c.from, c.to, c.file, c.line]),
      [['g', 'f', 'b.ts', 2]],
    );
  } finally {
    registered.forEach((r) => r.dispose());
  }
});
