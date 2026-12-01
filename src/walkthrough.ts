import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { orderFiles } from './fileTree';
import { ChangedFile, Hunk, git } from './git';
import { CodeRef, ReviewData, Span, Step, Thread, hasControlCharacter } from './model';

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
function claims(ref: CodeRef, hunk: Hunk): boolean {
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

export interface StepCoverage {
  // How many hunks each entry claims
  claims: number[];
  // The lines of the hunks the step claims
  added: number;
  deleted: number;
  large: boolean;
}

export interface Coverage {
  steps: StepCoverage[];
  // Hunks no step claims, by file in the reading order
  uncovered: { file: ChangedFile; hunks: Hunk[] }[];
  // Changed lines to read, and in generated and lock files, each hunk counted once
  read: number;
  generated: number;
}

// Which hunks each step claims, and which no step does. Generated and lock files need no step.
export function coverage(steps: Step[], files: ChangedFile[], hunks: Map<string, Hunk[]>): Coverage {
  const claimed = new Set<Hunk>();
  const lines = (list: Hunk[]) => list.reduce((n, h) => n + h.added + h.deleted, 0);
  const covered = steps.map((step) => {
    const mine = new Set<Hunk>();
    const counts = step.code.map((ref) => {
      const file = changedFileOf(ref.file, files);
      const found = file && !file.generated ? (hunks.get(file.path) ?? []).filter((h) => claims(ref, h)) : [];
      for (const h of found) mine.add(h), claimed.add(h);
      return found.length;
    });
    const added = [...mine].reduce((n, h) => n + h.added, 0);
    const deleted = [...mine].reduce((n, h) => n + h.deleted, 0);
    return { claims: counts, added, deleted, large: added + deleted > LARGE };
  });
  const of = (generated: boolean) => files.filter((f) => !!f.generated === generated).flatMap((f) => hunks.get(f.path) ?? []);
  return {
    steps: covered,
    uncovered: orderFiles(files, readingRank(steps))
      .filter((f) => !f.generated)
      .map((file) => ({ file, hunks: (hunks.get(file.path) ?? []).filter((h) => !claimed.has(h)) }))
      .filter((u) => u.hunks.length),
    read: lines(of(false)),
    generated: lines(of(true)),
  };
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

// A step's meaning: what it says and which files, without its id or the line numbers, which only place it
export function stepHash(step: Step): string {
  const { title, untitled, body, attention, mechanical, renames, code } = step;
  // A title Prereview filled in changes with the step's place, so it doesn't count
  return createHash('sha1')
    .update(JSON.stringify([untitled ? '' : title, body, attention, mechanical, renames, code.map((c) => [c.file, c.note])]))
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
  // Each step's entries for the file, with their lines and notes
  entries: string[];
}

// What Changed Files says about each file in a walkthrough: the steps naming it, and whether all its changes are in one
// of them. `uncovered` holds the files with changes no step claims, once known.
export function filesInSteps(steps: Step[], files: ChangedFile[], uncovered?: Set<string>): Map<string, FileInSteps> {
  const found = new Map<string, FileInSteps>();
  if (!steps.length) return found;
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
            ? 'mechanical, not confirmed'
            : undefined;
    found.set(file.path, {
      steps: named.map((s) => s.number),
      label,
      note: named.flatMap((s) => s.refs).find((c) => c.note)?.note,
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

// The changed files every step naming them is reviewed for, whose every hunk such a step claims or the tour visited.
// So a tick never makes a step that names the file reviewed.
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
}

// The tour: the steps that aren't mechanical, then the changes no step claims, then the mechanical steps. A step's
// stops are its entries, or once it changed since reviewed, those in the files that changed.
export function tourSteps(steps: Step[], files: ChangedFile[], hunks: Map<string, Hunk[]> | undefined, context: TourContext): TourStep[] {
  const entries = steps.map((step, i): TourStep => {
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
      return [{ key: keys[k], step: step.id, entry: k, file: file?.path ?? ref.file, lines, ...place, since: !!since?.length || undefined, whitespace }];
    });
    return { step, number: i + 1, stops, reviewed: context.reviewed(step) };
  });
  const stops = uncoveredStops(steps, files, hunks);
  const rest = stops.length ? [{ stops, reviewed: stops.every((s) => context.visited.has(s.key)) }] : [];
  return [...entries.filter((t) => !t.step!.mechanical), ...rest, ...entries.filter((t) => t.step!.mechanical)];
}

// The tour's stops for the changes no step claims: one per hunk, or without hunks, one per file no step names
export function uncoveredStops(steps: Step[], files: ChangedFile[], hunks: Map<string, Hunk[]> | undefined): Stop[] {
  const uncovered = hunks
    ? coverage(steps, files, hunks).uncovered
    : notInWalkthrough(steps, files).map((file) => ({ file, hunks: [{ start: 1, added: file.added ?? 0, deleted: file.deleted ?? 0 } as Hunk] }));
  return uncovered.flatMap(({ file, hunks: unclaimed }) =>
    unclaimed.map((h): Stop => {
      const place = file.status === 'D' ? { note: 0, line: 1 } : notePlace({}, [h]);
      return { key: hunkKey(file.path, hunks?.get(file.path) ?? unclaimed, h), file: file.path, lines: hunkSpan(h), ...place, whitespace: h.whitespace };
    }),
  );
}
