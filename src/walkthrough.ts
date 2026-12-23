import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { orderFiles } from './fileTree';
import { ChangedFile, Hunk, git } from './git';
import { CodeRef, FlowNode, ReviewData, Span, Step, Thread, hasControlCharacter } from './model';

// Lines to read in a step beyond which it is a large one
const LARGE = 400;

// What the review offers for its walkthrough: the prompt (none), nothing for branch names a shell would act on, which
// the instructions have the agent type into git commands (unsafeNames), nothing for one it can't read, or its steps
export type WalkthroughState = 'none' | 'unsafeNames' | 'unreadable' | 'steps';

export function walkthroughState(data: ReviewData): WalkthroughState {
  const w = data.walkthrough;
  if (w === 'unreadable') return 'unreadable';
  if (w && (w.steps.length || w.unreadable)) return 'steps';
  return unsafeNames(data) ? 'unsafeNames' : 'none';
}

export function unsafeNames(data: Pick<ReviewData, 'base' | 'target'>): boolean {
  return [data.base, data.target].some((name) => name !== null && !/^[A-Za-z0-9._/-]+$/.test(name));
}

export function steps(data: ReviewData): Step[] {
  return data.walkthrough && data.walkthrough !== 'unreadable' ? data.walkthrough.steps : [];
}

// Where a file comes in the reading order: by first appearance in steps that aren't mechanical, then files in no step,
// files only in mechanical steps, and generated files
export function readingRank(steps: Step[]): (file: { path: string; oldPath?: string; generated?: boolean }) => number {
  const order = new Map<string, number>();
  const mechanical = new Set<string>();
  for (const step of steps) {
    for (const ref of step.code) {
      if (step.mechanical) mechanical.add(ref.file);
      else if (!order.has(ref.file)) order.set(ref.file, order.size);
    }
  }
  // An agent may name a renamed file by its old path
  const named = (file: { path: string; oldPath?: string }, names: { has(p: string): boolean }) => names.has(file.path) || (!!file.oldPath && names.has(file.oldPath));
  return (file) =>
    file.generated
      ? order.size + 2
      : (order.get(file.path) ?? (file.oldPath !== undefined ? order.get(file.oldPath) : undefined) ?? (named(file, mechanical) ? order.size + 1 : order.size));
}

// Changed files no step names, apart from lock and generated files, which need no step
export function notInWalkthrough<T extends { path: string; oldPath?: string; generated?: boolean }>(steps: Step[], files: T[]): T[] {
  const named = new Set(steps.flatMap((s) => s.code.map((c) => c.file)));
  return files.filter((f) => !f.generated && !named.has(f.path) && !(f.oldPath && named.has(f.oldPath)));
}

// The changes no step claims, by file in the reading order, with their lines in files a step names; without hunks, the
// changed files no step names
export function uncoveredChanges(steps: Step[], files: ChangedFile[], covered: Coverage | undefined): { file: string; lines: Span[] }[] {
  const unnamed = new Set(notInWalkthrough(steps, files).map((f) => f.path));
  if (!covered) return orderFiles(files.filter((f) => unnamed.has(f.path)), readingRank(steps)).map((f) => ({ file: f.path, lines: [] }));
  return covered.uncovered.map(({ file, hunks }) => ({ file: file.path, lines: unnamed.has(file.path) ? [] : hunks.flatMap((h) => hunkSpan(h) ?? []) }));
}

export type EntryFlag = 'context' | 'generated' | 'not found';

// What Prereview can say about an entry: in a generated file, in an unchanged file (context), or in no file at all.
// `present` holds the unchanged files that are there.
export function entryFlag(ref: CodeRef, files: { path: string; oldPath?: string; generated?: boolean }[], present: Set<string>): EntryFlag | undefined {
  const changed = changedFileOf(ref.file, files);
  if (changed) return changed.generated ? 'generated' : undefined;
  return present.has(ref.file) ? 'context' : 'not found';
}

// Which of these paths are files in the version under review: on disk in a checkout, else at the commit. A folder isn't one.
export async function existingFiles(root: string, target: { dir?: string; ref?: string }, paths: string[]): Promise<Set<string>> {
  const asked = [...new Set(paths)].filter((p) => !hasControlCharacter(p));
  const found = new Set<string>();
  if (target.dir) {
    for (const p of asked) {
      if (await fs.stat(path.join(target.dir, p)).then((s) => s.isFile(), () => false)) found.add(p);
    }
  } else if (target.ref && asked.length) {
    const out = await git(root, ['cat-file', '--batch-check'], asked.map((p) => `${target.ref}:${p}\n`).join('')).catch(() => '');
    out.split('\n').forEach((line, i) => {
      if (i < asked.length && /^[0-9a-f]+ blob \d+$/.test(line)) found.add(asked[i]);
    });
  }
  return found;
}

// The changed file a path names: by its path, or the one it was renamed from
export function changedFileOf<T extends { path: string; oldPath?: string }>(file: string, files: T[]): T | undefined {
  return files.find((f) => f.path === file) ?? files.find((f) => f.oldPath === file);
}

// The changed files a step names, in the order of its entries
export function stepFiles<T extends { path: string; oldPath?: string }>(step: Step, files: T[]): T[] {
  return [...new Set(step.code.map((c) => changedFileOf(c.file, files)).filter((f): f is T => !!f))];
}

// Whether an entry claims a hunk of its file: a bare path all of them, lines the hunks they overlap on the new side
// and a deletion right above or below them, and any entry a hunk without lines
export function claims(ref: CodeRef, hunk: Hunk): boolean {
  if (ref.startLine === undefined || hunk.added + hunk.deleted === 0) return true;
  const end = ref.endLine ?? ref.startLine;
  return hunk.added ? ref.startLine < hunk.start + hunk.added && end >= hunk.start : ref.startLine <= hunk.start + 1 && end >= hunk.start;
}

// The lines a hunk covers on the new side, a deletion's the line above it, or none for a hunk without lines
export function hunkSpan(hunk: Hunk): Span | undefined {
  if (hunk.added + hunk.deleted === 0) return undefined;
  const start = Math.max(hunk.start, 1);
  return { start, end: hunk.added ? hunk.start + hunk.added - 1 : start };
}

// A hunk a step claims, with the first of its entries claiming it
export interface Claim {
  file: string;
  entry: number;
  hunk: Hunk;
}

export interface StepCoverage {
  // How many hunks each entry claims, and the hunks the step claims, each with the first of its entries claiming it
  claims: number[];
  claimed: Claim[];
  // The lines of the hunks the step claims
  added: number;
  deleted: number;
  large: boolean;
  // The hunks it claims that Prereview checked, as only mechanical steps claim them
  checks: (Claim & { check: HunkCheck })[];
  // Its hunks that make the same edit, and the others, once enough do
  same?: SameEdit;
  // Its hunks with lines that look moved
  moved: (Claim & { move: MoveCheck })[];
}

export interface Coverage {
  steps: StepCoverage[];
  // Hunks no step claims, by file in the reading order
  uncovered: { file: ChangedFile; hunks: Hunk[] }[];
  // How Prereview checked each hunk only mechanical steps claim, by hunk, and the worst of them by file
  checks: Map<Hunk, HunkCheck>;
  checked: Map<string, CheckResult>;
  // The hunks with lines that look moved, and by file, whether all its changes look only moved
  moves: Map<Hunk, MoveCheck>;
  moved: Map<string, boolean>;
  // Changed lines to read, and in generated and lock files, each hunk counted once
  read: number;
  generated: number;
}

// Which hunks each step claims, and which no step does. Generated and lock files need no step. Prereview also checks the
// hunks only mechanical steps claim.
export function coverage(steps: Step[], files: ChangedFile[], hunks: Map<string, Hunk[]>): Coverage {
  // Hunks a step that isn't mechanical claims, and the others with the mechanical steps that claim them
  const read = new Set<Hunk>();
  const mechanical = new Map<Hunk, { file: ChangedFile; steps: Step[] }>();
  const lines = (list: Hunk[]) => list.reduce((n, h) => n + h.added + h.deleted, 0);
  const mine = steps.map((step) => {
    const found = new Map<Hunk, { file: ChangedFile; entry: number }>();
    const counts = step.code.map((ref, entry) => {
      const file = changedFileOf(ref.file, files);
      const claimed = file && !file.generated ? (hunks.get(file.path) ?? []).filter((h) => claims(ref, h)) : [];
      for (const h of claimed) {
        if (!found.has(h)) found.set(h, { file: file!, entry });
        if (!step.mechanical) read.add(h);
        else {
          const by = mechanical.get(h) ?? { file: file!, steps: [] };
          if (!by.steps.includes(step)) by.steps.push(step);
          mechanical.set(h, by);
        }
      }
      return claimed.length;
    });
    return { counts, found };
  });
  const checks = new Map<Hunk, HunkCheck>();
  const checked = new Map<string, CheckResult>();
  for (const [h, { file, steps: by }] of mechanical) {
    if (read.has(h)) continue;
    const check = checkHunk(file, h, by.flatMap((s) => Object.entries(s.renames ?? {})));
    checks.set(h, check);
    if (checked.get(file.path) !== "can't tell") checked.set(file.path, check.result);
  }
  const of = (generated: boolean) => files.filter((f) => !!f.generated === generated).flatMap((f) => hunks.get(f.path) ?? []);
  const moved = moves(files, hunks);
  const movedFiles = new Map<string, boolean>();
  for (const f of files) {
    const list = (hunks.get(f.path) ?? []).filter((h) => h.added + h.deleted > 0);
    if (list.some((h) => moved.has(h))) movedFiles.set(f.path, list.every((h) => moved.get(h)?.only));
  }
  return {
    steps: mine.map(({ counts, found }) => {
      const added = [...found.keys()].reduce((n, h) => n + h.added, 0);
      const deleted = [...found.keys()].reduce((n, h) => n + h.deleted, 0);
      const claimed = [...found].map(([hunk, { file, entry }]): Claim => ({ file: file.path, entry, hunk }));
      return {
        claims: counts,
        claimed,
        added,
        deleted,
        large: added + deleted > LARGE,
        checks: claimed.flatMap((c) => (checks.has(c.hunk) ? [{ ...c, check: checks.get(c.hunk)! }] : [])),
        same: sameEdit(claimed),
        moved: claimed.flatMap((c) => (moved.has(c.hunk) ? [{ ...c, move: moved.get(c.hunk)! }] : [])),
      };
    }),
    uncovered: orderFiles(files, readingRank(steps))
      .filter((f) => !f.generated)
      .map((file) => ({ file, hunks: (hunks.get(file.path) ?? []).filter((h) => !read.has(h) && !mechanical.has(h)) }))
      .filter((u) => u.hunks.length),
    checks,
    checked,
    moves: moved,
    moved: movedFiles,
    read: lines(of(false)),
    generated: lines(of(true)),
  };
}

// How many of a step's hunks need to make the same edit for Prereview to say so
const SAME_EDIT = 3;

// A step's hunks that make the same edit, and those that differ
export interface SameEdit {
  edit: Claim[];
  differ: Claim[];
}

// The most hunks with lines of a step that remove and add the same lines, apart from indentation, as a hint once at
// least SAME_EDIT do and they outnumber the others
export function sameEdit(claimed: Claim[]): SameEdit | undefined {
  const withLines = claimed.filter((c) => c.hunk.lines);
  const groups = new Map<string, Claim[]>();
  for (const c of withLines) {
    const { removed, added } = c.hunk.lines!;
    // Blank lines alone aren't an edit worth naming
    if (![...removed, ...added].some((line) => line.trim())) continue;
    const key = JSON.stringify([removed.map((line) => line.trim()), added.map((line) => line.trim())]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(c);
  }
  const edit = [...groups.values()].reduce<Claim[]>((most, list) => (list.length > most.length ? list : most), []);
  const differ = withLines.filter((c) => !edit.includes(c));
  return edit.length >= SAME_EDIT && edit.length > differ.length ? { edit, differ } : undefined;
}

// The labels of a stop's hunks in its step's same edit
export function sameEditLabels(same: SameEdit, hunks: Hunk[]): string[] {
  const n = same.edit.length;
  return [
    ...(hunks.some((h) => same.edit.some((c) => c.hunk === h)) ? [`The same edit as ${n - 1} other changes in this step`] : []),
    ...same.differ.filter((c) => hunks.includes(c.hunk)).map((c) => `Not the same edit as ${n} other changes in this step (line ${hunkSpan(c.hunk)!.start})`),
  ];
}

// How many lines in a row, after trimming, a change shares with another for them to look moved, and of them, how many
// need a letter, digit or underscore, so a run of braces doesn't
const MOVED = 3;
const WORDY = 2;

// A hunk some of whose lines match lines another hunk removes or adds, as a hint that code was moved: where its added
// lines look moved from and its removed lines to, at the first line there, and whether every line of it that isn't
// blank does
export interface MoveCheck {
  only: boolean;
  from: string[];
  to: { file: string; line: number }[];
}

// Moves found in the hunks of these files, as the tour and hints work out the coverage again and again
const knownMoves = new WeakMap<Map<string, Hunk[]>, { files: string; moves: Map<Hunk, MoveCheck> }>();

// The hunks of files that aren't generated whose lines, MOVED or more in a row and apart from indentation, match lines
// another hunk removes or adds. Within a hunk, as when code is indented into a block, that isn't a move.
export function moves(files: ChangedFile[], hunks: Map<string, Hunk[]>): Map<Hunk, MoveCheck> {
  // Refreshes give new file objects, so the files are compared by what moves depend on
  const signature = files.map((f) => `${f.generated ? '!' : ''}${f.path}`).join('\n');
  const known = knownMoves.get(hunks);
  if (known?.files === signature) return known.moves;
  const changes = files.filter((f) => !f.generated).flatMap((f) => (hunks.get(f.path) ?? []).filter((h) => h.lines).map((hunk) => ({ file: f.path, hunk })));
  // Each run of MOVED lines, by its trimmed text, where it starts
  const runs = (lines: string[]) => {
    const trimmed = lines.map((line) => line.trim());
    return trimmed.slice(0, Math.max(trimmed.length - MOVED + 1, 0)).flatMap((_, i) => {
      const run = trimmed.slice(i, i + MOVED);
      return run.filter((line) => /\w/.test(line)).length >= WORDY ? [{ i, key: JSON.stringify(run) }] : [];
    });
  };
  const removed = new Map<string, { at: number; i: number }[]>();
  changes.forEach(({ hunk }, at) => {
    for (const { i, key } of runs(hunk.lines!.removed)) {
      if (!removed.has(key)) removed.set(key, []);
      removed.get(key)!.push({ at, i });
    }
  });
  const adds = changes.map(({ hunk }) => new Set(runs(hunk.lines!.added).map((r) => r.key)));
  const marks = changes.map(({ hunk }) => ({ removed: hunk.lines!.removed.map(() => false), added: hunk.lines!.added.map(() => false), from: new Set<string>(), to: new Map<string, number>() }));
  changes.forEach(({ file, hunk }, at) => {
    const ours = hunk.lines!.added.map((line) => line.trim());
    for (const { i, key } of runs(hunk.lines!.added)) {
      // A run inside a block already matched needs no matching again, which keeps a long moved block linear
      if (marks[at].added[i]) continue;
      const sources = removed.get(key) ?? [];
      // Lines a change removes and adds back, as when it indents them, are still in place, so a copy isn't a move
      const source = sources.find((r) => !adds[r.at].has(key));
      if (!source || sources.some((r) => r.at === at)) continue;
      // The lines around the run that also match, such as closing braces
      const gone = changes[source.at].hunk.lines!.removed.map((line) => line.trim());
      let back = 0;
      while (i - back > 0 && source.i - back > 0 && ours[i - back - 1] === gone[source.i - back - 1]) back++;
      let length = MOVED;
      while (i + length < ours.length && source.i + length < gone.length && ours[i + length] === gone[source.i + length]) length++;
      const theirs = marks[source.at];
      for (let k = -back; k < length; k++) {
        marks[at].added[i + k] = true;
        theirs.removed[source.i + k] = true;
      }
      marks[at].from.add(changes[source.at].file);
      if (!theirs.to.has(file)) theirs.to.set(file, hunk.start + i - back);
    }
  });
  const result = new Map<Hunk, MoveCheck>();
  changes.forEach(({ hunk }, at) => {
    const { removed: gone, added, from, to } = marks[at];
    if (!from.size && !to.size) return;
    const blankOr = (lines: string[], moved: boolean[]) => lines.every((line, i) => moved[i] || !line.trim());
    result.set(hunk, { only: blankOr(hunk.lines!.removed, gone) && blankOr(hunk.lines!.added, added), from: [...from], to: [...to].map(([file, line]) => ({ file, line })) });
  });
  knownMoves.set(hunks, { files: signature, moves: result });
  return result;
}

// A move as Prereview labels it in Markdown, with the line of the hunk when not all of it looks moved
export function moveLabel({ only, from, to }: MoveCheck, line?: number): string {
  const where = [from.length ? `from ${from.map((f) => `\`${f}\``).join(', ')}` : '', to.length ? `to ${to.map((t) => `\`${t.file}:${t.line}\``).join(', ')}` : ''].filter(Boolean).join(' and ');
  return only ? `Looks moved ${where}` : `Not only moved${line ? ` (line ${line})` : ''}: some of it looks moved ${where}`;
}

// What Prereview makes of a hunk only mechanical steps claim, as a hint, never a confirmation
export type CheckResult = 'looks mechanical' | "can't tell";

export interface HunkCheck {
  result: CheckResult;
  reason: string;
  // Whether the step's card shows it as a diff, as one to read
  diff?: true;
}

// A check as Prereview labels it in Markdown, with the line of the hunk when it's one to read
export function checkLabel({ result, reason }: HunkCheck, line?: number): string {
  return result === 'looks mechanical' ? `Looks like ${reason}` : `Can't tell${line ? ` (line ${line})` : ''}: ${reason}`;
}

// Modes of a symlink and a submodule, whose text is a path or a commit
const LINKS = /^(?:120000|160000)$/;
// File types where indentation has a meaning
const INDENTED = /(?:\.(?:pyi?|ya?ml|md|markdown|rst|mk|coffee|sass|pug|haml|slim|nim|fsx?|hs|elm)|(?:^|\/)(?:GNUm|[Mm])akefile)$/;
// What a step can rename: a name, but not a literal, whose change isn't a rename
const NAME = /^(?!(?:true|false|null|undefined|nil|None|True|False)$)[A-Za-z_$][\w$]*$/;

// Compares the lines a hunk removes with those it adds as text: whether they are the same with the declared renames made
// and whitespace aside. That says nothing about what the code does, so the label names the renames for the reviewer to
// judge, and a change inside quotes, which can be a key or what users see, is one to read.
export function checkHunk(file: ChangedFile, hunk: Hunk, renames: [string, string][]): HunkCheck {
  const not = (reason: string, diff?: true): HunkCheck => ({ result: "can't tell", reason, ...(diff && { diff }) });
  if (hunk.mode) return not('a changed mode');
  if (LINKS.test(file.mode ?? '')) return not('a symlink or submodule');
  if (file.oldPath !== file.path) return not('a moved file, whose name or place can change what runs');
  if (!hunk.lines) return not('no lines to compare');
  const { removed, added } = hunk.lines;
  if (!removed.length || !added.length) return not(`only ${added.length ? 'added' : 'removed'} lines, possibly moved code`);
  const names = new Map(renames.filter((pair) => pair.every((name) => NAME.test(name))));
  const applied = new Set<string>();
  const rename = (word: string) => {
    if (!names.has(word)) return word;
    applied.add(`\`${word}\` → \`${names.get(word)}\``);
    return names.get(word)!;
  };
  const renamed = removed.map((line) => line.replace(/[\w$]+/g, rename));
  const text = (lines: string[]) => lines.join('\n').split(/[ \t\r\n]+/).filter(Boolean).join(' ');
  if (text(renamed) !== text(added)) return renames.length ? not('more than the declared renames', true) : not('different code');
  if (renamed.length !== added.length || renamed.some((line, i) => text([line]) !== text([added[i]]))) return not('changed line breaks');
  const quoted = (line: string) => line.match(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g)?.join() ?? '';
  if (removed.some((line, i) => quoted(line) !== quoted(added[i]))) return not('a change inside quotes', true);
  const indent = (line: string) => /^\s*/.exec(line)![0];
  if (INDENTED.test(file.path) && removed.some((line, i) => indent(line) !== indent(added[i]))) return not('indentation, which has a meaning in this type of file');
  const spaced = renamed.some((line, i) => line !== added[i]);
  // Lines that are the same differ in the line break at the end of the file
  if (!applied.size) return spaced ? { result: 'looks mechanical', reason: 'only whitespace' } : not('changed line breaks');
  return { result: 'looks mechanical', reason: `only ${spaced ? 'whitespace and ' : ''}the declared renames: ${[...applied].join(', ')}` };
}

// What a hand-off keeps of a step, to tell later whether the agent rewrote it and whether code under it changed: what
// it said, its entries as written, and where they were, in which version of each file it names. It is carried forward
// to later hand-offs while the step says and points at the same, taking where its entries are and the versions again
// each time, so they are followed one round at a time, and keeping the versions from when the agent described it, the
// files where code under its entries changed in earlier rounds and the entries whose lines were all gone.
export interface StepRecord {
  hash: string;
  title: string;
  written: string;
  lines: (Span | null)[];
  blobs: Record<string, string>;
  described: Record<string, string>;
  stale: string[];
  lost: number[];
}

// As kept in the hand-off record: a hand-off before entries were followed kept only what the step said and its title
export type SavedRecord = StepRecord | Pick<StepRecord, 'hash' | 'title'>;

// A record to follow and check a step's entries from, which an older one isn't until the next hand-off replaces it
export function followedRecord(record: SavedRecord | undefined): StepRecord | undefined {
  return record && 'stale' in record ? record : undefined;
}

// A step's meaning: what it says and which files, without its id or the line numbers, which only place it. Its
// pictures and recorded values count only when it has them, so the steps of a walkthrough without them mean what they
// meant before.
export function stepHash(step: Step): string {
  const { title, untitled, body, attention, mechanical, renames, code, recorded, flow, table, sequence } = step;
  const boxes = (list: FlowNode[]) => list.map((n) => [n.id, n.label, n.code?.file, n.change]);
  const extras = {
    ...(recorded ? { recorded: recorded.file } : {}),
    ...(flow ? { flow: typeof flow === 'object' ? [boxes(flow.nodes), flow.edges.map((e) => [e.from, e.to, e.label, e.change]), flow.cases] : flow } : {}),
    ...(table
      ? { table: typeof table === 'object' ? [table.columns, table.rows.map((r) => [r.cells.map((c) => c.code?.file ?? c.text), r.verdict, r.test?.file, r.note])] : table }
      : {}),
    ...(sequence
      ? { sequence: typeof sequence === 'object' ? [boxes(sequence.participants), sequence.messages.map((m) => [m.from, m.to, m.label, m.code?.file, m.event]), sequence.cases] : sequence }
      : {}),
  };
  // A title Prereview filled in changes with the step's place, so it doesn't count
  return createHash('sha1')
    .update(
      JSON.stringify([
        untitled ? '' : title,
        body,
        attention,
        mechanical,
        renames,
        code.map((c) => (c.values ? [c.file, c.note, c.values] : [c.file, c.note])),
        ...(Object.keys(extras).length ? [extras] : []),
      ]),
    )
    .digest('hex');
}

// A step's entries as the agent wrote them, files and lines, to tell when it changes them
export function writtenEntries(step: Step): string {
  return JSON.stringify(step.code.map((c) => [c.file, c.written?.start ?? c.startLine, c.written?.end ?? c.endLine]));
}

// Where a step's entries are, null for a whole file
export function entryLines(step: Step): (Span | null)[] {
  return step.code.map((c) => (c.startLine === undefined ? null : { start: c.startLine, end: c.endLine ?? c.startLine }));
}

export type StepChange = { kind: 'stale'; files: string[] } | { kind: 'rewritten' };

// How a step changed since its record: the agent rewrote it, or it is stale, as code under its entries changed, in
// the files `changed` holds, while it said the same as then
export function stepChange(step: Step, record: SavedRecord | undefined, changed: string[]): StepChange | undefined {
  if (!record) return undefined;
  if (record.hash !== stepHash(step)) return { kind: 'rewritten' };
  return changed.length ? { kind: 'stale', files: changed } : undefined;
}

// The request that asks the agent to check the steps that may no longer match their code, and names the changes no
// step explains, as `path:start-end` mentions
export function fixRequest(stale: string[], uncovered: string[]): string | undefined {
  const quote = (text: string) => `\`${text}\``;
  const list = (items: string[], word: string) => (items.length === 1 ? items[0] : `${items.slice(0, -1).join(', ')} ${word} ${items[items.length - 1]}`);
  const parts = [
    stale.length === 1
      ? `Please check whether step ${quote(stale[0])} still matches its code, change it only if it doesn't, and say in your reply whether you did.`
      : stale.length
        ? `Please check whether steps ${list(stale.map(quote), 'and')} still match their code, change a step only if it doesn't, and say which in your reply.`
        : '',
    uncovered.length ? `No step explains ${list(uncovered.map(quote), 'or')}; add each to the step it belongs to, or to a new one.` : '',
  ];
  return parts.filter(Boolean).join(' ') || undefined;
}

// Whether a thread is about a step: left on it, or on lines that overlap one of its entries
export function threadInStep(step: Step, thread: Thread, span: Span | undefined, files: { path: string; oldPath?: string }[]): boolean {
  if (thread.step === step.id) return true;
  if (!thread.file) return false;
  return step.code.some(
    (c) =>
      (changedFileOf(c.file, files)?.path ?? c.file) === thread.file &&
      // Lines on the base side are only within an entry that names the whole file
      (c.startLine === undefined || (thread.side !== 'base' && (!span || (span.start <= (c.endLine ?? c.startLine) && span.end >= c.startLine)))),
  );
}

export interface FileInSteps {
  // The numbers of the steps that name the file
  steps: number[];
  label?: string;
  // The note of the first step naming the file
  note?: string;
  // Whether its changes look moved, as a hint
  moved?: 'looks moved' | 'not only moved';
  // Each step's entries for the file, with their lines and notes
  entries: string[];
}

// How Changed Files labels a file only mechanical steps name, by what Prereview made of its changes
const MECHANICAL: Record<CheckResult, string> = { 'looks mechanical': 'mechanical, looks like it', "can't tell": 'mechanical' };

// What Changed Files says about each file in a walkthrough: the steps naming it, and whether all its changes are in one
// of them, with what Prereview made of the changes as hints, once their coverage is known.
export function filesInSteps(steps: Step[], files: ChangedFile[], covered?: Coverage): Map<string, FileInSteps> {
  const found = new Map<string, FileInSteps>();
  if (!steps.length) return found;
  const uncovered = covered && new Set(covered.uncovered.map((u) => u.file.path));
  const { checked, moved } = covered ?? {};
  // Each entry's file is looked up once, so a step naming thousands of files stays fast
  const byPath = new Map<string, ChangedFile>();
  const byOldPath = new Map<string, ChangedFile>();
  for (const f of files) {
    if (!byPath.has(f.path)) byPath.set(f.path, f);
    if (f.oldPath !== undefined && !byOldPath.has(f.oldPath)) byOldPath.set(f.oldPath, f);
  }
  const byFile = new Map<ChangedFile, { step: Step; number: number; refs: CodeRef[] }[]>();
  steps.forEach((step, i) => {
    for (const c of step.code) {
      const file = byPath.get(c.file) ?? byOldPath.get(c.file);
      if (!file) continue;
      const list = byFile.get(file) ?? [];
      const last = list[list.length - 1];
      if (last?.number === i + 1) last.refs.push(c);
      else list.push({ step, number: i + 1, refs: [c] });
      byFile.set(file, list);
    }
  });
  for (const file of files) {
    const named = byFile.get(file) ?? [];
    const label = file.generated
      ? undefined
      : !named.length
        ? 'not in the walkthrough'
        : uncovered?.has(file.path)
          ? 'partly not in the walkthrough'
          : named.every((s) => s.step.mechanical)
            ? MECHANICAL[checked?.get(file.path) ?? "can't tell"]
            : undefined;
    found.set(file.path, {
      steps: named.map((s) => s.number),
      label,
      note: named.flatMap((s) => s.refs).find((c) => c.note)?.note,
      ...(moved?.has(file.path) && { moved: moved.get(file.path) ? 'looks moved' : 'not only moved' }),
      entries: named.flatMap((s) =>
        s.refs.map((c) => {
          const lines = c.startLine === undefined ? '' : c.startLine === c.endLine ? `, line ${c.startLine}` : `, lines ${c.startLine}–${c.endLine}`;
          return `Step ${s.number} · ${s.step.title}${lines}${c.note ? `: ${c.note}` : ''}`;
        }),
      ),
    });
  }
  return found;
}

// What the reviewer marked of a step: what it said then, the version of each changed file it named, and where its
// entries were. While the step says the same, each hand-off takes the versions and where the entries are again, so
// they are followed one round at a time, keeping the versions as marked and the files where code under its entries
// changed in earlier rounds.
export interface StepMark {
  hash: string;
  blobs: Record<string, string>;
  lines?: (Span | null)[];
  marked?: Record<string, string>;
  changed?: string[];
}

export type StepState = 'reviewed' | 'changed' | 'unreviewed';

// A step is reviewed when every changed file it names is viewed, or when its mark still matches: the agent didn't
// rewrite it and no code under its entries `changed` since. A mark that no longer matches is a step changed since reviewed.
export function stepState<T extends { path: string }>(
  step: Step,
  files: T[],
  mark: StepMark | undefined,
  changed: (file: T) => boolean,
  viewed: (file: T) => boolean,
): StepState {
  if (files.length && files.every(viewed)) return 'reviewed';
  if (!mark) return 'unreviewed';
  return mark.hash === stepHash(step) && !files.some(changed) ? 'reviewed' : 'changed';
}

// The changed files every step naming them is reviewed for, whose every hunk such a step claims or the tour visited
export function completedFiles(
  steps: Step[],
  reviewed: (step: Step) => boolean,
  files: ChangedFile[],
  hunks: Map<string, Hunk[]>,
  visited: (file: string, hunk: Hunk) => boolean,
): ChangedFile[] {
  // Each entry's file is looked up once and each step asked about once, so a step naming thousands of files stays fast
  const refs = new Map(files.map((file): [ChangedFile, CodeRef[]] => [file, []]));
  const waiting = new Set<ChangedFile>();
  for (const step of steps) {
    let done: boolean | undefined;
    for (const ref of step.code) {
      const file = changedFileOf(ref.file, files);
      if (!file) continue;
      refs.get(file)!.push(ref);
      if (!(done ??= reviewed(step))) waiting.add(file);
    }
  }
  return files.filter(
    (file) => !file.generated && !waiting.has(file) && (hunks.get(file.path) ?? []).every((h) => refs.get(file)!.some((ref) => claims(ref, h)) || visited(file.path, h)),
  );
}

// One stop of the tour: an entry of a step, or a change no step claims
export interface Stop {
  key: string;
  // The step's id, or none for a change no step claims
  step?: string;
  entry?: number;
  file: string;
  // The lines the stop is about, or none for the whole file
  lines?: Span;
  // The line its note goes on, 0 for above the first line, and the line the cursor goes to
  note: number;
  line: number;
  // Whether it shows what changed since the step was reviewed
  since?: boolean;
  whitespace?: boolean;
  // For an entry of a mechanical step, the labels of what Prereview made of the changes it claims
  hints?: string[];
}

export interface TourStep {
  // The step, or none for the changes no step claims
  step?: Step;
  number?: number;
  stops: Stop[];
  reviewed: boolean;
}

// A step's stops are keyed by their entry's file, lines as written and note, and which of the step's entries alike it
// is, so a visit stays with its entry when the agent rewrites the step or its code moves
export function stopKeys(step: Step): string[] {
  const seen = new Map<string, number>();
  return step.code.map((c) => {
    const entry = JSON.stringify([c.file, c.written?.start ?? c.startLine, c.written?.end ?? c.endLine, c.note]);
    const same = seen.get(entry) ?? 0;
    seen.set(entry, same + 1);
    return JSON.stringify({ step: step.id, entry, same });
  });
}

// Whether a key is one of the step's stops, also one from before the agent rewrote its entry
export function isStopOf(step: Step, key: string): boolean {
  return JSON.parse(key).step === step.id;
}

// Where the tour's current stop is: by its key, or once the agent rewrote its entry, by its step and entry
export function currentStop(plan: TourStep[], at: { stop?: string; step?: string; entry?: number }): { step: TourStep; i: number; index: number } | undefined {
  const find = (match: (stop: Stop) => boolean) => {
    for (const [i, step] of plan.entries()) {
      const index = step.stops.findIndex(match);
      if (index >= 0) return { step, i, index };
    }
    return undefined;
  };
  return find((s) => s.key === at.stop) ?? (at.step === undefined ? undefined : find((s) => s.step === at.step && s.entry === at.entry));
}

// Changes no step claims are keyed by their path, their content and which of the file's hunks with that content they
// are, so one that only moves stays visited
export function hunkKey(file: string, hunks: Hunk[], hunk: Hunk): string {
  const same = hunks.filter((h) => h.id === hunk.id).indexOf(hunk);
  return JSON.stringify([file, hunk.id ?? `${hunk.start},${hunk.added},${hunk.deleted}`, same]);
}

// Where a note goes for code at these lines with these hunks: on the line above the first changed line, or for a pure
// deletion, the line it follows; for no changed lines, above the code's first line, or on line 1 for a whole file
export function notePlace(lines: { startLine?: number }, hunks: Hunk[]): { note: number; line: number } {
  let best: { note: number; line: number } | undefined;
  for (const h of hunks) {
    if (!h.added && !h.deleted) continue;
    const line = h.added ? Math.max(h.start, lines.startLine ?? h.start) : Math.max(h.start, 1);
    const place = { note: h.added ? line - 1 : h.start, line };
    if (!best || place.note < best.note) best = place;
  }
  if (best) return best;
  return lines.startLine === undefined ? { note: 1, line: 1 } : { note: lines.startLine - 1, line: Math.max(lines.startLine, 1) };
}

export interface TourContext {
  // The unchanged files there are, for entries that point at them for context
  present: Set<string>;
  visited: Set<string>;
  reviewed(step: Step): boolean;
  // The files a step names that changed since it was reviewed, once its mark no longer matches
  since(step: Step): string[] | undefined;
  // What Prereview made of the steps' hunks, once known
  covered?: Coverage;
}

// The tour: the steps that aren't mechanical, then the changes no step claims, then the mechanical steps. A step's
// stops are its entries, or once it changed since reviewed, those in the files that changed. Stops carry the labels
// of what Prereview made of their changes: in a mechanical step whether they look mechanical, whether they make the
// step's same edit, and whether they look moved.
export function tourSteps(steps: Step[], files: ChangedFile[], hunks: Map<string, Hunk[]> | undefined, context: TourContext): TourStep[] {
  const { covered } = context;
  const entries = steps.map((step, i): TourStep => {
    const same = covered?.steps[i]?.same;
    const since = context.since(step);
    const keys = stopKeys(step);
    const stops = step.code.flatMap((ref, k): Stop[] => {
      const file = changedFileOf(ref.file, files);
      if (!file && !context.present.has(ref.file)) return [];
      if (since?.length && !(file && since.includes(file.path))) return [];
      const claimed = file && !file.generated ? (hunks?.get(file.path) ?? []).filter((h) => claims(ref, h)) : [];
      const place = file?.status === 'D' ? { note: 0, line: 1 } : notePlace(ref, claimed);
      const lines = ref.startLine === undefined ? undefined : { start: ref.startLine, end: ref.endLine ?? ref.startLine };
      const whitespace = (claimed.length > 0 && claimed.every((h) => h.whitespace)) || undefined;
      const checked = step.mechanical ? claimed.filter((h) => covered?.checks.has(h)) : [];
      const labels = [
        ...checked.map((h) => checkLabel(covered!.checks.get(h)!, hunkSpan(h)?.start)),
        ...(same ? sameEditLabels(same, claimed) : []),
        ...moveLabels(claimed, covered),
      ];
      const hints = labels.length ? [...new Set(labels)] : undefined;
      return [{ key: keys[k], step: step.id, entry: k, file: file?.path ?? ref.file, lines, ...place, since: !!since?.length || undefined, whitespace, hints }];
    });
    return { step, number: i + 1, stops, reviewed: context.reviewed(step) };
  });
  const stops = uncoveredStops(steps, files, hunks, covered);
  const rest = stops.length ? [{ stops, reviewed: stops.every((s) => context.visited.has(s.key)) }] : [];
  return [...entries.filter((t) => !t.step!.mechanical), ...rest, ...entries.filter((t) => t.step!.mechanical)];
}

export interface Hint {
  file: string;
  line: number;
  text: string;
}

// One-line hints in review diffs, on the first changed line of each entry, naming its step and note, and of each change
// no step claims, except where the tour's `current` step shows its notes: a step's id, or null for the changes no step
// claims. Hints on one line are joined.
// `shown` holds the places, as hintPlace gives them, where the tour shows a note instead
export function walkthroughHints(steps: Step[], files: ChangedFile[], hunks: Map<string, Hunk[]> | undefined, shown = new Set<string>(), covered?: Coverage): Hint[] {
  if (!steps.length) return [];
  const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
  const plan = tourSteps(steps, files, hunks, { present: new Set(), visited: new Set(), reviewed: () => false, since: () => undefined, covered });
  const found = new Map<string, { file: string; line: number; texts: Set<string> }>();
  for (const t of plan) {
    for (const stop of t.stops) {
      const key = hintPlace(stop);
      if (shown.has(key)) continue;
      const note = t.step?.code[stop.entry!].note;
      const hint = found.get(key) ?? { file: stop.file, line: stop.line, texts: new Set<string>() };
      hint.texts.add(t.step ? `Step ${t.number}${t.step.untitled ? '' : ` · ${oneLine(t.step.title)}`}${note ? `: ${oneLine(note)}` : ''}` : 'Not in the walkthrough');
      found.set(key, hint);
    }
  }
  return [...found.values()].map(({ file, line, texts }) => ({ file, line, text: [...texts].join('; ') }));
}

// A stop's place for a hint: its file and line
export function hintPlace(stop: { file: string; line: number }): string {
  return JSON.stringify([stop.file, stop.line]);
}

// The tour's stops for the changes no step claims: one per hunk, or without hunks, one per file no step names. With
// what Prereview made of the hunks, they carry whether they look moved.
export function uncoveredStops(steps: Step[], files: ChangedFile[], hunks: Map<string, Hunk[]> | undefined, covered?: Coverage): Stop[] {
  const uncovered = hunks
    ? (covered ?? coverage(steps, files, hunks)).uncovered
    : notInWalkthrough(steps, files).map((file) => ({ file, hunks: [{ start: 1, added: file.added ?? 0, deleted: file.deleted ?? 0 } as Hunk] }));
  return uncovered.flatMap(({ file, hunks: unclaimed }) =>
    unclaimed.map((h): Stop => {
      const place = file.status === 'D' ? { note: 0, line: 1 } : notePlace({}, [h]);
      const hints = moveLabels([h], covered);
      return { key: hunkKey(file.path, hunks?.get(file.path) ?? unclaimed, h), file: file.path, lines: hunkSpan(h), ...place, whitespace: h.whitespace, ...(hints.length && { hints }) };
    }),
  );
}

// The labels of these hunks that look moved
function moveLabels(hunks: Hunk[], covered: Coverage | undefined): string[] {
  return hunks.flatMap((h) => {
    const move = covered?.moves.get(h);
    return move ? [moveLabel(move, hunkSpan(h)?.start)] : [];
  });
}
