import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { orderFiles } from './fileTree';
import { ChangedFile, Hunk, git, grepLines, hasWord, mapLimit } from './git';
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

// Which hunks each step claims, and which no step does. Generated and lock files need no step. With what checking
// takes, Prereview also checks the hunks only mechanical steps claim.
export function coverage(steps: Step[], files: ChangedFile[], hunks: Map<string, Hunk[]>, checking?: Checking): Coverage {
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
  if (checking) {
    // A rename is checked only where git finds its names as needed, no step declares it differently, and the step's own
    // hunks rename a declaration of it, so it can't rename what the repository doesn't declare, such as Math.floor
    const { renamable, texts } = checking;
    const conflicts = conflicting(steps.filter((s) => s.mechanical));
    const declaring = new Map(steps.map((s, i) => [s, s.mechanical ? declaredRenames(s, mine[i].found, checking) : new Map<string, Set<string>>()]));
    for (const [h, { file, steps: by }] of mechanical) {
      if (read.has(h)) continue;
      const applied = new Map<string, string>();
      const declaredIn = new Map<string, Set<string>>();
      const unchecked = new Set<string>();
      for (const s of by) {
        for (const [from, to] of Object.entries(s.renames ?? {})) {
          const key = renameKey(from, to);
          const files = declaring.get(s)!.get(key);
          if (renameable(from, to) && renamable.has(key) && !conflicts.has(key) && files) {
            applied.set(from, to);
            declaredIn.set(from, new Set([...(declaredIn.get(from) ?? []), ...files]));
          } else unchecked.add(from);
        }
      }
      checks.set(h, checkHunk(file, h, applied, [...unchecked].filter((from) => !applied.has(from)), texts.get(file.path), declaredIn));
    }
  }
  const checked = new Map<string, CheckResult>();
  for (const [h, check] of checks) {
    const file = mechanical.get(h)!.file.path;
    const known = checked.get(file);
    if (!known || WORST.indexOf(check.result) > WORST.indexOf(known)) checked.set(file, check.result);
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

// What Prereview makes of a hunk only mechanical steps claim, as a hint, never a confirmation: it looks mechanical, or
// Prereview can't tell; only a rename inside a string disproves the claim.
export type CheckResult = 'looks mechanical' | "can't tell" | 'disproved';

const WORST: CheckResult[] = ['looks mechanical', "can't tell", 'disproved'];

export interface HunkCheck {
  result: CheckResult;
  reason: string;
  // Whether the step's card shows it as a diff: a disproved one, or one with more than the declared renames
  diff?: true;
}

// A check as Prereview labels it, with the line of the hunk when it's one to read
export function checkLabel({ result, reason }: HunkCheck, line?: number): string {
  if (result === 'looks mechanical') return `Looks like ${reason}`;
  return `${result === 'disproved' ? 'Disproved' : "Can't tell"}${line ? ` (line ${line})` : ''}: ${reason}`;
}

// File types where whitespace outside literals and comments never matters: C-family, Java, C#, Go, Rust, JavaScript,
// TypeScript and JSON; not JSX, whose element text is output, nor CSS, where whitespace after a backslash is part of a
// name, nor .m, which is MATLAB as well as Objective-C
const FREE_WHITESPACE = /\.(c|h|cc|cpp|cxx|hh|hpp|hxx|mm|java|cs|go|rs|js|mjs|cjs|ts|mts|cts|json)$/i;
// C-family files, where a backslash at the end of a line joins it to the next
const C_FAMILY = /\.(c|h|cc|cpp|cxx|hh|hpp|hxx|mm)$/i;

// How Prereview reads a file type's literals and comments: JavaScript's, with templates, the code in their ${…} and
// regular expressions; those of C, C++, Objective-C++, Java, Go and JSON; C#'s; Python's; Rust's; CSS's; or none in
// prose. It can't read other file types, nor .m files, which can be MATLAB.
type Syntax = 'js' | 'c' | 'cs' | 'py' | 'rust' | 'css' | 'prose';

function syntaxOf(file: string): Syntax | undefined {
  if (/\.(js|mjs|cjs|jsx|ts|mts|cts|tsx)$/i.test(file)) return 'js';
  if (/\.(c|h|cc|cpp|cxx|hh|hpp|hxx|mm|java|go|json)$/i.test(file)) return 'c';
  if (/\.cs$/i.test(file)) return 'cs';
  if (/\.pyi?$/i.test(file)) return 'py';
  if (/\.rs$/i.test(file)) return 'rust';
  if (/\.css$/i.test(file)) return 'css';
  return /\.(md|markdown|txt|rst|adoc)$/i.test(file) ? 'prose' : undefined;
}

// Files whose text can be what users see, as element text, and a JavaScript file's JSX
const MARKUP = /\.(jsx|tsx|html?|vue|svelte|xml|xhtml|astro)$/i;
const JSX = /<\/?[A-Za-z][\w.:-]*(?:\s|\/?>|$)|<\/?>/m;

type Kind = 'code' | 'literal' | 'comment';
interface Part {
  text: string;
  kind: Kind;
}

// A line of a file and, where Prereview can tell, its code, literals and comments, and its code with each literal's
// characters as quotes and each comment's as spaces
interface Line {
  text: string;
  parts?: Part[];
  code?: string;
}

// The two versions of a file as Prereview reads them, to check the hunks of mechanical steps
export interface FileText {
  syntax?: Syntax;
  // Whether its text can be what users see, as element text is
  markup: boolean;
  old: Line[];
  new: Line[];
}

export function fileText(file: string, before: string, after: string): FileText {
  // Java reads \u escapes before anything else, so \u0022 is a quote, and a .ts file that starts with < is a Qt
  // translation file, which is XML
  const misread = (text: string) => (/\.java$/i.test(file) && text.includes('\\u')) || (/\.ts$/i.test(file) && /^\s*</.test(text));
  const syntax = misread(before) || misread(after) ? undefined : syntaxOf(file);
  const markup = MARKUP.test(file) || (/\.(js|mjs|cjs)$/i.test(file) && (JSX.test(before) || JSX.test(after)));
  const read = (text: string) => (syntax ? scan(text, syntax, markup) : lines(text).map((t) => ({ text: t })));
  return { syntax, markup, old: read(before), new: read(after) };
}

const lines = (text: string) => text.split('\n').map((t) => t.replace(/\r$/, ''));

// Where a line ends: in a literal or comment, with what ends it, whether a backslash escapes, whether it goes on past
// a line, whether it is a regular expression, whether its {…} hold code Prereview doesn't read, as in Python's f-strings,
// and how deep Rust's block comments nest; or in code. `braces` holds, for each template literal whose ${…} the scan
// is in, the braces open there.
interface Within {
  kind: 'literal' | 'comment';
  end: string;
  escapes?: boolean;
  lines?: boolean;
  regex?: boolean;
  holes?: boolean;
  depth?: number;
}
interface State {
  within?: Within;
  braces: number[];
}

// A way to read a line, from where the line before ended, and whether it has code Prereview doesn't read
interface Reading {
  parts: Part[];
  end: State;
  unsure: boolean;
}

// Each line of a file with its code, literals and comments, read from the start of the file, so a line inside a
// multi-line string is known to be one. Where a slash can start a regular expression or be a division, both readings
// are followed, and a line is known only when they agree on it. Prereview knows no line of a file it can't read
// through, that ends inside a literal or comment, or that has literals it doesn't read, such as C++'s raw strings.
function scan(text: string, syntax: Syntax, markup: boolean): Line[] {
  const all = lines(text);
  const known = (line: string, parts: Part[]): Line => ({ text: line, parts, code: masked(parts) });
  if (syntax === 'prose') return all.map((line) => known(line, line ? [{ text: line, kind: 'code' }] : []));
  const unknown = () => all.map((line) => ({ text: line }));
  // A carriage return without a line feed, and in JavaScript U+2028 and U+2029, end a line where git doesn't
  if (/\r(?!\n|$)/.test(text) || (syntax === 'js' && /[\u2028\u2029]/.test(text))) return unknown();
  let states: State[] = [{ braces: [] }];
  const found: Line[] = [];
  for (const [n, line] of all.entries()) {
    // A script's #! line
    if (n === 0 && syntax === 'js' && line.startsWith('#!')) {
      found.push(known(line, [{ text: line, kind: 'comment' }]));
      continue;
    }
    const readings: Reading[] = [];
    for (const state of states) {
      const read = readLine(line, state, syntax, markup);
      if (!read) return unknown();
      readings.push(...read);
    }
    const ends = new Map(readings.map((r) => [JSON.stringify(r.end), r.end]));
    if (!readings.length || ends.size > 8) return unknown();
    const parts = JSON.stringify(readings[0].parts);
    found.push(readings.every((r) => !r.unsure && JSON.stringify(r.parts) === parts) ? known(line, readings[0].parts) : { text: line });
    states = [...ends.values()];
  }
  // A file that ends inside a literal or comment was misread
  return states.some((s) => !s.within && !s.braces.length) ? found : unknown();
}

// A line's code, with each literal's characters as quotes and each comment's as spaces, so positions stay
function masked(parts: Part[]): string {
  return parts.map((p) => (p.kind === 'code' ? p.text : (p.kind === 'literal' ? '"' : ' ').repeat(p.text.length))).join('');
}

// What can come before a regular expression literal in JavaScript, where a slash isn't a division
// After an operator or a spread, a / starts a regular expression, except after the postfix ++ and --
const BEFORE_REGEX = /(?:[(,=:[!&|?{};*%<>~^]|\.\.\.|(?<!\+)\+|(?<!-)-|=>|(?<![\w$.])(?:return|typeof|case|throw|yield|await|void|delete|in|of|else|do|new|instanceof|default|extends))$/;
// Where a / can start a regular expression or be a division: after a closing bracket, after a / that can be a division
// or end a regular expression, and after TypeScript's postfix !
const EITHER = /(?:[)\]}/]|[\w$)\]}]\s*!)$/;
const TEMPLATE: Within = { kind: 'literal', end: '`', escapes: true, lines: true };
const REGEX: Within = { kind: 'literal', end: '/', escapes: true, regex: true };
// A Rust character literal, which a lifetime such as 'a isn't
const RUST_CHAR = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]{1,6}\}|.)|[^\\'])'/u;

// The ways to read a line from where the line before ended: none if no way works, or undefined for a line with
// literals Prereview doesn't read. A heuristic: in markup a single quote between two letters or digits is an
// apostrophe, as in JSX text, and in C one after a digit separates digits.
function readLine(line: string, from: State, syntax: Syntax, markup: boolean): Reading[] | undefined {
  const readings: Reading[] = [];
  let unread = false;
  let runs = 0;
  const run = (state: State, at: number, start: number, done: Part[], unsure: boolean): void => {
    if (++runs > 64) unread = true;
    if (unread) return;
    let within = state.within;
    const braces = [...state.braces];
    const parts = [...done];
    // In a regular expression's character class, where a slash doesn't end it
    let inClass = false;
    const cut = (end: number) => {
      if (end > start) parts.push({ text: line.slice(start, end), kind: within?.kind ?? 'code' });
      start = end;
    };
    const open = (i: number, next: Within) => {
      cut(i);
      within = next;
    };
    let i = at;
    for (; i < line.length; i++) {
      const c = line[i];
      // What comes before, as far as the scan needs it
      const before = () => line.slice(Math.max(0, i - 256), i);
      if (within?.kind === 'comment') {
        if (within.depth !== undefined && line.startsWith('/*', i)) {
          within = { ...within, depth: within.depth + 1 };
          i++;
        } else if (line.startsWith(within.end, i)) {
          i += within.end.length - 1;
          if (within.depth) within = { ...within, depth: within.depth - 1 };
          else {
            cut(i + 1);
            within = undefined;
          }
        }
      } else if (within) {
        if (c === '\\' && within.escapes) i++;
        else if (inClass) inClass = c !== ']';
        else if (within.regex && c === '[') inClass = true;
        else if (syntax === 'js' && within.end === '`' && line.startsWith('${', i)) {
          i++;
          cut(i + 1);
          within = undefined;
          braces.push(0);
        } else if (line.startsWith(within.end, i)) {
          i += within.end.length - 1;
          cut(i + 1);
          within = undefined;
        } else if (within.holes && c === '{') unsure = true;
      } else if ((syntax === 'py' && c === '#') || (syntax !== 'py' && syntax !== 'css' && line.startsWith('//', i))) {
        cut(i);
        parts.push({ text: line.slice(i), kind: 'comment' });
        start = i = line.length;
      } else if (syntax !== 'py' && line.startsWith('/*', i)) {
        open(i, { kind: 'comment', end: '*/', ...(syntax === 'rust' && { depth: 0 }) });
        i++;
      } else if (syntax === 'js') {
        if (c === '/') {
          // The code before it on the line, without comments
          const prev = (parts.flatMap((p) => (p.kind === 'comment' ? [] : [p.text])).join('') + line.slice(start, i)).trimEnd();
          // After a closing bracket, a slash or a !, at the start of a line or after only comments, it can be either;
          // right after < in markup it closes a tag
          if (!prev || EITHER.test(prev)) {
            cut(i);
            run({ within: REGEX, braces }, i + 1, i, parts, unsure);
          } else if (BEFORE_REGEX.test(prev) && !(markup && line[i - 1] === '<')) open(i, REGEX);
        } else if (c === '"' || (c === "'" && !(markup && /\w/.test(line[i - 1] ?? '') && /\w/.test(line[i + 1] ?? '')))) {
          open(i, { kind: 'literal', end: c, escapes: true });
        } else if (c === '`') {
          open(i, TEMPLATE);
        } else if (braces.length && c === '{') {
          braces[braces.length - 1]++;
        } else if (braces.length && c === '}' && braces[braces.length - 1]-- === 0) {
          braces.pop();
          open(i, TEMPLATE);
        }
      } else if (syntax === 'c' || syntax === 'cs') {
        if (c === '"') {
          // Java's text blocks, C++'s raw strings and C#'s verbatim and raw strings
          if (line.startsWith('"""', i) || /(?:^|[^\w$])(?:u8|[uUL])?R$/.test(before()) || (syntax === 'cs' && /@\$?$/.test(before()))) unread = true;
          // C#'s interpolated strings can hold quotes in their {…}
          else open(i, { kind: 'literal', end: '"', escapes: true, holes: syntax === 'cs' && before().endsWith('$') });
        } else if (c === "'" && !(syntax === 'c' && /\d/.test(line[i - 1] ?? '') && /\w/.test(line[i + 1] ?? ''))) {
          open(i, { kind: 'literal', end: "'", escapes: true });
        } else if (c === '`' && syntax === 'c') {
          // Go's raw strings
          open(i, { kind: 'literal', end: '`', lines: true });
        }
      } else if (syntax === 'py') {
        if (c === '"' || c === "'") {
          const triple = line.startsWith(c.repeat(3), i);
          const prefix = /(?:^|[^\w])([A-Za-z]{1,2})$/.exec(before())?.[1] ?? '';
          open(i, { kind: 'literal', end: triple ? c.repeat(3) : c, escapes: true, lines: triple, holes: /[fFtT]/.test(prefix) });
          if (triple) i += 2;
        }
      } else if (syntax === 'rust') {
        if (c === '"') {
          const raw = /(?:^|[^\w])[bc]?r(#*)$/.exec(before());
          open(i, raw ? { kind: 'literal', end: '"' + raw[1], lines: true } : { kind: 'literal', end: '"', escapes: true, lines: true });
        } else if (c === "'") {
          const char = RUST_CHAR.exec(line.slice(i));
          if (char) {
            cut(i);
            parts.push({ text: char[0], kind: 'literal' });
            i += char[0].length - 1;
            start = i + 1;
          }
        }
      } else if (syntax === 'css' && (c === '"' || c === "'")) {
        open(i, { kind: 'literal', end: c, escapes: true });
      }
    }
    // A string or regular expression that doesn't end on its line, unless a backslash carries a string on
    if (within?.kind === 'literal' && !within.lines && (within.regex || i <= line.length)) return;
    cut(line.length);
    readings.push({ parts, end: { within, braces }, unsure });
  };
  run(from, 0, 0, [], false);
  return unread ? undefined : readings;
}

// A hunk's line as the whole file reads it, or none where Prereview can't tell or the file doesn't hold it there
function partsAt(lines: Line[] | undefined, index: number, text: string): Part[] | undefined {
  const line = lines?.[index];
  if (!line?.parts || line.text !== text.replace(/\r$/, '')) return undefined;
  if (!text.endsWith('\r')) return line.parts;
  const last = line.parts[line.parts.length - 1];
  return last ? [...line.parts.slice(0, -1), { ...last, text: last.text + '\r' }] : [{ text: '\r', kind: 'code' }];
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const KEYWORDS = new Set(
  (
    'abstract and as assert async await break case catch class const continue def default defer del delete do elif else enum except export ' +
    'extends false False final finally fn for from func go goto if impl implements import in instanceof interface is lambda let loop match mod ' +
    'mut namespace new nil None not null or package pass private protected pub public raise return self Self static struct super switch this ' +
    'throw throws true True try type typeof undefined union unsafe use using var void where while with yield NaN Infinity'
  ).split(' '),
);
// Names code finds by their spelling, so renaming one changes what runs: JavaScript's protocol, lifecycle and route
// names, Java's and Go's interface methods, Rust's trait methods, C++'s names found by argument-dependent lookup,
// Python's dunder names, framework hooks, and tests. The list can't be complete.
const MAGIC = new Set(
  (
    'toJSON toString toLocaleString valueOf then catch finally constructor prototype length name Symbol iterator asyncIterator ' +
    'render componentDidMount componentDidUpdate componentWillUnmount shouldComponentUpdate getDerivedStateFromProps getSnapshotBeforeUpdate ' +
    'componentDidCatch getServerSideProps getStaticProps getStaticPaths getInitialProps generateMetadata generateStaticParams loader action ' +
    'middleware handler config GET POST PUT PATCH DELETE HEAD OPTIONS connectedCallback disconnectedCallback attributeChangedCallback ' +
    'observedAttributes setup data mounted created computed methods watch props emits ngOnInit ngOnDestroy ngOnChanges get set has apply ' +
    'next equals hashCode compareTo clone finalize close run call main init String Error Format GoString MarshalJSON UnmarshalJSON MarshalText ' +
    'UnmarshalText MarshalYAML UnmarshalYAML Scan Value ServeHTTP Read Write Close Len Less Swap Unwrap Is As fmt from into drop deref eq ne ' +
    'cmp partial_cmp hash new setUp tearDown setUpClass tearDownClass setup_method teardown_method upgrade downgrade load handle ' +
    'handleError handleFetch meta links headers ErrorBoundary HydrateFallback clientLoader clientAction shouldRevalidate generateViewport ' +
    'createPages sourceNodes post_fork pre_fork when_ready on_starting load_tests create_app make_app application lambda_handler begin end ' +
    'cbegin cend rbegin rend swap size to_json from_json serialize save hash_value to_string'
  ).split(' '),
);
const MAGIC_PATTERN = /^(?:__\w*__$|[Tt]est|Benchmark|Example|Fuzz|pytest_|on[A-Z])/;
// Files a framework or tool finds by their path and then calls or reads by name what they declare: pytest's conftest.py,
// config files run as Python, Gatsby's API files, SvelteKit's routes and hooks, Next.js's special files, and migrations
const CONVENTION =
  /(?:^|\/)(?:conftest\.py|[^/]*\.conf\.py|gatsby-[^/]*|\+[^/]*|hooks(?:\.server|\.client)?\.[cm]?[jt]s|(?:page|layout|route|template|default|loading|error|global-error|not-found|middleware|instrumentation)\.[cm]?[jt]sx?)$|(?:^|\/)migrations\//;
// Globals and built-ins of the languages Prereview reads, which a name can shadow or replace: JavaScript's and the
// browser's and Node's globals, with the window's on… handlers, Python's built-ins, Go's predeclared names and common
// C library functions
const GLOBALS = new Set(
  (
    'globalThis eval isFinite isNaN parseFloat parseInt decodeURI decodeURIComponent encodeURI encodeURIComponent escape unescape Object ' +
    'Function Boolean Symbol Error AggregateError EvalError RangeError ReferenceError SyntaxError TypeError URIError Number BigInt Math ' +
    'Date String RegExp Array Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array Float16Array ' +
    'Float32Array Float64Array BigInt64Array BigUint64Array Map Set WeakMap WeakSet WeakRef FinalizationRegistry ArrayBuffer ' +
    'SharedArrayBuffer DataView Atomics JSON Promise Reflect Proxy Intl Iterator window self document location history navigator screen ' +
    'status open closed opener parent top frames frameElement origin alert confirm prompt print stop focus blur fetch event external ' +
    'performance crypto console localStorage sessionStorage indexedDB caches setTimeout clearTimeout setInterval clearInterval ' +
    'requestAnimationFrame cancelAnimationFrame requestIdleCallback cancelIdleCallback queueMicrotask structuredClone atob btoa ' +
    'postMessage scroll scrollTo scrollBy scrollX scrollY pageXOffset pageYOffset innerWidth innerHeight outerWidth outerHeight screenX ' +
    'screenY screenLeft screenTop devicePixelRatio getComputedStyle getSelection matchMedia moveTo moveBy resizeTo resizeBy find ' +
    'customElements visualViewport isSecureContext crossOriginIsolated reportError toolbar menubar statusbar scrollbars personalbar ' +
    'locationbar trustedTypes speechSynthesis clientInformation URL URLSearchParams Blob File FileReader FormData Headers Request ' +
    'Response Event CustomEvent EventTarget AbortController AbortSignal WebSocket Worker XMLHttpRequest Image Audio Option Node Element ' +
    'Text Comment Document Window Location History Navigator Storage TextEncoder TextDecoder MutationObserver IntersectionObserver ' +
    'ResizeObserver Notification BroadcastChannel MessageChannel require module exports process Buffer global __dirname __filename ' +
    'setImmediate clearImmediate abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex ' +
    'copyright credits delattr dict dir divmod enumerate exec exit filter float format frozenset getattr globals hasattr help hex id ' +
    'input int isinstance issubclass iter len license list locals map max memoryview min object oct ord pow property quit range repr ' +
    'reversed round slice sorted staticmethod str sum tuple vars zip BaseException BaseExceptionGroup Exception ExceptionGroup ' +
    'GeneratorExit KeyboardInterrupt SystemExit StopIteration StopAsyncIteration ArithmeticError FloatingPointError OverflowError ' +
    'ZeroDivisionError AssertionError AttributeError BufferError EOFError ImportError ModuleNotFoundError LookupError IndexError KeyError ' +
    'MemoryError NameError UnboundLocalError OSError BlockingIOError ChildProcessError ConnectionError BrokenPipeError ' +
    'ConnectionAbortedError ConnectionRefusedError ConnectionResetError FileExistsError FileNotFoundError InterruptedError ' +
    'IsADirectoryError NotADirectoryError PermissionError ProcessLookupError TimeoutError RuntimeError NotImplementedError RecursionError ' +
    'IndentationError TabError SystemError ValueError UnicodeError UnicodeDecodeError UnicodeEncodeError UnicodeTranslateError Warning ' +
    'DeprecationWarning PendingDeprecationWarning RuntimeWarning SyntaxWarning UserWarning FutureWarning ImportWarning UnicodeWarning ' +
    'BytesWarning ResourceWarning EncodingWarning EnvironmentError IOError Ellipsis NotImplemented bool byte comparable complex64 ' +
    'complex128 error float32 float64 string int8 int16 int32 int64 rune uint uint8 uint16 uint32 uint64 uintptr iota append cap clear copy ' +
    'imag make panic println real recover abort atexit atof atoi atol bsearch calloc free getenv setenv labs malloc qsort rand realloc ' +
    'srand system strtol strtod strtoul printf fprintf sprintf snprintf scanf fscanf sscanf puts fputs gets fgets putchar getchar fopen ' +
    'fclose fread fwrite fseek ftell fflush rewind remove rename tmpfile perror memcpy memmove memset memcmp memchr strcpy strncpy strcat ' +
    'strncat strcmp strncmp strlen strchr strrchr strstr strtok strdup strerror time clock difftime mktime localtime gmtime strftime ' +
    'ctime asctime read write lseek unlink link fork execv execvp execl pipe dup dup2 kill signal raise sleep usleep getpid select poll ' +
    'socket bind listen accept connect send recv index rindex errno assert isalpha isdigit isspace isupper islower toupper tolower sin ' +
    'cos tan sqrt exp log floor ceil fabs stat fstat mkdir rmdir chdir getcwd access chmod wait waitpid environ sync pause'
  ).split(' '),
);

// Whether a declared rename can be applied as words in code: both names identifiers, not keywords, literals, globals or
// names code finds by their spelling, and not told apart by case alone, by the case of their first letter or by their
// leading underscores, which can carry meaning, as Go exports a name that starts with a capital and Python's import *
// skips one that starts with _
export function renameable(from: string, to: string): boolean {
  return (
    from.toLowerCase() !== to.toLowerCase() &&
    /^[A-Z]/.test(from) === /^[A-Z]/.test(to) &&
    /^_*/.exec(from)![0] === /^_*/.exec(to)![0] &&
    [from, to].every(
      (name) => IDENTIFIER.test(name) && !KEYWORDS.has(name) && !MAGIC.has(name) && !MAGIC_PATTERN.test(name) && !GLOBALS.has(name) && !/^on[a-z]+$/.test(name),
    )
  );
}

export function renameKey(from: string, to: string): string {
  return JSON.stringify([from, to]);
}

// What checking the mechanical steps takes: the changed files they name, whose hunks keep their lines, and the
// renames they declare that are identifiers
export function mechanicalNeeds(steps: Step[], files: ChangedFile[]): { files: string[]; renames: [string, string][] } {
  const named = steps.filter((s) => s.mechanical);
  const paths = named.flatMap((s) => s.code.flatMap((c) => changedFileOf(c.file, files)?.path ?? []));
  const renames = new Map(named.flatMap((s) => Object.entries(s.renames ?? {})).map(([from, to]) => [renameKey(from, to), [from, to] as [string, string]]));
  return { files: [...new Set(paths)].sort(), renames: [...renames.values()].filter(([from, to]) => renameable(from, to)) };
}

// The renames Prereview can check: the new name isn't in the base, so call sites can't have switched to a function it
// had, and the old name isn't in the new version, so they can't have switched to one added beside it. Each line of the
// new version with the new name is an added line that is a removed line of its hunk with the renames applied, each
// removed line used once, so nothing else, such as a second declaration added beside it, binds the new name. `hunks`
// holds the lines of every file's hunks.
export async function checkableRenames(
  root: string,
  base: string,
  target: { ref?: string; dir?: string },
  renames: [string, string][],
  hunks: Map<string, Hunk[]>,
): Promise<Set<string>> {
  const fresh = await mapLimit(renames, 8, async ([from, to]) => !(await hasWord(root, base, { ref: base }, to)) && !(await hasWord(root, base, target, from)));
  const found = renames.filter((_, i) => fresh[i]);
  if (!found.length) return new Set();
  const names = new Map(found);
  const rename = (line: string) => line.replace(wordsOf([...names.keys()]), (name) => names.get(name)!);
  const bound = await mapLimit(found, 8, async ([, to]) => {
    const lines = await grepLines(root, base, target, ['-w', '-F', '-e', to]);
    const used = new Map<Hunk, Set<number>>();
    return !!lines?.every((m) => {
      const h = hunks.get(m.file)?.find((h) => m.line >= h.start && m.line < h.start + h.added);
      if (!h?.lines || h.lines.added[m.line - h.start] !== m.text) return false;
      const taken = used.get(h) ?? new Set<number>();
      used.set(h, taken);
      const j = h.lines.removed.findIndex((line, j) => !taken.has(j) && same(tokens([rename(line)]), tokens([m.text])));
      return j >= 0 && !!taken.add(j);
    });
  });
  return new Set(found.filter((_, i) => bound[i]).map(([from, to]) => renameKey(from, to)));
}

// The renames whose old name the base uses other than to call, declare or import it, outside Markdown and plain text,
// so that code can read the name of what it names, as `f.name`, `f.__name__`, a decorator and a registry do; also
// where git can't tell
export async function valueRenames(root: string, base: string, renames: [string, string][]): Promise<Set<string>> {
  const used = await mapLimit(renames, 8, async ([from]) => {
    const lines = await grepLines(root, base, { ref: base }, ['-w', '-F', '-e', from]);
    return !lines || lines.some((m) => syntaxOf(m.file) !== 'prose' && !IMPORT.test(m.text) && [...m.text.matchAll(wordsOf([from]))].some((w) => {
      const before = m.text.slice(0, w.index);
      const after = m.text.slice(w.index! + from.length);
      return !/^\s*\(/.test(after) && !(/(?:^|[^\w$.])(?:const|let|var)\s+$/.test(before) && /^\s*[=:]/.test(after));
    }));
  });
  return new Set(renames.filter((_, i) => used[i]).map(([from, to]) => renameKey(from, to)));
}

// Code that reaches names by their spelling: Python's getattr, globals, vars, dir, __dict__, sys.modules and frames;
// C's __func__, dlsym, and macros that paste tokens or stringify; and JavaScript's namespace imports, export *, dynamic
// imports, require, eval, and global objects indexed by a computed name
const PY_REFLECTION =
  '(^|[^[:alnum:]_.])(getattr|hasattr|setattr|delattr|globals|vars|dir|locals|eval|exec)[[:space:]]*\\(|__import__|import_module|__dict__|getmembers|sys\\.modules|_getframe|currentframe|co_name|funcName|__qualname__|inspect\\.stack';
const C_REFLECTION = '__func__|__FUNCTION__|__PRETTY_FUNCTION__|source_location|dlsym|GetProcAddress|##|#[[:space:]]*define[[:space:]]+[A-Za-z_][A-Za-z0-9_]*\\(.*(#|\\\\[[:space:]]*$)';
const JS_REFLECTION =
  '(^|[^[:alnum:]_$.])(import[[:space:]]*\\*|export[[:space:]]*\\*|import[[:space:]]*\\(|require[[:space:]]*\\(|eval[[:space:]]*\\(|Function[[:space:]]*\\(|(window|globalThis|self|global)[[:space:]]*\\[)';
const C_PATHS = ['*.c', '*.h', '*.cc', '*.cpp', '*.cxx', '*.hh', '*.hpp', '*.hxx', '*.mm', '*.inc'];
const JS_PATHS = ['*.js', '*.jsx', '*.ts', '*.tsx', '*.mjs', '*.cjs', '*.mts', '*.cts', '*.vue', '*.svelte', '*.astro', '*.html'];

// What in the new version reaches names by their spelling, as declaredRenames reads it: 'py' for any Python file that
// does, 'c' for any C-family file, and for JavaScript 'js:<name>' for each module it names by the last part of its
// path, or 'js:*' for one it can't tell; all of them where git can't tell
export async function reflection(root: string, base: string, target: { ref?: string; dir?: string }): Promise<Set<string>> {
  const grep = (pattern: string, paths: string[]) => grepLines(root, base, target, ['-E', '-e', pattern], paths);
  const [py, c, js] = await Promise.all([grep(PY_REFLECTION, ['*.py']), grep(C_REFLECTION, C_PATHS), grep(JS_REFLECTION, JS_PATHS)]);
  const found = new Set<string>();
  if (py?.length !== 0) found.add('py');
  if (c?.length !== 0) found.add('c');
  for (const name of js ? js.flatMap((m) => modulesOf(m.text)) : ['*']) found.add(`js:${name}`);
  return found;
}

// The modules a line of JavaScript reaches the names of, by the last part of their path, or '*' for one it can't tell
function modulesOf(line: string): string[] {
  if (/(?:^|[^\w$.])(?:eval\s*\(|Function\s*\(|(?:window|globalThis|self|global)\s*\[)/.test(line)) return ['*'];
  const found: string[] = [];
  const using = /(?:^|[^\w$.])(?:import\s*\*\s*as\s+[\w$]+\s+from|export\s*\*(?:\s*as\s+[\w$]+)?\s*from|import\s*\(|require\s*\()\s*(?:(['"])([^'"\\]*)\1)?/g;
  for (const m of line.matchAll(using)) {
    const name = m[2]?.split('/').pop()?.replace(/\.[cm]?[jt]sx?$/, '');
    if (!name || name === '.' || name === '..') return ['*'];
    found.push(name);
  }
  return found.length ? found : ['*'];
}

// The renames that steps declare differently: one old name to two new ones, or two old names to one new one
function conflicting(steps: Step[]): Set<string> {
  const declared = steps.flatMap((s) => Object.entries(s.renames ?? {}));
  const targets = (side: 0 | 1, name: string) => new Set(declared.filter((r) => r[side] === name).map((r) => r[1 - side])).size;
  return new Set(declared.filter(([from, to]) => targets(0, from) > 1 || targets(1, to) > 1).map(([from, to]) => renameKey(from, to)));
}

// Words that declare the name after them, in the languages Prereview reads
const DECLARING = 'function\\*?|class|const|let|var|def|func|fn|type|interface|struct|enum|trait|union|namespace|module|mod|record|static';
// Words that can't come before a function or method being declared
const NOT_TYPES = new Set(
  'return await yield typeof delete new throw else do case in of instanceof default not and or is print echo go defer assert raise del lambda with if while for switch goto sizeof from import as'.split(
    ' ',
  ),
);

// What a line's code declares a name as: a value, as a variable or constant is; a function, whose name code can read,
// as `f.name` and `__name__` do, also as JavaScript's anonymous function or arrow takes the name of the variable it is
// assigned to; or a type that compiles away, TypeScript's interface or type alias. A function of C, C++, Java or C#
// counts, which a method's line also matches, with its body on the line, its type on the line before or its parameters
// going on to the next. Nothing for a class, struct, enum, module or another language's type, whose name code can read
// as `constructor.name`, `repr` and `%T` do, nor for one defined elsewhere, as `declare`, `extern`, a prototype and a
// forward declaration declare it.
type Declared = 'value' | 'function' | 'type';
function declares(code: string, name: string, syntax: Syntax, file: string): Declared | undefined {
  const n = escapeRegExp(name);
  if (/(?:^|[^\w$.])(?:declare|extern)(?![\w$])/.test(code)) return undefined;
  const declared = new RegExp(`(?:^|[^\\w$.])(${DECLARING})\\s+(?:mut\\s+)?${n}(?![\\w$])|^\\s*#\\s*define\\s+${n}(?![\\w$])`).exec(code);
  if (declared) {
    const word = declared[1] ?? 'define';
    if (/^(?:const|let|var|static|define)$/.test(word)) {
      // What is assigned, if the line assigns it
      const value = /^\s*=(?!=)(.*)$/.exec(code.slice(declared.index + declared[0].length))?.[1].trim();
      if (syntax !== 'js' || (value && !/^(?:async\b|function\b|class\b|\(|<|[\w$]+\s*=>)/.test(value))) return 'value';
      return value && /^class\b/.test(value) ? undefined : 'function';
    }
    if (word === 'type' || word === 'interface') return syntax === 'js' && /\.[cm]?tsx?$/i.test(file) ? 'type' : undefined;
    // A function or module that ends in ; without a body, as `function f(): void;` and `mod m;` do
    if (/;\s*$/.test(code) && !code.includes('{')) return undefined;
    return /^(?:function\*?|def|func|fn)$/.test(word) ? 'function' : undefined;
  }
  const m = new RegExp(
    `^\\s*((?:[\\w$<>\\[\\].?*&:]+\\s+)*)\\*?${n}\\s*(?:<[^<>()]*>)?\\s*\\([^()]*(?:\\([^()]*\\)[^()]*)*(?:\\)\\s*(?:(?::|->|throws\\b|const\\b|override\\b|noexcept\\b)[^;{}=]*)?(\\{.*\\}|[{;]?)|,)\\s*$`,
  ).exec(code);
  if (!m || m[2] === ';' || (m[2]?.length > 1 && !balanced(m[2]))) return undefined;
  const words = m[1].split(/\s+/).filter(Boolean);
  if (words.some((w) => NOT_TYPES.has(w) || !/^[A-Za-z_$]/.test(w))) return undefined;
  // Without a type or modifier before it, and in JavaScript, where `void f()` is a call, only one with its body is one
  return m[2]?.startsWith('{') || (words.length > 0 && syntax !== 'js') ? 'function' : undefined;
}

// Whether each { in code is closed, and only after it opened
function balanced(code: string): boolean {
  let depth = 0;
  for (const c of code) {
    depth += c === '{' ? 1 : c === '}' ? -1 : 0;
    if (depth < 0) return false;
  }
  return depth === 0;
}

// The renames a step's own hunks rename a declaration of, with the files they do it in, in code Prereview reads: a
// removed line declares the old name and an added line the new one, each where renaming it could be checked. Type
// declaration files, .d.ts and .pyi, declare what is defined elsewhere, and a symlink's text is a path. A rename is
// left out where code can find what it declares by its name: a function the base uses other than by calling it, or a
// function or value in a file a framework finds by its path or whose names the repository reaches by their spelling.
function declaredRenames(step: Step, hunks: Map<Hunk, { file: ChangedFile }>, checking: Checking): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  const refused = new Set<string>();
  for (const [h, { file }] of hunks) {
    const text = checking.texts.get(file.path);
    if (!h.lines || !text?.syntax || text.syntax === 'prose' || /\.d\.[cm]?ts$|\.pyi$/i.test(file.path) || LINKS.test(file.mode ?? '')) continue;
    const syntax = text.syntax;
    const kinds = (lines: Line[], list: string[], start: number, name: string) =>
      list.flatMap((line, i) => {
        const parts = partsAt(lines, start - 1 + i, line);
        const code = parts && masked(parts);
        if (!code) return [];
        // A C function's type can be on the line before its name, as GNU style puts it
        const prev = lines[start - 2 + i]?.code;
        const head = syntax !== 'js' && prev !== undefined && /^\s*\*?[\w$]+\s*\(/.test(code) && /^\s*[\w$][\w$\s*&:<>,]*$/.test(prev) ? `${prev.trim()} ` : '';
        const kind = declares(head + code.trimStart(), name, syntax, file.path);
        const placed = [...code.matchAll(wordsOf([name]))].some((m) => !placeOf(syntax, lines, start - 1 + i, m.index!, name.length, () => false));
        return kind && placed ? [kind] : [];
      });
    for (const [from, to] of Object.entries(step.renames ?? {})) {
      const key = renameKey(from, to);
      const old = kinds(text.old, h.lines.removed, h.lines.from, from);
      const now = kinds(text.new, h.lines.added, h.start, to);
      if (!old.length || !now.length) continue;
      const declared = [...old, ...now];
      const named = declared.includes('function');
      if ((named && checking.asValue?.has(key)) || (declared.some((k) => k !== 'type') && (CONVENTION.test(file.path) || reflected(file.path, syntax, checking.reflection)))) {
        refused.add(key);
      } else found.set(key, (found.get(key) ?? new Set()).add(file.path));
    }
  }
  for (const key of refused) found.delete(key);
  return found;
}

// Whether the repository reaches the names of a file by their spelling: Python's getattr, globals and the like, a C
// macro that pastes or stringifies or __func__, or a JavaScript namespace import, dynamic import or require of a module
// by this file's name, or one it can't tell
function reflected(file: string, syntax: Syntax, reflection = new Set<string>()): boolean {
  if (syntax === 'py') return reflection.has('py');
  if (C_FAMILY.test(file)) return reflection.has('c');
  if (syntax !== 'js') return false;
  const stem = path.posix.basename(file).replace(/\.[^.]*$/, '');
  const names = stem === 'index' ? [stem, path.posix.basename(path.posix.dirname(file))] : [stem];
  return ['*', ...names].some((name) => reflection.has(`js:${name}`));
}

// What checking a hunk of a mechanical step takes: the renames git finds can be checked, and the files it reads; the
// renames whose old name the base uses other than to call or declare it, and what reaches names by their spelling,
// as `reflection` finds
export interface Checking {
  renamable: Set<string>;
  texts: Map<string, FileText>;
  asValue?: Set<string>;
  reflection?: Set<string>;
}

// Checks a hunk only mechanical steps claim, with the renames Prereview can check applied to its removed lines as whole
// words in code; `unchecked` holds the old names of those it can't. `text` holds the file's two versions, which tell
// its lines' code from their literals, and `declaredIn` the files whose hunks rename the declaration of each old name.
export function checkHunk(
  file: ChangedFile,
  hunk: Hunk,
  renames: Map<string, string>,
  unchecked: string[],
  text?: FileText,
  declaredIn = new Map<string, Set<string>>(),
): HunkCheck {
  const not = (reason: string, diff?: true): HunkCheck => ({ result: "can't tell", reason, ...(diff && { diff }) });
  // Such as a rename that makes the file executable, also with no lines
  if (hunk.mode) return not('a changed mode');
  // Its text is a path, which decides what runs
  if (LINKS.test(file.mode ?? '')) return not('a symlink or submodule, whose target decides what runs');
  // Where a file is and what it is called can decide what runs, and other files can name it by its path
  if (file.oldPath !== file.path) return not('a moved file, whose name or place can change what runs');
  if (!hunk.added && !hunk.deleted) return not('no lines to compare');
  if (!hunk.added || !hunk.deleted) return not(`only ${hunk.added ? 'added' : 'removed'} lines, possibly moved code`);
  if (!hunk.lines) return not('no lines to compare');
  const { removed, added, from } = hunk.lines;
  if ([...removed, ...added].some((line) => /\r(?!$)/.test(line))) return not('a carriage return inside a line, which can end it');
  const old = renames.size ? wordsOf([...renames.keys()]) : undefined;
  const declared = renames.size || unchecked.length ? wordsOf([...renames.keys(), ...unchecked]) : undefined;
  const rename = (s: string) => (old ? s.replace(old, (name) => renames.get(name)!) : s);
  const more = () => (renames.size || unchecked.length ? not('more than the declared renames', true) : not('different code'));
  // Each line's code, literals and comments as the whole file reads, so a line inside a multi-line string is one
  const before = removed.map((line, i) => partsAt(text?.old, from - 1 + i, line));
  const after = added.map((line, i) => partsAt(text?.new, hunk.start - 1 + i, line));
  if (!text || ![...before, ...after].every(Boolean)) {
    // Renamed as words wherever they are, the lines still differ
    if (!same(tokens(removed.map(rename)), tokens(added))) return more();
    if (declared && removed.some((line) => line.match(declared))) return not(UNSURE);
    if (removed.length !== added.length || removed.every((line, i) => line === added[i])) return not('a changed line break');
    if (text?.markup || !FREE_WHITESPACE.test(file.path)) return not(DEPENDS);
    return not('the whitespace may be inside a string');
  }
  const parts = before as Part[][];
  const inLiterals = (lines: Part[][]) =>
    declared ? lines.flat().reduce((n, s) => n + (s.kind === 'literal' ? (s.text.match(declared)?.length ?? 0) : 0), 0) : 0;
  // Renaming a key changes behavior, but Prereview says so only where it can tell strings from code
  if (inLiterals(parts) > inLiterals(after as Part[][])) {
    return text.syntax === 'js' || text.syntax === 'c' ? { result: 'disproved', reason: 'renamed inside a string: read it', diff: true } : not(UNSURE);
  }
  if (unchecked.length && removed.some((line) => line.match(wordsOf(unchecked)))) return not("a rename Prereview can't check");
  const renamed = parts.map((line) => line.map((s) => (s.kind === 'literal' ? s.text : rename(s.text))).join(''));
  if (!same(tokens(renamed), tokens(added))) return more();
  // In JavaScript, a line break after return returns undefined
  if (renamed.length !== added.length || renamed.some((line, i) => !same(tokens([line]), tokens([added[i]])))) return not('a changed line break');
  // Where each renamed word is decides whether renaming it is safe; tools act on comments, such as //go:build
  for (const [i, line] of old ? parts.entries() : []) {
    let col = 0;
    for (const part of line) {
      for (const m of part.kind === 'literal' ? [] : part.text.matchAll(old!)) {
        const imports = (statement: string) => importedFrom(file.path, statement).some((p) => !!declaredIn.get(m[0])?.has(p));
        const why = part.kind === 'comment' ? COMMENT : renamedAt(text, from - 1 + i, col + m.index!, m[0].length, imports);
        if (why) return not(why);
      }
      col += part.text.length;
    }
  }
  const applied = renamed.some((line, i) => line !== removed[i]);
  if (applied && shadows(file.path, text)) return not('a rename in a file whose star import, using namespace or with can bind the new name');
  // Lines alike apart from the renames differ only in the line break at the end of the file
  if (renamed.every((line, i) => line === added[i])) return applied ? { result: 'looks mechanical', reason: 'only the declared renames' } : not('a changed line break');
  if (text.markup || !FREE_WHITESPACE.test(file.path)) return not(DEPENDS);
  const literals = (line: Part[]) => JSON.stringify(line.filter((s) => s.kind === 'literal').map((s) => s.text));
  if (parts.some((line, i) => literals(line) !== literals((after as Part[][])[i]))) return not('whitespace inside a string');
  // Tools and compilers read comments, as a cgo preamble, a webpack magic comment and a TypeScript reference do; only
  // the indentation of a line inside a comment and whitespace at the end of a line can change
  const comments = (line: Part[]) =>
    JSON.stringify(line.flatMap((s, i) => (s.kind !== 'comment' ? [] : [i === 0 ? s.text.trimStart() : s.text].map((t) => (i === line.length - 1 ? t.trimEnd() : t)))));
  if (parts.some((line, i) => comments(line) !== comments((after as Part[][])[i]))) return not('whitespace inside a comment, which tools can read');
  const all = [...parts, ...(after as Part[][])];
  // An #include <…> holds a file name
  if ((text.syntax === 'c' || text.syntax === 'cs') && all.some((line) => /^\s*#/.test(masked(line)))) return not('whitespace on a preprocessor line, which can be part of a file name');
  // A backslash at the end of a line joins the next to it, so its indentation can split or join a word
  const joined = (lines: Line[], at: number, list: string[]) => [lines[at - 2]?.text ?? '', ...list].some((line) => /\\\s*$/.test(line));
  if (C_FAMILY.test(file.path) && (joined(text.old, from, removed) || joined(text.new, hunk.start, added))) return not('whitespace next to a line a backslash continues');
  // cgo compiles the comment before import "C" as C, and Go reads a //line directive only at the start of a line
  if (/\.go$/i.test(file.path) && (cgo(text.old) || cgo(text.new))) return not('whitespace in a file that uses cgo, whose comments hold C code');
  if (all.some((line) => line.some((s) => s.kind === 'comment' && /^(?:\/\/|\/\*)line\s/.test(s.text)))) return not('whitespace on a //line directive');
  return { result: 'looks mechanical', reason: applied ? 'only the declared renames and whitespace' : 'only whitespace' };
}

// Modes of a symlink and a submodule, whose text is a path or a commit
const LINKS = /^(?:120000|160000)$/;

// Tokens separated by spaces and tabs, without a carriage return at the end of a line: JavaScript ends lines at U+2028,
// CSS names can hold a non-breaking space, and JSON doesn't take a vertical tab or form feed as whitespace
function tokens(lines: string[]): string[] {
  return lines.flatMap((line) => line.replace(/\r$/, '').split(/[ \t]+/).filter(Boolean));
}

function same(a: string[], b: string[]): boolean {
  return a.join('\n') === b.join('\n');
}

// Whether a Go file imports "C"
function cgo(lines: Line[]): boolean {
  return lines.some((line) => /^\s*(?:import\s+)?(?:[\w.]+\s+)?"C"/.test(line.text));
}

// Whether a version of a file binds names that git grep can't see there, which can take the place of a renamed one:
// Python's from … import *, Go's dot import, C++'s using namespace and JavaScript's with
function shadows(file: string, text: FileText): boolean {
  const all = [...text.old, ...text.new].map((line) => line.text).join('\n');
  if (text.syntax === 'py') return /^\s*from\s+\S+\s+import\s+\*/m.test(all);
  if (/\.go$/i.test(file)) return /^\s*(?:import\s+)?\.\s+"/m.test(all);
  if (text.syntax === 'c') return /(?:^|[^\w$])using\s+namespace(?![\w$])/.test(all);
  return text.syntax === 'js' && /(?:^|[^\w$.])with\s*\(/.test(all);
}

const UNSURE = 'it may rename inside a string';
const DEPENDS = 'whitespace, which this type of file can depend on';

// Any of these names as a whole word
function wordsOf(names: string[]): RegExp {
  return new RegExp(`(?<![\\w$])(?:${names.map(escapeRegExp).join('|')})(?![\\w$])`, 'g');
}

const COMMENT = 'a rename in a comment, which tools can read as a directive';
const PROSE = 'a rename in text users may read';
const CSS = "a rename in CSS, whose names can be CSS's own";
const ELEMENT_TEXT = 'a rename that may be element text, which users may see';
const DIRECTIVE = 'a rename on a preprocessor line or in an attribute, which can name a file or a build setting';
const PROPERTY = "a rename of a property, key or imported name, which Prereview can't check";
const MEMBER = 'a rename of a member or method, which frameworks, interfaces and serializers can find by name';
const DECORATED = 'a rename after a decorator, annotation or attribute, which can use the name';
const MACRO = 'a rename inside a macro, which can turn it into text';
// A line that imports names
const IMPORT = /^\s*(?:import\b|export\s*(?:type\s*)?[{*]|from\s+\S+\s+import\b|(?:pub(?:\([^)]*\))?\s+)?use\b)/;

// Why a renamed word on a line of the base can't be checked where it is: in prose, which users read; in CSS, which
// declares nothing a rename in code reaches; in markup, where it may be element text: outside a {…} opened on its line,
// after an element opened in it, or as an element's name; on a preprocessor line or a Rust attribute, which can name a
// file or a build setting; or as placeOf finds. `imports` tells whether a line imports it from a file that declares it.
function renamedAt(text: FileText, row: number, col: number, length: number, imports: (line: string) => boolean): string | undefined {
  const code = text.old[row].code!;
  if (text.syntax === 'prose') return PROSE;
  if (text.syntax === 'css') return CSS;
  if (text.markup && (!inBraces(code.slice(0, col)) || (/<\/?\s*$/.test(code.slice(0, col)) && /^[a-z]/.test(code[col])))) return ELEMENT_TEXT;
  if ((text.syntax === 'c' || text.syntax === 'cs' || text.syntax === 'rust') && /^\s*#/.test(code)) return DIRECTIVE;
  return placeOf(text.syntax!, text.old, row, col, length, imports);
}

// Why a renamed word in code can't be checked where it is: as a property, key, keyword argument or imported name, which
// can name something the repository doesn't declare, as Math.floor, { userId } and f(timeout=1) do, unless a one-line
// relative import names a file that declares it; as a member of a class, struct, interface, enum or impl, a key or
// method of an object, a Python method or a Go method, which frameworks, interfaces and serializers can find by name;
// on a line after a decorator, annotation or attribute, which can do the same; or inside a macro, which can turn it
// into text, as Rust's stringify!, C#'s nameof, C's assert and a C macro in capitals or defined in the file can
function placeOf(syntax: Syntax, lines: Line[], row: number, col: number, length: number, imports: (line: string) => boolean): string | undefined {
  const code = lines[row].code!;
  const before = near(lines, row, col - 1, -1);
  const after = near(lines, row, col + length, 1);
  const open = openBrackets(lines, row, col);
  if (before === undefined || after === undefined || open === undefined) return PROPERTY;
  const statement = open[0]?.row ?? row;
  if (IMPORT.test(lines[statement].code!)) return statement === row && imports(lines[row].text) ? undefined : PROPERTY;
  if (/(?:\.|::|->|#)$/.test(before)) return PROPERTY;
  const first = !before || /[{,(;]$/.test(before) || !code.slice(0, col).trim();
  if ((first || before.endsWith(':')) && /^[?!]?:(?![:=])/.test(after)) return PROPERTY;
  if (first && /^=(?![=>])/.test(after)) return PROPERTY;
  const inner = open[0];
  const brace = !!inner && lines[inner.row].code![inner.col] === '{';
  if (brace && /[{,]$/.test(before) && /^[},]/.test(after)) return PROPERTY;
  if (brace) {
    const body = braceOf(syntax, lines, inner.row, inner.col);
    if (body === 'members') return MEMBER;
    // An object's values, after a key or spread, are code
    if (body === 'object' && !before.endsWith(':') && before !== '..') return PROPERTY;
  }
  if (syntax === 'py' && /^\s+(?:async\s+def|def|class)\s+$/.test(code.slice(0, col))) return MEMBER;
  if (/(?:^|[^\w$.])func\s*\([^()]*\)\s*$/.test(code.slice(0, col))) return MEMBER;
  if (decorated(lines, row)) return DECORATED;
  for (const b of open) {
    const lead = lines[b.row].code!.slice(0, b.col);
    if (syntax === 'rust' && /[\w$]!\s*$/.test(lead)) return MACRO;
    const callee = /(?:^|[^\w$.])([A-Za-z_]\w*)\s*$/.exec(lead)?.[1];
    if (syntax === 'c' && lines[b.row].code![b.col] === '(' && callee && (/^[A-Z_][A-Z0-9_]*$/.test(callee) || callee === 'assert' || macros(lines).has(callee))) return MACRO;
    if (syntax === 'cs' && /(?:^|[^\w$.])nameof\s*$/.test(lead)) return MACRO;
  }
  return undefined;
}

const defined = new WeakMap<Line[], Set<string>>();

// The function-like macros a file defines
function macros(lines: Line[]): Set<string> {
  let found = defined.get(lines);
  if (!found) defined.set(lines, (found = new Set(lines.flatMap((line) => /^\s*#\s*define\s+([A-Za-z_]\w*)\(/.exec(line.text)?.[1] ?? []))));
  return found;
}

// What a { opens, as the code before it on its line, or the line before, shows: a body of members after class or
// record, even after a call or parameters, or after an anonymous class's new X(…); a block of statements after ) or =>;
// a body of members after struct, interface, enum, impl and the like; in JavaScript an object, after an operator, a
// bracket, a comma or a word that takes a value; otherwise a block
const MEMBERS = /(?:^|[^\w$])(?:class|struct|interface|enum|record|union|impl|trait|declare|extern)(?![\w$])|^(?:extends|implements)(?![\w$])/;
const OBJECT = /(?:[=(,:[?!&|+\-*%~^{]|\.\.\.|(?<![\w$])(?:return|yield|await|default|case|in|of|typeof|const|let|var|throw|delete|void))$/;
function braceOf(syntax: Syntax, lines: Line[], row: number, col: number): 'members' | 'object' | 'block' {
  let head = lines[row].code!.slice(0, col).trim();
  for (let r = row - 1; !head && r >= 0; r--) head = lines[r].code!.trim();
  if (/(?:^|[^\w$.])(?:class|record)(?![\w$])/.test(head) || /(?:^|[^\w$.])new\s+[\w$.<>,?[\]\s]+\([^()]*\)$/.test(head)) return 'members';
  if (/(?:\)|=>)$/.test(head)) return 'block';
  if (MEMBERS.test(head)) return 'members';
  return syntax === 'js' && OBJECT.test(head) ? 'object' : 'block';
}

// Whether the statement before a line is a decorator, annotation or attribute, as @app.route(…), [Serializable] and
// #[derive(Debug)] are
function decorated(lines: Line[], row: number): boolean {
  let depth = 0;
  for (let r = row - 1; r >= 0; r--) {
    const code = lines[r].code!;
    if (!code.trim() && !depth) continue;
    for (const c of code) depth += ')]}'.includes(c) ? 1 : '([{'.includes(c) ? -1 : 0;
    if (depth <= 0) return /^\s*(?:@|#!?\[|\[)/.test(code);
  }
  return false;
}

// The files a one-line import of names from a relative path can name: JavaScript's, with the extensions and index files
// it resolves to, and Python's; an export list without a path names the file itself
function importedFrom(file: string, line: string): string[] {
  const dir = path.posix.dirname(file);
  const js = /^\s*(?:import|export)\b[^'"]*\bfrom\s*(["'])(\.{1,2}\/[^'"]*)\1\s*;?\s*$/.exec(line);
  if (js) {
    const base = path.posix.join(dir, js[2]);
    const stem = base.replace(/\.[cm]?jsx?$/, '');
    return [base, ...['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].flatMap((ext) => [stem + ext, `${base}/index${ext}`])];
  }
  if (/^\s*export\s*\{[^}]*\}\s*;?\s*$/.test(line)) return [file];
  const py = /^\s*from\s+(\.+)([\w.]*)\s+import\s+[\w\s,]+$/.exec(line);
  if (!py) return [];
  const pkg = path.posix.join(dir, ...Array<string>(py[1].length - 1).fill('..'));
  if (!py[2]) return [path.posix.join(pkg, '__init__.py')];
  const mod = path.posix.join(pkg, ...py[2].split('.'));
  return [`${mod}.py`, path.posix.join(mod, '__init__.py')];
}

// Whether the end of a line's code is inside a {…} opened on the line, with no element opened in it before that point
function inBraces(code: string): boolean {
  const open: number[] = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === '{') open.push(i);
    else if (code[i] === '}') open.pop();
  }
  return open.length > 0 && !JSX.test(code.slice(open[open.length - 1] + 1));
}

// The code next to a position, the two characters before or after it, across blank lines and comments: none at the
// start or end of the file, or undefined past a line Prereview can't read
function near(lines: Line[], row: number, col: number, dir: 1 | -1): string | undefined {
  for (let r = row; r >= 0 && r < lines.length; r += dir) {
    const code = lines[r].code;
    if (code === undefined) return undefined;
    for (let i = r === row ? col : dir > 0 ? 0 : code.length - 1; i >= 0 && i < code.length; i += dir) {
      if (!/\s/.test(code[i])) return dir > 0 ? code.slice(i, i + 2) : code.slice(Math.max(i - 1, 0), i + 1);
    }
  }
  return '';
}

// The brackets open at a position, innermost first, by line and column; undefined past a line Prereview can't read
function openBrackets(lines: Line[], row: number, col: number): { row: number; col: number }[] | undefined {
  const found: { row: number; col: number }[] = [];
  let depth = 0;
  for (let r = row; r >= 0; r--) {
    const code = lines[r].code;
    if (code === undefined) return undefined;
    for (let i = (r === row ? col : code.length) - 1; i >= 0; i--) {
      if (')]}'.includes(code[i])) depth++;
      else if ('([{'.includes(code[i]) && depth-- === 0) {
        found.push({ row: r, col: i });
        depth = 0;
      }
    }
  }
  return found;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
const MECHANICAL: Record<CheckResult, string> = { 'looks mechanical': 'mechanical, looks like it', "can't tell": 'mechanical', disproved: 'mechanical, disproved' };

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
  return files.filter((file) => {
    if (file.generated) return false;
    const refs = steps.flatMap((step) => step.code.filter((c) => changedFileOf(c.file, files) === file).map((ref) => ({ step, ref })));
    if (!refs.every((r) => reviewed(r.step))) return false;
    return (hunks.get(file.path) ?? []).every((h) => refs.some((r) => claims(r.ref, h)) || visited(file.path, h));
  });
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
export function walkthroughHints(steps: Step[], files: ChangedFile[], hunks: Map<string, Hunk[]> | undefined, shown = new Set<string>()): Hint[] {
  if (!steps.length) return [];
  const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
  const plan = tourSteps(steps, files, hunks, { present: new Set(), visited: new Set(), reviewed: () => false, since: () => undefined });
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
