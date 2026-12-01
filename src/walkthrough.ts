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

// What the hand-off keeps of a step, to tell later whether the agent rewrote it
export interface StepRecord {
  hash: string;
  title: string;
}

// A step's meaning: what it says and which files, without its id or the line numbers, which only place it
export function stepHash(step: Step): string {
  const { title, untitled, body, attention, mechanical, renames, code } = step;
  // A title Prereview filled in changes with the step's place, so it doesn't count
  return createHash('sha1')
    .update(JSON.stringify([untitled ? '' : title, body, attention, mechanical, renames, code.map((c) => [c.file, c.note])]))
    .digest('hex');
}

export type StepChange = { kind: 'stale'; files: string[] } | { kind: 'rewritten' };

// How a step changed since the hand-off: the agent rewrote it, or it is stale, as files it names changed and it didn't
export function stepChange(step: Step, kept: Record<string, StepRecord> | undefined, changed: { path: string; oldPath?: string }[]): StepChange | undefined {
  const record = kept?.[step.id];
  if (!record) return undefined;
  if (record.hash !== stepHash(step)) return { kind: 'rewritten' };
  const files = stepFiles(step, changed).map((f) => f.path);
  return files.length ? { kind: 'stale', files } : undefined;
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
