import { createHash } from 'crypto';
import * as path from 'path';
import { ChangedFile, changedFiles, changedFilesAndPatch, commitOf, gitDirOptions, hasAttrSource, hashObjects, mergeBase, worktreeList } from './git';
import { ReviewData } from './model';

// Stands in for the blob id of a file that is gone
export const DELETED = 'deleted';

export type Pair = Pick<ReviewData, 'base' | 'target'>;

// Where the code under review is: the commits compared, and the checkout the target is in, if any
export interface CodePlace {
  baseSha: string;
  targetSha?: string;
  dir?: string;
  // Whether the target is the branch checked out in the repository's own checkout, which is reviewed as its commits
  checkedOutHere: boolean;
  // Options for git calls about it, so whoever writes to the checkout can't make them run a program: `gitDir` takes the
  // git dir from the repository's record, and `global` attributes from the base too
  gitDir: string[];
  global: string[];
}

// The changed files there, the blob id of each, or DELETED, and one id for all of it: the merge-base, and the path, mode
// and content of every changed file, with the base paths that are gone
export interface CodeState extends CodePlace {
  files: ChangedFile[];
  ids: Map<string, string>;
  version: string;
}

// `git` is git's version, as gitVersion gives it
export async function placeOf(root: string, { base, target }: Pair, git: number[]): Promise<CodePlace> {
  const [targetSha, trees] = target ? await Promise.all([commitOf(root, target), worktreeList(root)]) : [];
  const found = target ? trees!.filter((w) => w.branch === target).pop()?.dir : root;
  // git may spell the path differently, such as a submodule's with forward slashes on Windows
  const checkedOutHere = !!target && found !== undefined && !path.relative(found, root);
  const dir = checkedOutHere ? undefined : found;
  const [baseSha, gitDir] = await Promise.all([mergeBase(root, base, targetSha ?? 'HEAD'), dir ? gitDirOptions(root, dir, trees) : []]);
  return { baseSha, targetSha, dir, checkedOutHere, gitDir, global: [...(hasAttrSource(git) ? [`--attr-source=${baseSha}`] : []), ...gitDir] };
}

export function filesAt(root: string, at: CodePlace): Promise<ChangedFile[]> {
  return changedFiles(root, at.baseSha, compared(at), at.global);
}

// The changed files with a patch of their lines, or why git can't give one, such as one too large
export interface Changes {
  files: ChangedFile[];
  patch?: string;
  error?: string;
}

export async function changesAt(root: string, at: CodePlace): Promise<Changes> {
  try {
    return await changedFilesAndPatch(root, at.baseSha, compared(at), at.global);
  } catch (e) {
    return { files: await filesAt(root, at), error: (e as Error).message };
  }
}

function compared({ targetSha, dir }: CodePlace): { ref?: string; dir?: string } {
  return { ref: dir ? undefined : targetSha, dir };
}

// The blob id of each of these changed files, or DELETED, without those that went away meanwhile. With `write`, files on
// disk are stored in git, to compare with later.
export async function idsAt(at: CodePlace, files: ChangedFile[], write: boolean): Promise<Map<string, string>> {
  const present = files.filter((f) => f.status !== 'D');
  const hashed = at.dir ? await hashObjects(at.dir, present.map((f) => f.path), write, at.global) : present.map((f) => f.blob);
  return new Map([
    ...files.filter((f) => f.status === 'D').map((f): [string, string] => [f.path, DELETED]),
    ...present.flatMap((f, i): [string, string][] => (hashed[i] ? [[f.path, hashed[i]!]] : [])),
  ]);
}

export function versionOf(at: CodePlace, files: ChangedFile[], ids: Map<string, string>): string {
  // Not git's rename pairing, which changes when a file is staged
  const gone = files.flatMap((f) => (f.status === 'D' ? [f.path] : f.status === 'R' ? [f.oldPath] : []));
  const entries = files.filter((f) => f.status !== 'D').map((f) => [f.path, f.mode ?? '', ids.get(f.path) ?? '']);
  return createHash('sha1')
    .update(JSON.stringify([at.baseSha, entries.sort((a, b) => a[0].localeCompare(b[0])), gone.sort()]))
    .digest('hex');
}

// Asks git for all of it, for code no open review has at hand
export async function codeState(root: string, pair: Pair, git: number[]): Promise<CodeState> {
  const at = await placeOf(root, pair, git);
  const files = await filesAt(root, at);
  const ids = await idsAt(at, files, false);
  return { ...at, files, ids, version: versionOf(at, files, ids) };
}
