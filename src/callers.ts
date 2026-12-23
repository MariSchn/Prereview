import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { ChangedFile, Hunk } from './git';
import { repoPath } from './model';

// How many changed functions Prereview asks about, and how many of their callers it lists
const MAX_FUNCTIONS = 40;
const MAX_CALLERS = 30;
// How often, and how long apart, it looks at a file with no symbols, as when VS Code is still starting its language's
// features
const TRIES = 10;
const RETRY_MS = 3000;

// A call from lines the change doesn't touch to a function it changes, both by path from the repository root and line
export interface Caller {
  from: string;
  to: string;
  file: string;
  line: number;
  changed: { file: string; line: number };
}

// The functions the change touches in files it modifies, in the order of `files`, and the code outside the change that
// calls them, as the language's call hierarchy finds them in the checkout `dir`: each calling function once, at its first
// such call. Code the change doesn't touch can't call what a new file declares. It gives what it found after each look,
// and looks again at the files that had no symbols.
export async function* unchangedCallers(dir: string, files: ChangedFile[], hunks: Map<string, Hunk[]>): AsyncGenerator<{ callers: Caller[]; more: number }> {
  // The lines the change adds, which a call it doesn't touch isn't on
  const added = new Map(files.map((f) => [f.path, (hunks.get(f.path) ?? []).filter((h) => h.added)]));
  const changed = (file: string, line: number) => !!added.get(file)?.some((h) => line >= h.start && line < h.start + h.added);
  const roots = [dir, await fs.realpath(dir).catch(() => dir)];
  const asked = new Set<string>();
  const callers: Caller[] = [];
  let more = 0;
  let functions = 0;
  let unread = files.filter((f) => !f.generated && f.status !== 'A' && f.status !== 'D' && hunks.get(f.path)?.length);
  for (let tries = 1; ; tries++) {
    const found: { item: vscode.CallHierarchyItem; file: string; line: number }[] = [];
    const left: ChangedFile[] = [];
    for (const f of unread) {
      if (functions === MAX_FUNCTIONS) break;
      const uri = vscode.Uri.file(path.join(dir, f.path));
      const symbols = (await ask<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', uri)) ?? [];
      if (!symbols.length) {
        left.push(f);
        continue;
      }
      for (const h of hunks.get(f.path)!) {
        // The lines it adds or, where it only removes lines, the line above them, whose symbols must then also hold the
        // line below them
        for (let line = h.start; line < h.start + Math.max(h.added, 1) && functions < MAX_FUNCTIONS; line++) {
          // From the innermost symbol around the line out, the first the call hierarchy knows, as some are variables
          for (const symbol of around(symbols, line - 1).filter((s) => h.added || s.range.end.line >= line).reverse()) {
            const key = `${symbol.range.start.line}:${symbol.range.start.character}:${f.path}`;
            if (asked.has(key)) break;
            asked.add(key);
            const [item] = (await ask<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', uri, symbol.selectionRange.start)) ?? [];
            if (!item) continue;
            found.push({ item, file: f.path, line });
            functions++;
            break;
          }
        }
      }
    }
    for (const { item, file, line } of found) {
      for (const call of (await ask<vscode.CallHierarchyIncomingCall[]>('vscode.provideIncomingCalls', item)) ?? []) {
        const from = repoPath(call.from.uri.fsPath, roots);
        const lines = from === undefined ? [] : call.fromRanges.map((r) => r.start.line + 1).filter((n) => !changed(from, n));
        // A function calling itself is part of the change
        if (from === undefined || !lines.length || (from === file && call.from.selectionRange.start.line === item.selectionRange.start.line)) continue;
        if (callers.length < MAX_CALLERS) callers.push({ from: call.from.name, to: item.name, file: from, line: Math.min(...lines), changed: { file, line } });
        else more++;
      }
    }
    unread = left;
    yield { callers: [...callers], more };
    if (!unread.length || functions === MAX_FUNCTIONS || tries === TRIES) return;
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

// The symbols around a line, from the outermost in
function around(symbols: vscode.DocumentSymbol[], line: number): vscode.DocumentSymbol[] {
  const symbol = symbols.find((s) => s.range.start.line <= line && line <= s.range.end.line);
  return symbol ? [symbol, ...around(symbol.children ?? [], line)] : [];
}

// A language feature's answer, or none where it has none or fails, as one may for a file it can't read
async function ask<T>(command: string, ...args: unknown[]): Promise<T | undefined> {
  try {
    return await vscode.commands.executeCommand<T>(command, ...args);
  } catch {
    return undefined;
  }
}
