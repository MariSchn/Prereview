import { orderFiles } from './fileTree';
import { ChangedFile, Hunk } from './git';
import { CodeRef, Flow, Span, Step } from './model';
import { changedFileOf, claims, hunkKey, hunkSpan, readingRank, stopKeys } from './walkthrough';

// What the change does to the code a box or a table cell points at: code it adds, changes, leaves as it was or
// removes, a generated or lock file, or no such file
export type CodeState = 'new' | 'changed' | 'unchanged' | 'removed' | 'generated' | 'not found';

// Lines are new when the change adds all of them and removes nothing between them. Without the hunks, any code in a
// changed file counts as changed. `present` holds the unchanged files that are there.
export function codeState(ref: CodeRef, files: ChangedFile[], hunks: Map<string, Hunk[]> | undefined, present: Set<string>): CodeState {
  const file = changedFileOf(ref.file, files);
  if (!file) return present.has(ref.file) ? 'unchanged' : 'not found';
  if (file.generated) return 'generated';
  if (file.status === 'D') return 'removed';
  if (file.status === 'A') return 'new';
  const list = hunks?.get(file.path);
  if (!list || ref.startLine === undefined) return 'changed';
  const touched = list.filter((h) => claims(ref, h));
  if (!touched.length) return 'unchanged';
  if (touched.some((h) => h.deleted || !h.added)) return 'changed';
  for (let line = ref.startLine; line <= (ref.endLine ?? ref.startLine); line++) {
    if (!touched.some((h) => line >= h.start && line < h.start + h.added)) return 'changed';
  }
  return 'new';
}

// What the change does to the code before it that a box the change removes points at, as codeState does for code after
// it: lines it removes all or some of, or leaves as they were
export function removedState(ref: CodeRef, files: ChangedFile[], hunks: Map<string, Hunk[]> | undefined, present: Set<string>): CodeState {
  const file = changedFileOf(ref.file, files);
  if (!file) return present.has(ref.file) ? 'unchanged' : 'not found';
  if (file.generated) return 'generated';
  if (file.status === 'D') return 'removed';
  if (file.status === 'A') return 'not found';
  const list = hunks?.get(file.path);
  if (!list || ref.startLine === undefined) return 'changed';
  const start = ref.startLine;
  const removed = Array.from({ length: (ref.endLine ?? start) - start + 1 }, (_, i) => lineAfter(start + i, list).removed);
  return removed.every(Boolean) ? 'removed' : removed.some(Boolean) ? 'changed' : 'unchanged';
}

// Where a line of a file before the change is after it or, for a line the change removes, the line of its hunk. A hunk
// header @@ -a,b +c,d @@ with no line added gives the line above the removed ones as c, and each hunk moves the lines
// after it by what it adds less what it removes.
export function lineAfter(line: number, hunks: Hunk[]): { line: number; removed: boolean } {
  let shift = 0;
  for (const h of hunks) {
    // The first line it removes or, with none, the one after where it adds
    const from = (h.added ? h.start : h.start + 1) - shift;
    if (line < from) break;
    if (line < from + h.deleted) return { line: Math.max(h.start, 1), removed: true };
    shift += h.added - h.deleted;
  }
  return { line: line + shift, removed: false };
}

// The rows to draw a flow's boxes in, by id: each box in the row below the lowest box with an arrow into it, leaving
// out arrows that close a loop, found depth-first in the order the agent wrote the boxes. In each row, boxes come in the
// order of the boxes their arrows come from.
export function flowLayers(flow: Flow): string[][] {
  const ids = flow.nodes.map((n) => n.id);
  const out = new Map(ids.map((id) => [id, [] as string[]]));
  for (const e of flow.edges) if (e.from !== e.to) out.get(e.from)!.push(e.to);
  const into = new Map(ids.map((id) => [id, [] as string[]]));
  const seen = new Map<string, 'open' | 'done'>();
  const visit = (id: string): void => {
    seen.set(id, 'open');
    for (const to of out.get(id)!) {
      if (seen.get(to) === 'open') continue;
      into.get(to)!.push(id);
      if (!seen.has(to)) visit(to);
    }
    seen.set(id, 'done');
  };
  for (const id of ids) if (!seen.has(id)) visit(id);
  const rows = new Map<string, number>();
  const rowOf = (id: string): number => {
    let row = rows.get(id);
    if (row === undefined) {
      row = Math.max(-1, ...into.get(id)!.map(rowOf)) + 1;
      rows.set(id, row);
    }
    return row;
  };
  const layers: string[][] = [];
  for (const id of ids) (layers[rowOf(id)] ??= []).push(id);
  const place = new Map<string, number>();
  for (const layer of layers) {
    const pull = (id: string) => {
      const from = into.get(id)!.map((p) => place.get(p)!);
      return from.length ? from.reduce((a, b) => a + b, 0) / from.length : 0;
    };
    // Array.prototype.sort is stable, so boxes alike keep the agent's order
    layer.sort((a, b) => pull(a) - pull(b)).forEach((id, i) => place.set(id, i));
  }
  return layers;
}

// A change on the map of the whole change: the steps that claim it, in the walkthrough's order, and the stops that open
// it, the first of them its first entry's, or when no step claims it, its own in the changes no step claims
export interface MapChange {
  steps: string[];
  keys: string[];
  lines?: Span;
  added: number;
  deleted: number;
}

export interface MapFile {
  path: string;
  changes: MapChange[];
}

// Every change outside generated and lock files, which need no step, by file in the reading order
export function changeMap(steps: Step[], files: ChangedFile[], hunks: Map<string, Hunk[]>): MapFile[] {
  const keys = steps.map(stopKeys);
  const named = steps.map((s) => s.code.map((ref) => changedFileOf(ref.file, files)));
  return orderFiles(
    files.filter((f) => !f.generated),
    readingRank(steps),
  ).flatMap((file) => {
    const list = hunks.get(file.path) ?? [];
    const changes = list.map((h): MapChange => {
      const by: string[] = [];
      const opens: string[] = [];
      steps.forEach((step, i) =>
        step.code.forEach((ref, k) => {
          if (named[i][k] !== file || !claims(ref, h)) return;
          if (!by.includes(step.id)) by.push(step.id);
          opens.push(keys[i][k]);
        }),
      );
      const lines = hunkSpan(h);
      return { steps: by, keys: opens.length ? opens : [hunkKey(file.path, list, h)], ...(lines ? { lines } : {}), added: h.added, deleted: h.deleted };
    });
    return changes.length ? [{ path: file.path, changes }] : [];
  });
}
