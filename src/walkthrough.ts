import * as fs from 'fs/promises';
import * as path from 'path';
import { git } from './git';
import { CodeRef, ReviewData, Step, hasControlCharacter } from './model';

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
  const changed = files.find((f) => f.path === ref.file || f.oldPath === ref.file);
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
