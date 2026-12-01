import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

export type Status = 'A' | 'M' | 'D' | 'R';

export interface ChangedFile {
  path: string;
  oldPath: string;
  status: Status;
  added?: number;
  deleted?: number;
  blob?: string;
  // A lock file or a file .gitattributes marks as linguist-generated
  generated?: boolean;
}

const LOCK_FILES = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum|flake\.lock|pubspec\.lock|mix\.lock|Podfile\.lock|packages\.lock\.json|deno\.lock|pdm\.lock|pixi\.lock|Package\.resolved|gradle\.lockfile|\.terraform\.lock\.hcl|conda-lock\.yml|renv\.lock)$/;

// Which of these paths are lock files or generated, so they can be kept out of the way
export async function generatedPaths(cwd: string, paths: string[]): Promise<Set<string>> {
  const generated = new Set(paths.filter((p) => LOCK_FILES.test(p)));
  const rest = paths.filter((p) => !generated.has(p));
  if (!rest.length) return generated;
  // With -z, each answer is the path, the attribute and its value
  const parts = (await git(cwd, ['check-attr', '-z', '--stdin', 'linguist-generated'], rest.join('\0') + '\0').catch(() => '')).split('\0');
  for (let i = 0; i + 2 < parts.length; i += 3) if (parts[i + 2] === 'set' || parts[i + 2] === 'true') generated.add(parts[i]);
  return generated;
}

export interface GitError extends Error {
  exitCode?: number;
}

// A git call still running after this long is stopped, so one stuck process can't hold up the review
const TIMEOUT = 30_000;

// Settings an agent can put in the repository's config: core.fsmonitor and hooks name programs for git to run,
// replace refs swap one commit or file for another, and the others make git trust the index's file stats or keep
// the skip-worktree mark on files that are on disk
const PINNED = [
  ...['-c', 'core.fsmonitor=', '-c', 'core.hooksPath=/dev/null', '-c', 'core.useReplaceRefs=false'],
  ...['-c', 'core.checkStat=default', '-c', 'core.trustctime=true', '-c', 'sparse.expectFilesOutsideOfPatterns=false'],
];

export function git(cwd: string, args: string[], input?: string, options: { env?: Record<string, string>; timeout?: number } = {}): Promise<string> {
  const { env, timeout = TIMEOUT } = options;
  return new Promise((resolve, reject) => {
    const child = execFile('git', [...PINNED, ...args], { cwd, maxBuffer: 64 * 1024 * 1024, timeout, env: env && { ...process.env, ...env } }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const message = err.killed ? `git ${args[0]} did not finish within ${timeout / 1000} seconds` : stderr.trim() || err.message;
      reject(Object.assign(new Error(message), { exitCode: typeof err.code === 'number' ? err.code : undefined }));
    });
    // git may exit before reading stdin; its result is reported by the callback above
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

export async function repoRoot(cwd: string): Promise<string> {
  return (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
}

// Local and remote branches, the most recently committed to first
export async function branches(root: string): Promise<string[]> {
  const out = await git(root, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
  return out
    .split('\n')
    .filter((ref) => ref && !ref.endsWith('/HEAD'))
    .map((ref) => ref.replace(/^refs\/(heads|remotes)\//, ''));
}

// The branch reviews compare with when none is picked
export function defaultBase(refs: string[]): string | undefined {
  return ['main', 'master', 'origin/main', 'origin/master'].find((b) => refs.includes(b));
}

// The checked-out submodules of a repository, nested ones too, as paths relative to it
export async function submodules(root: string): Promise<string[]> {
  const out = await git(root, ['submodule', 'foreach', '--quiet', '--recursive', 'printf "%s\\0" "$displaypath"']);
  return out.split('\0').filter(Boolean);
}

// The folder git keeps a repository in, shared by all its worktrees
export async function commonDir(dir: string): Promise<string> {
  return fs.realpath(path.resolve(dir, (await git(dir, ['rev-parse', '--git-common-dir'])).trim()));
}

export interface Worktree {
  dir: string;
  branch?: string;
}

// The folders of branches checked out in a worktree
export async function worktrees(root: string): Promise<Map<string, string>> {
  return new Map((await worktreeList(root)).filter((w) => w.branch).map((w): [string, string] => [w.branch!, w.dir]));
}

// Every worktree of the repository, the main one first, with the branch checked out in it
export async function worktreeList(root: string): Promise<Worktree[]> {
  // git before 2.36 has no -z, which keeps a newline in a path from cutting it in two, and rejects it as a usage error
  const out = await git(root, ['worktree', 'list', '--porcelain', '-z']).catch((e: GitError) => {
    if (e.exitCode === 129) return git(root, ['worktree', 'list', '--porcelain']);
    throw e;
  });
  const list = parseWorktreeList(out);
  // A submodule's main worktree is listed as its git dir, inside the repository's .git/modules
  const main = list[0];
  if (main && !(await fs.stat(path.join(main.dir, '.git')).catch(() => undefined))) {
    main.dir = (await git(main.dir, ['rev-parse', '--show-toplevel']).catch(() => main.dir)).trim();
  }
  return list;
}

export function parseWorktreeList(out: string): Worktree[] {
  const list: { dir: string; branch?: string; prunable?: boolean }[] = [];
  for (const line of out.split(out.includes('\0') ? '\0' : '\n')) {
    if (line.startsWith('worktree ')) list.push({ dir: line.slice('worktree '.length) });
    else if (line.startsWith('branch refs/heads/') && list.length) list[list.length - 1].branch = line.slice('branch refs/heads/'.length);
    else if (line.startsWith('prunable') && list.length) list[list.length - 1].prunable = true;
  }
  return list.filter((w) => !w.prunable).map(({ dir, branch }) => ({ dir, branch }));
}

function rev(ref: string): string {
  if (ref.startsWith('-')) throw new Error(`Invalid revision "${ref}"`);
  return ref;
}

// The commit a branch, tag or other revision such as HEAD~3 points at, or an error naming it
export async function commitOf(root: string, ref: string): Promise<string> {
  try {
    return (await git(root, ['rev-parse', '--verify', '--quiet', `${rev(ref)}^{commit}`])).trim();
  } catch {
    throw new Error(`"${ref}" isn't a branch, tag or commit in this repository.`);
  }
}

export async function revParse(root: string, ref: string): Promise<string> {
  return (await git(root, ['rev-parse', rev(ref)])).trim();
}

export async function mergeBase(root: string, a: string, b: string): Promise<string> {
  return (await git(root, ['merge-base', rev(a), rev(b)])).trim();
}

export async function show(root: string, sha: string, file: string): Promise<string> {
  return git(root, ['show', `${rev(sha)}:${file}`]);
}

export async function catBlob(root: string, sha: string): Promise<string> {
  return git(root, ['cat-file', 'blob', rev(sha)]);
}

// Which of these paths, relative to `cwd`, git ignores, or undefined when git can't tell, for example for a path
// inside a submodule. Tracked files are never ignored.
export async function ignoredPaths(cwd: string, paths: string[]): Promise<Set<string> | undefined> {
  if (!paths.length) return new Set();
  try {
    return new Set((await git(cwd, ['check-ignore', '--stdin', '-z'], paths.join('\0') + '\0')).split('\0').filter(Boolean));
  } catch (e) {
    // Exit code 1 means none of them is ignored
    return (e as GitError).exitCode === 1 ? new Set() : undefined;
  }
}

interface Hashed {
  size: number;
  mtimeMs: number;
  id: string;
}

const hashed = new Map<string, Hashed>();

// Ids of files in a worktree that change when the files do, or undefined for ones that are gone. Regular files
// get the blob id git would give them, and with `write` their contents are stored, to diff against later;
// symlinks and submodules get an id of their own. Unchanged files are not hashed again.
export async function hashObjects(dir: string, files: string[], write: boolean): Promise<(string | undefined)[]> {
  const ids: (string | undefined)[] = [];
  const regular: number[] = [];
  // Taken before hashing, so a write while git reads the file can't be cached as the version it hashed
  const stats: { size: number; mtimeMs: number }[] = [];
  await Promise.all(
    files.map(async (file, i) => {
      const full = path.join(dir, file);
      try {
        const stat = await fs.lstat(full);
        if (stat.isSymbolicLink()) ids[i] = `link:${await fs.readlink(full)}`;
        else if (stat.isDirectory()) ids[i] = `submodule:${(await git(full, ['rev-parse', 'HEAD']).catch(() => '')).trim()}`;
        else {
          const known = hashed.get(full);
          // A file changed within the same mtime tick as it was hashed can look unchanged, so recent ones are hashed again
          const settled = Date.now() - stat.mtimeMs > 2000;
          if (!write && settled && known?.size === stat.size && known.mtimeMs === stat.mtimeMs) ids[i] = known.id;
          else regular.push(i);
          stats[i] = stat;
        }
      } catch {
        ids[i] = undefined;
      }
    }),
  );
  if (regular.length) {
    const hash = (paths: string[]) => git(dir, ['hash-object', ...(write ? ['-w'] : []), '--stdin-paths'], paths.join('\n') + '\n');
    let out: (string | undefined)[];
    try {
      out = (await hash(regular.map((i) => files[i]))).trim().split('\n');
    } catch {
      // One file that went away fails the whole batch, so hash them one at a time
      out = [];
      for (const i of regular) out.push((await hash([files[i]]).catch(() => undefined))?.trim());
    }
    regular.forEach((i, k) => {
      ids[i] = out[k];
      if (out[k]) remember(hashed, path.join(dir, files[i]), { size: stats[i].size, mtimeMs: stats[i].mtimeMs, id: out[k]! });
    });
  }
  return ids;
}

export function parseRaw(out: string): ChangedFile[] {
  return readRaw(out.split('\0'))[0];
}

// The raw diff records at the start of `parts`, and where the parts after them begin
function readRaw(parts: string[]): [ChangedFile[], number] {
  const files: ChangedFile[] = [];
  let i = 0;
  while (i < parts.length && parts[i].startsWith(':')) {
    const [, , , sha, code] = parts[i++].slice(1).split(' ');
    const blob = /^0+$/.test(sha) ? undefined : sha;
    if (code[0] === 'R' || code[0] === 'C') {
      const oldPath = parts[i++];
      const file = parts[i++];
      files.push(code[0] === 'R' ? { path: file, oldPath, status: 'R', blob } : { path: file, oldPath: file, status: 'A', blob });
    } else {
      const file = parts[i++];
      const status: Status = code[0] === 'A' || code[0] === 'D' ? code[0] : 'M';
      files.push({ path: file, oldPath: file, status, blob });
    }
  }
  return [files, i];
}

export function parseNumstat(out: string): Map<string, { added?: number; deleted?: number }> {
  const stats = new Map<string, { added?: number; deleted?: number }>();
  const parts = out.split('\0');
  let i = 0;
  while (i < parts.length && parts[i]) {
    const line = parts[i++];
    const a = line.indexOf('\t');
    const b = line.indexOf('\t', a + 1);
    if (a < 0 || b < 0) continue;
    const added = line.slice(0, a);
    const deleted = line.slice(a + 1, b);
    const key = line.slice(b + 1) || (i++, parts[i++]);
    const count = (n: string) => (n === '-' ? undefined : Number(n));
    stats.set(key, { added: count(added), deleted: count(deleted) });
  }
  return stats;
}

export async function changedFiles(root: string, base: string, target: { ref?: string; dir?: string }): Promise<ChangedFile[]> {
  const cwd = target.dir ?? root;
  const range = target.ref ? [rev(base), rev(target.ref)] : [rev(base)];
  const args = ['diff', '--raw', '--numstat', '-z', '-M', '--no-abbrev', '--ignore-submodules=none', ...range];
  const diff = async (env?: Record<string, string>) => {
    if (env) await unhide(cwd, env);
    return git(cwd, args, undefined, { env });
  };
  const parts = (target.dir ? await withOwnIndex(cwd, diff) : await git(cwd, args)).split('\0');
  const [raw, end] = readRaw(parts);
  const stats = parseNumstat(parts.slice(end).join('\0'));
  const files = raw.map((f) => ({ ...f, ...stats.get(f.path) }));
  if (!target.dir) return files;
  const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter((file) => file && !file.endsWith('/'));
  const counts = await mapLimit(untracked, 16, (file) => lineCount(path.join(cwd, file)));
  const deleted = new Map(files.map((f, i) => [f.path, i] as const).filter(([, i]) => files[i].status === 'D'));
  untracked.forEach((file, k) => {
    const gone = deleted.get(file);
    // Removed from the index and written again: one changed file, not a deletion and an addition
    if (gone !== undefined) files[gone] = { ...files[gone], status: 'M', added: counts[k].added };
    else files.push({ path: file, oldPath: file, status: 'A', ...counts[k] });
  });
  return files;
}

// Clears the assume-unchanged and skip-worktree marks, which keep files out of a diff, in Prereview's own index
async function unhide(cwd: string, env: Record<string, string>): Promise<void> {
  // A lowercase tag means assume-unchanged, S or s skip-worktree
  const entries = (await git(cwd, ['ls-files', '-v', '-z'], undefined, { env })).split('\0').filter(Boolean);
  const assumed = entries.filter((e) => /^[a-z]/.test(e)).map((e) => e.slice(2));
  const skipped = entries.filter((e) => /^[Ss]/.test(e)).map((e) => e.slice(2));
  // Two calls, since one with both flags clears only assume-unchanged
  if (assumed.length) await git(cwd, ['update-index', '--no-assume-unchanged', '-z', '--stdin'], assumed.join('\0') + '\0', { env });
  if (!skipped.length) return;
  // In a sparse checkout, files outside it are marked skip-worktree and would all show as deleted. git still clears
  // the mark on files that are on disk, and the agent can claim a sparse checkout, so files whose index entry
  // differs from HEAD, which those outside a real one never do, are cleared too. A deleted one stays hidden.
  let clear = skipped;
  if ((await git(cwd, ['config', '--bool', 'core.sparseCheckout']).catch(() => '')).trim() === 'true') {
    // Without a HEAD to compare with, every mark is cleared
    const differ = await git(cwd, ['diff', '--cached', '--name-only', '--no-renames', '-z', 'HEAD'], undefined, { env }).then(
      (out) => new Set(out.split('\0')),
      () => undefined,
    );
    if (differ) clear = skipped.filter((file) => differ.has(file));
  }
  if (clear.length) await git(cwd, ['update-index', '--no-skip-worktree', '-z', '--stdin'], clear.join('\0') + '\0', { env });
}

const indexes = new Map<string, Promise<string>>();
let links = 0;

// Runs git on a hard link to the worktree's index, or a copy if the link fails. A working-tree diff writes refreshed
// file stats to the index it reads, which takes index.lock and can make an agent's `git add` or `git commit` fail at
// that moment. Git replaces the index file rather than writing into it, so the link stays a snapshot.
async function withOwnIndex<T>(cwd: string, run: (env?: Record<string, string>) => Promise<T>): Promise<T> {
  let index: string;
  try {
    if (!indexes.has(cwd)) indexes.set(cwd, git(cwd, ['rev-parse', '--git-path', 'index']).then((out) => path.resolve(cwd, out.trim())));
    index = await indexes.get(cwd)!;
  } catch {
    indexes.delete(cwd);
    return run();
  }
  const own = path.join(path.dirname(index), `prereview-index-${process.pid}-${++links}`);
  try {
    await fs.link(index, own);
  } catch {
    // The agent controls the index's folder and can make the link fail, so the copy goes in a folder of Prereview's own
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prereview-'));
    try {
      // A worktree checked out with --no-checkout has no index yet
      await fs.copyFile(index, path.join(dir, 'index')).catch((e) => {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      });
      return await run({ GIT_INDEX_FILE: path.join(dir, 'index') });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
  try {
    return await run({ GIT_INDEX_FILE: own });
  } finally {
    await fs.rm(own, { force: true });
  }
}

interface Counted {
  size: number;
  mtimeMs: number;
  counts: { added?: number; deleted?: number };
}

const counted = new Map<string, Counted>();

async function lineCount(file: string): Promise<{ added?: number; deleted?: number }> {
  try {
    const stat = await fs.stat(file);
    const known = counted.get(file);
    if (known?.size === stat.size && known.mtimeMs === stat.mtimeMs) return known.counts;
    let counts: { added?: number; deleted?: number } = {};
    if (stat.size <= 8 * 1024 * 1024) {
      const data = await fs.readFile(file);
      if (!data.subarray(0, 8000).includes(0)) {
        const lines = data.toString('utf8').split('\n').length - (data[data.length - 1] === 0x0a || !data.length ? 1 : 0);
        counts = { added: lines, deleted: 0 };
      }
    }
    remember(counted, file, { size: stat.size, mtimeMs: stat.mtimeMs, counts });
    return counts;
  } catch {
    return {};
  }
}

// Keeps caches keyed by file from growing without bound
function remember<T>(cache: Map<string, T>, key: string, value: T): void {
  if (cache.size >= 5000) cache.clear();
  cache.set(key, value);
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += limit) results.push(...(await Promise.all(items.slice(i, i + limit).map(fn))));
  return results;
}
