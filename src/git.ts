import { execFile } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

export type Status = 'A' | 'M' | 'D' | 'R';

// The mode git gives a submodule, and a folder that is a git repository of its own
export const REPOSITORY = '160000';

export interface ChangedFile {
  path: string;
  oldPath: string;
  status: Status;
  added?: number;
  deleted?: number;
  blob?: string;
  // The mode git gives the file on the new side, such as 100755 for an executable
  mode?: string;
  // A lock file or a file .gitattributes marks as linguist-generated
  generated?: boolean;
}

const LOCK_FILES = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum|flake\.lock|pubspec\.lock|mix\.lock|Podfile\.lock|packages\.lock\.json|deno\.lock|pdm\.lock|pixi\.lock|Package\.resolved|gradle\.lockfile|\.terraform\.lock\.hcl|conda-lock\.yml|renv\.lock)$/;

// Files, at any depth, that decide what a check runs: settings of package managers, wrappers and the tools they fetch,
// toolchains, JVM and Maven options, test runners, and task files
const RUNS = /(^|\/)(\.npmrc|\.yarnrc(\.yml)?|bunfig\.toml|gradlew(\.bat)?|mvnw(\.cmd)?|gradle\/wrapper\/gradle-wrapper\.(jar|properties)|\.mvn\/(wrapper\/maven-wrapper\.(jar|properties)|jvm\.config|maven\.config)|rust-toolchain(\.toml)?|gradle\.properties|\.cargo\/config(\.toml)?|GNUmakefile|[Mm]akefile|[Jj][Uu][Ss][Tt][Ff][Ii][Ll][Ee]|\.justfile|Rakefile|deno\.jsonc?|tox\.ini|noxfile\.py|pixi\.toml|pyproject\.toml|\.pre-commit-config\.yaml)$/;
// Files, at any depth, that decide what a check covers and how strictly, and CI's definitions at the root
const COVERS =
  /(^|\/)(tsconfig[^/]*\.json|\.eslintrc[^/]*|eslint\.config\.[^/]+|biome\.jsonc?|\.prettierrc[^/]*|prettier\.config\.[^/]+|(jest|vitest|playwright|vite)\.config\.[^/]+|\.mocharc\.[^/]+|babel\.config\.[^/]+|\.babelrc[^/]*|setup\.cfg|pytest\.ini|conftest\.py|\.?ruff\.toml|\.?mypy\.ini|\.coveragerc|\.flake8|Cargo\.toml|\.golangci\.yml|build\.gradle(\.kts)?|pom\.xml|[^/]+\.csproj|Directory\.Build\.props|[^/]+\.runsettings|phpunit\.xml(\.dist)?|\.rspec)$|^(\.github\/workflows\/[^/]+|\.gitlab-ci\.yml)$/;
const MANIFESTS = /(^|\/)(package|composer)\.json$/;

const INTERPRETERS = /^(bash|sh|zsh|dash|node|deno|bun|python[0-9.]*|ruby|perl|php|pwsh|powershell)(\.exe)?$/;

// How a file takes part in running checks: it decides what they run, what they cover, or, for package.json and
// composer.json, whichever its changed keys do
export type CheckFileKind = 'runs' | 'covers' | 'manifest';

// The changed files that define how checks run, by their path or the one they were renamed from, with the files
// a command's program names by path (`./scripts/ci.sh`, `cd sub && bin/test`) and added files cmd.exe would run in
// place of a program (`npm.cmd` for `npm test`). `settings` is the path of the workspace's .vscode/settings.json,
// whose terminal environment tasks take.
export function checkDefinitions(files: ChangedFile[], commands: string[], settings: string): { file: ChangedFile; kind: CheckFileKind }[] {
  const programs = new Set<string>();
  const shadows = new Set<string>();
  const unquote = (word: string) => word.replace(/^["']|["']$/g, '').replace(/\\/g, '/');
  for (const command of commands) {
    const m = /^\s*(?:cd\s+(\S+)\s*&&\s*)?(\S+)((?:\s+\S+)*)/.exec(command);
    if (!m) continue;
    const at = (file: string) => path.posix.normalize(path.posix.join(unquote(m[1] ?? '.'), file));
    const program = unquote(m[2]);
    if (program.includes('/')) programs.add(at(program));
    // A script an interpreter runs, such as bash scripts/ci.sh: its first argument that isn't an option
    const script = INTERPRETERS.test(path.posix.basename(program)) ? m[3].trim().split(/\s+/).find((w) => w && !w.startsWith('-')) : undefined;
    if (script) programs.add(at(unquote(script)));
    for (const ext of ['.cmd', '.bat', '.exe', '.com']) shadows.add(at(program + ext));
  }
  const kind = (file: string): CheckFileKind | undefined =>
    file === settings || RUNS.test(file) ? 'runs' : COVERS.test(file) ? 'covers' : MANIFESTS.test(file) ? 'manifest' : undefined;
  return files.flatMap((file) => {
    // A manifest renamed to another name is gone, like a deleted one, and the next one up takes its place
    const renamed = file.status === 'R' ? kind(file.oldPath) : undefined;
    const found =
      kind(file.path) ??
      (renamed === 'manifest' ? 'runs' : renamed) ??
      (programs.has(file.path) || ((file.status === 'A' || file.status === 'R') && shadows.has(file.path)) ? 'runs' : undefined);
    return found ? [{ file, kind: found }] : [];
  });
}

// What changed between two versions of a package.json or composer.json in the keys that decide what checks run (each
// script, and packageManager, old → new) or what they cover, or undefined if none did, with the old and new value of
// each key that decides what runs, as JSON. A version that isn't valid JSON counts as a change to what runs.
export function manifestChanges(file: string, before: string, after: string): { runs: boolean; keys: string[]; values: [string, string, string][] } | undefined {
  const read = (text: string) => {
    try {
      const value = JSON.parse(text || '{}');
      return value && typeof value === 'object' ? value : {};
    } catch {
      return undefined;
    }
  };
  const [a, b] = [read(before), read(after)];
  if (!a || !b) return { runs: true, keys: [], values: [] };
  const differs = (x: unknown, y: unknown) => JSON.stringify(x) !== JSON.stringify(y);
  const json = (v: unknown) => JSON.stringify(v) ?? 'none';
  const scripts = (v: any) => (v.scripts && typeof v.scripts === 'object' ? v.scripts : {});
  const runs = [...new Set([...Object.keys(scripts(a)), ...Object.keys(scripts(b))])].filter((name) => differs(scripts(a)[name], scripts(b)[name]));
  const values = runs.map((name): [string, string, string] => [name, json(scripts(a)[name]), json(scripts(b)[name])]);
  const npm = path.posix.basename(file) === 'package.json';
  if (npm && differs(a.packageManager, b.packageManager)) {
    runs.push(`packageManager ${json(a.packageManager)} → ${json(b.packageManager)}`);
    values.push(['packageManager', json(a.packageManager), json(b.packageManager)]);
  }
  const covers = npm ? ['jest', 'eslintConfig', 'prettier', 'mocha'].filter((key) => differs(a[key], b[key])) : [];
  return runs.length || covers.length ? { runs: runs.length > 0, keys: [...runs, ...covers], values } : undefined;
}

// Which of these paths are lock files or generated, so they can be kept out of the way
export async function generatedPaths(cwd: string, paths: string[], gitDir: string[] = []): Promise<Set<string>> {
  const generated = new Set(paths.filter((p) => LOCK_FILES.test(p)));
  const rest = paths.filter((p) => !generated.has(p));
  if (!rest.length) return generated;
  // Marks from the repository's info/attributes, which no diff shows, aren't trusted: with any rule there, only lock
  // files count
  const info = await git(cwd, [...gitDir, 'rev-parse', '--git-path', 'info/attributes']).then((out) => fs.readFile(path.resolve(cwd, out.trim()), 'utf8')).catch(() => '');
  if (info.split('\n').some((line) => line.trim() && !line.trim().startsWith('#'))) return generated;
  // With -z, each answer is the path, the attribute and its value; the user's attributes file, which no diff shows
  // either and the repository's config can point anywhere, isn't read
  const args = [...gitDir, '-c', 'core.attributesFile=', 'check-attr', '-z', '--stdin', 'linguist-generated'];
  const parts = (await git(cwd, args, rest.join('\0') + '\0').catch(() => '')).split('\0');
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

export function git(cwd: string, args: string[], input?: string, options: { env?: Record<string, string>; timeout?: number; encoding?: BufferEncoding } = {}): Promise<string> {
  const { env, timeout = TIMEOUT, encoding = 'utf8' } = options;
  return new Promise((resolve, reject) => {
    const child = execFile('git', [...PINNED, ...args], { cwd, maxBuffer: 64 * 1024 * 1024, timeout, encoding, env: env && { ...process.env, ...env } }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const message = err.killed ? `git ${args[0]} did not finish within ${timeout / 1000} seconds` : stderr.trim() || err.message;
      reject(Object.assign(new Error(message), { exitCode: typeof err.code === 'number' ? err.code : undefined }));
    });
    // git may exit before reading stdin; its result is reported by the callback above
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

let version: Promise<number[]> | undefined;

// The version of git, such as [2, 41], read once; [0, 0] if it can't be
export function gitVersion(): Promise<number[]> {
  version ??= git(os.homedir(), ['version']).then(
    (out) => (/(\d+)\.(\d+)/.exec(out) ?? ['', '0', '0']).slice(1).map(Number),
    () => [0, 0],
  );
  return version;
}

// Whether git can take attributes from a commit (--attr-source), so a checkout's own .gitattributes can't pick a filter
// for it to run, which needs git 2.41
export function hasAttrSource(version: number[]): boolean {
  return version[0] > 2 || (version[0] === 2 && version[1] >= 41);
}

// Options that make git use the repository's own record of a linked worktree, not the checkout's .git, which whoever
// writes to the checkout can replace with, or point at, a git dir whose config runs programs. The .git of `root`, the
// checkout opened, is trusted, as that record is found through it.
export async function gitDirOptions(root: string, dir: string, trees?: Worktree[]): Promise<string[]> {
  const real = await fs.realpath(dir);
  if (real === (await fs.realpath(root))) return [];
  // Only the main checkout, as the repository records it, keeps its git dir in its own .git
  const main = (trees ?? (await worktreeList(root)))[0];
  if (main && real === (await fs.realpath(main.dir).catch(() => ''))) return [];
  const records = path.join(await commonDir(root), 'worktrees');
  for (const id of await fs.readdir(records).catch(() => [])) {
    // git writes the path of the checkout's .git file, relative to the record with worktree.useRelativePaths
    const gitFile = (await fs.readFile(path.join(records, id, 'gitdir'), 'utf8').catch(() => '')).trim();
    const checkout = gitFile && (await fs.realpath(path.dirname(path.resolve(records, id, gitFile))).catch(() => ''));
    if (checkout === real) return [`--git-dir=${path.join(records, id)}`, `--work-tree=${dir}`];
  }
  throw new Error(`git has no record of the worktree at ${dir}.`);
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
  // Asking git takes long, also where there are none
  if (!(await fs.stat(path.join(root, '.gitmodules')).catch(() => undefined))) return [];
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
  // git lists the main checkout as its git dir when that isn't in it: a submodule's, which records its checkout, or one
  // made with --separate-git-dir, which only the checkout itself knows
  const main = list[0];
  if (main && !(await fs.stat(path.join(main.dir, '.git')).catch(() => undefined))) {
    const [own, common, top] = (await git(root, ['rev-parse', '--git-dir', '--git-common-dir', '--show-toplevel']).catch(() => '')).split('\n');
    if (top && path.resolve(root, own) === path.resolve(root, common)) main.dir = top;
    else main.dir = (await git(main.dir, ['rev-parse', '--show-toplevel']).catch(() => main.dir)).trim();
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
  } catch (e) {
    // git exits with 1 when it doesn't know the name
    if ((e as GitError).exitCode !== 1) throw e;
    throw new Error(`"${ref}" isn't a branch, tag or commit in this repository.`);
  }
}

export async function revParse(root: string, ref: string): Promise<string> {
  return (await git(root, ['rev-parse', rev(ref)])).trim();
}

export async function mergeBase(root: string, base: string, head: string): Promise<string> {
  const args = ['merge-base', rev(base), rev(head)];
  try {
    return (await git(root, args)).trim();
  } catch (e) {
    // git exits with 1 when there is none
    if ((e as GitError).exitCode === 1) throw new Error(`"${base}" and the changes under review have no commit in common, so they can't be compared.`);
    // Says which one isn't there, if that is why
    await commitOf(root, base);
    await commitOf(root, head);
    throw e;
  }
}

export async function show(root: string, sha: string, file: string): Promise<string> {
  const name = `${rev(sha)}:${file}`;
  return (await batched(root, name)) ?? git(root, ['show', name]);
}

export async function catBlob(root: string, sha: string): Promise<string> {
  const name = rev(sha);
  return (await batched(root, name)) ?? git(root, ['cat-file', 'blob', name]);
}

const asked = new Map<string, { name: string; answer: (text: string | undefined) => void }[]>();

// A file's text from a git process that reads all those asked for at the same moment, as for a diff of all changes.
// Undefined for one asked for alone, and for what isn't a file or can't be read.
function batched(root: string, name: string): Promise<string | undefined> {
  // git reads one name a line
  if (/[\r\n]/.test(name)) return Promise.resolve(undefined);
  return new Promise((answer) => {
    const list = asked.get(root) ?? [];
    if (list.push({ name, answer }) > 1) return;
    asked.set(root, list);
    setImmediate(async () => {
      asked.delete(root);
      const texts = list.length > 1 ? await catFiles(root, list.map((a) => a.name)).catch(() => []) : [];
      list.forEach((a, i) => a.answer(texts[i]));
    });
  });
}

async function catFiles(root: string, names: string[]): Promise<(string | undefined)[]> {
  // One character a byte, as git gives sizes in bytes
  const out = await git(root, ['cat-file', '--batch'], names.join('\n') + '\n', { encoding: 'latin1' });
  let at = 0;
  return names.map(() => {
    const line = out.slice(at, out.indexOf('\n', at));
    at += line.length + 1;
    const [, type, size] = /^[0-9a-f]+ (\w+) (\d+)$/.exec(line) ?? [];
    if (!size) return undefined;
    const text = out.slice(at, at + Number(size));
    at += text.length + 1;
    return type === 'blob' ? Buffer.from(text, 'latin1').toString() : undefined;
  });
}

// The blob of each of these paths at a commit, or undefined where it has none. Paths can't hold line breaks.
export async function blobIds(root: string, sha: string, paths: string[]): Promise<(string | undefined)[]> {
  if (!paths.length) return [];
  const out = await git(root, ['cat-file', '--batch-check'], paths.map((p) => `${sha}:${p}\n`).join('')).catch(() => '');
  const lines = out.split('\n');
  return paths.map((_, i) => /^([0-9a-f]+) blob \d+$/.exec(lines[i] ?? '')?.[1]);
}

// Which of these paths, relative to `cwd`, git ignores, or undefined when git can't tell, for example for a path
// inside a submodule. Tracked files are never ignored.
export async function ignoredPaths(cwd: string, paths: string[], gitDir: string[] = []): Promise<Set<string> | undefined> {
  if (!paths.length) return new Set();
  try {
    return new Set((await git(cwd, [...gitDir, 'check-ignore', '--stdin', '-z'], paths.join('\0') + '\0')).split('\0').filter(Boolean));
  } catch (e) {
    // Exit code 1 means none of them is ignored
    return (e as GitError).exitCode === 1 ? new Set() : undefined;
  }
}

interface Hashed {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  id: string;
}

const hashed = new Map<string, Hashed>();

// Ids of files in a worktree that change when the files do, or undefined for ones that are gone. Regular files
// get the blob id git would give them, and with `write` their contents are stored, to diff against later;
// symlinks and submodules get an id of their own. Unchanged files are not hashed again. `global` holds options for git,
// which can change the ids, such as where attributes are read from.
export async function hashObjects(dir: string, files: string[], write: boolean, global: string[] = []): Promise<(string | undefined)[]> {
  const ids: (string | undefined)[] = [];
  const regular: number[] = [];
  // Taken before hashing, so a write while git reads the file can't be cached as the version it hashed
  const stats: Omit<Hashed, 'id'>[] = [];
  await Promise.all(
    files.map(async (file, i) => {
      const full = path.join(dir, file);
      try {
        const stat = await fs.lstat(full);
        if (stat.isSymbolicLink()) ids[i] = `link:${await fs.readlink(full)}`;
        else if (stat.isDirectory()) ids[i] = `submodule:${(await git(full, ['rev-parse', 'HEAD']).catch(() => '')).trim()}`;
        else {
          const known = hashed.get(cacheKey(full, global));
          // A file changed within the same mtime tick as it was hashed can look unchanged, so recent ones are hashed again
          const settled = Date.now() - stat.mtimeMs > 2000;
          // The change time too, which a write can't set back as it can the modification time
          const same = known?.size === stat.size && known.mtimeMs === stat.mtimeMs && known.ctimeMs === stat.ctimeMs && known.ino === stat.ino;
          if (!write && settled && same) ids[i] = known!.id;
          else regular.push(i);
          stats[i] = { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino };
        }
      } catch {
        ids[i] = undefined;
      }
    }),
  );
  if (regular.length) {
    const hash = (paths: string[]) => git(dir, [...global, 'hash-object', ...(write ? ['-w'] : []), '--stdin-paths'], paths.join('\n') + '\n');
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
      if (out[k]) remember(hashed, cacheKey(path.join(dir, files[i]), global), { ...stats[i], id: out[k]! });
    });
  }
  return ids;
}

function cacheKey(file: string, global: string[]): string {
  return [file, ...global].join('\0');
}

export function parseRaw(out: string): ChangedFile[] {
  return readRaw(out.split('\0'))[0];
}

// The raw diff records at the start of `parts`, and where the parts after them begin
function readRaw(parts: string[]): [ChangedFile[], number] {
  const files: ChangedFile[] = [];
  let i = 0;
  while (i < parts.length && parts[i].startsWith(':')) {
    const [, dstMode, , sha, code] = parts[i++].slice(1).split(' ');
    const blob = /^0+$/.test(sha) ? undefined : sha;
    const mode = /^0+$/.test(dstMode) ? undefined : dstMode;
    if (code[0] === 'R' || code[0] === 'C') {
      const oldPath = parts[i++];
      const file = parts[i++];
      files.push(code[0] === 'R' ? { path: file, oldPath, status: 'R', blob, mode } : { path: file, oldPath: file, status: 'A', blob, mode });
    } else {
      const file = parts[i++];
      const status: Status = code[0] === 'A' || code[0] === 'D' ? code[0] : 'M';
      files.push({ path: file, oldPath: file, status, blob, mode });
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

// The untracked files of a checkout. git doesn't look into a folder that is a repository of its own, which counts as one
// file, unless it is one of this repository's worktrees.
async function untrackedFiles(run: Git, cwd: string): Promise<string[]> {
  const files = (await run(['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
  if (!files.some((f) => f.endsWith('/'))) return files;
  const own = await worktreeList(cwd);
  return files.filter((f) => !f.endsWith('/') || !own.some((w) => !path.relative(w.dir, path.join(cwd, f)))).map((f) => f.replace(/\/$/, ''));
}

// The files that differ between `base` and the target. `global` holds options for git calls in the target's checkout.
export async function changedFiles(root: string, base: string, target: { ref?: string; dir?: string }, global: string[] = []): Promise<ChangedFile[]> {
  return (await diffOf(root, base, target, global)).files;
}

// The same with the patch hunksIn reads. Options and the environment override configuration that would merge, move, hide
// or reword hunks.
export function changedFilesAndPatch(root: string, base: string, target: { ref?: string; dir?: string }, global: string[] = []): Promise<{ files: ChangedFile[]; patch: string }> {
  const lines = ['-U0', '--inter-hunk-context=0', '--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/'];
  return diffOf(root, base, target, global, lines);
}

// `lines` holds the options for a patch. git makes it while it counts the lines, as one process would do both in turn.
async function diffOf(root: string, base: string, target: { ref?: string; dir?: string }, global: string[], lines?: string[]): Promise<{ files: ChangedFile[]; patch: string }> {
  const cwd = target.dir ?? root;
  const run: Git = (args, input, options) => git(cwd, [...global, ...args], input, options);
  const range = target.ref ? [rev(base), rev(target.ref)] : [rev(base)];
  const diff = (options: string[], env?: Record<string, string>) =>
    run(['-c', 'core.quotePath=false', 'diff', ...options, '-M', '--ignore-submodules=none', ...range], undefined, { env: { ...env, GIT_DIFF_OPTS: '' } });
  const both = (env?: Record<string, string>) => Promise.all([diff(['--raw', '--numstat', '-z', '--no-abbrev'], env), lines ? diff(lines, env) : '']);
  const [[out, patch], untracked] = await Promise.all([target.dir ? worktreeDiff(run, cwd, global, both) : both(), target.dir ? untrackedFiles(run, cwd) : []]);
  const parts = out.split('\0');
  const [raw, end] = readRaw(parts);
  const stats = parseNumstat(parts.slice(end).join('\0'));
  const files = raw.map((f) => ({ ...f, ...stats.get(f.path) }));
  if (!target.dir) return { files, patch };
  const [counts, fileMode] = await Promise.all([
    mapLimit(untracked, 16, (file) => lineCount(path.join(cwd, file))),
    untracked.length > 0 && run(['config', '--bool', 'core.fileMode']).then((out) => out.trim() !== 'false', () => true),
  ]);
  const modes = await mapLimit(untracked, 16, (file) => addedMode(path.join(cwd, file), fileMode));
  const deleted = new Map(files.map((f, i) => [f.path, i] as const).filter(([, i]) => files[i].status === 'D'));
  untracked.forEach((file, k) => {
    const gone = deleted.get(file);
    // Removed from the index and written again: one changed file, not a deletion and an addition
    if (gone !== undefined) files[gone] = { ...files[gone], status: 'M', added: counts[k].added, mode: modes[k] };
    else files.push({ path: file, oldPath: file, status: 'A', ...counts[k], mode: modes[k] });
  });
  return { files, patch };
}

// A change git shows as one `@@` section of a `-U0` diff: `added` lines on the new side from `start`, or with none, a
// deletion after line `start`. A hunk without added or deleted lines is a binary, empty, mode-only or only renamed file.
export interface Hunk {
  start: number;
  added: number;
  deleted: number;
  // A hash of its removed and added lines, which stays the same when the hunk only moves
  id?: string;
  // Its lines differ only in leading or trailing whitespace, which VS Code's diff doesn't mark by default
  whitespace?: true;
  // Its removed and added lines, kept only for the files asked for, and the line the removed ones start at
  lines?: { removed: string[]; added: string[]; from: number };
  // Its file's header changes the mode, as for a rename that also makes it executable
  mode?: true;
}

// The hunks of each changed file in a patch, by its path. A file the patch lacks or whose header can't be read is one hunk
// over all its lines. The hunks of the files in `keep` keep their lines.
export function hunksIn(patch: string, files: ChangedFile[], keep = new Set<string>()): Map<string, Hunk[]> {
  const found = parsePatch(patch);
  return new Map(
    files.map((f) => {
      const p = found.get(f.path);
      // A file removed from the index and written again is only a deletion in the patch
      if (!p?.hunks || p.deleted !== (f.status === 'D')) return [f.path, [{ start: f.added ? 1 : 0, added: f.added ?? 0, deleted: f.deleted ?? 0 }]];
      const mode = p.mode ? { mode: true as const } : {};
      if (!p.hunks.length) return [f.path, [{ start: 0, added: 0, deleted: 0, ...mode }]];
      return [f.path, p.hunks.map(({ lines, ...h }) => ({ ...h, ...mode, ...(keep.has(f.path) && { lines }) }))];
    }),
  );
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// The hunks of each file in a patch, by its new path or, if it was deleted, its old one; no hunks for a file with a
// header that can't be read
function parsePatch(out: string): Map<string, { deleted: boolean; mode?: boolean; hunks?: Hunk[] }> {
  const found = new Map<string, { deleted: boolean; mode?: boolean; hunks?: Hunk[] }>();
  let file: { line: string; from?: string; to?: string; deleted: boolean; mode?: boolean; header: boolean; hunks?: Hunk[] } | undefined;
  // The lines of the hunk being read, and the line its removed ones start at
  let body: { removed: string[]; added: string[] } | undefined;
  let from: number | undefined;
  const close = () => {
    const hunk = file?.hunks?.[file.hunks.length - 1];
    const lines = body;
    // Reset even when there is no hunk to give the lines to, after a header that couldn't be read
    body = undefined;
    if (!lines || !hunk) return;
    const { removed, added } = lines;
    hunk.id = createHash('sha1').update(JSON.stringify(lines)).digest('hex');
    hunk.lines = { ...lines, from: from! };
    if (removed.length && removed.length === added.length && removed.every((l, i) => l.trim() === added[i].trim())) hunk.whitespace = true;
  };
  const finish = () => {
    close();
    const name = file && (file.to ?? file.from ?? gitLinePath(file.line));
    if (!file || name === undefined) return;
    const known = found.get(name);
    // A file that changed type is a deletion and an addition of the same path
    const hunks = known && known.hunks && file.hunks ? [...known.hunks, ...file.hunks] : known ? undefined : file.hunks;
    found.set(name, { deleted: file.deleted && (known?.deleted ?? true), mode: file.mode || known?.mode, hunks });
  };
  for (const line of out.split('\n')) {
    if (line.startsWith('diff --git ')) {
      finish();
      file = { line: line.slice('diff --git '.length), deleted: false, header: true, hunks: [] };
    } else if (!file) {
      continue;
    } else if (line.startsWith('@@')) {
      close();
      file.header = false;
      const m = HUNK.exec(line);
      if (!m) file.hunks = undefined;
      else file.hunks?.push({ start: Number(m[3]), added: Number(m[4] ?? 1), deleted: Number(m[2] ?? 1) });
      body = { removed: [], added: [] };
      from = m ? Number(m[1]) : undefined;
    } else if (body) {
      if (line.startsWith('-')) body.removed.push(line.slice(1));
      else if (line.startsWith('+')) body.added.push(line.slice(1));
    } else if (file.header) {
      // Lines of the hunks are only read after the first @@, so a removed line starting with -- isn't taken for a header
      if (line.startsWith('--- ')) file.from = patchPath(line.slice(4), 'a/');
      else if (line.startsWith('+++ ')) file.to = patchPath(line.slice(4), 'b/');
      else if (line.startsWith('rename to ')) file.to ??= unquote(line.slice('rename to '.length));
      else if (line.startsWith('rename from ')) file.from ??= unquote(line.slice('rename from '.length));
      else if (line.startsWith('deleted file mode ')) file.deleted = true;
      else if (line.startsWith('old mode ') || line.startsWith('new mode ')) file.mode = true;
    }
  }
  finish();
  return found;
}

// The path on a ---/+++ line, without the tab git adds after one with a space, or undefined for /dev/null
function patchPath(text: string, prefix: string): string | undefined {
  const name = unquote(text.endsWith('\t') ? text.slice(0, -1) : text);
  if (name === '/dev/null') return undefined;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

// The path on a `diff --git a/<path> b/<path>` line of a file that kept its name, such as a binary or mode-only change
function gitLinePath(line: string): string | undefined {
  const quoted = /^("(?:[^"\\]|\\.)*")/.exec(line);
  if (quoted) return patchPath(quoted[1], 'a/');
  const length = (line.length - 5) / 2;
  const name = line.slice(2, 2 + length);
  return line === `a/${name} b/${name}` ? name : undefined;
}

const ESCAPED: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

// A path as git writes it, C-quoted when it has a double quote, a backslash or a control character
function unquote(text: string): string {
  if (!text.startsWith('"') || !text.endsWith('"')) return text;
  const bytes: number[] = [];
  for (let i = 1; i < text.length - 1; i++) {
    if (text[i] !== '\\') {
      const char = String.fromCodePoint(text.codePointAt(i)!);
      bytes.push(...Buffer.from(char));
      i += char.length - 1;
    } else if (/[0-7]/.test(text[i + 1])) {
      bytes.push(parseInt(text.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(ESCAPED[text[++i]] ?? text.charCodeAt(i));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

// The mode `git add` would give an untracked file: a symlink, an executable by its owner's bit unless the repository
// ignores modes, or a regular file
async function addedMode(file: string, fileMode: boolean): Promise<string | undefined> {
  const stat = await fs.lstat(file).catch(() => undefined);
  if (!stat) return undefined;
  if (stat.isSymbolicLink()) return '120000';
  if (stat.isDirectory()) return REPOSITORY;
  return fileMode && stat.mode & 0o100 ? '100755' : '100644';
}

type Git = (args: string[], input?: string, options?: { env?: Record<string, string> }) => Promise<string>;

// Clears the assume-unchanged and skip-worktree marks, which keep files out of a diff, in Prereview's own index, once
// `diff` no longer uses it, and returns whether there were any
async function unhide(git: Git, env: Record<string, string>, diff: Promise<unknown>): Promise<boolean> {
  // A lowercase tag means assume-unchanged, S or s skip-worktree
  const entries = (await git(['ls-files', '-v', '-z'], undefined, { env })).split('\0').filter(Boolean);
  const assumed = entries.filter((e) => /^[a-z]/.test(e)).map((e) => e.slice(2));
  const skipped = entries.filter((e) => /^[Ss]/.test(e)).map((e) => e.slice(2));
  if (!assumed.length && !skipped.length) return false;
  await diff;
  // Two calls, since one with both flags clears only assume-unchanged
  if (assumed.length) await git(['update-index', '--no-assume-unchanged', '-z', '--stdin'], assumed.join('\0') + '\0', { env });
  if (!skipped.length) return true;
  // In a sparse checkout, files outside it are marked skip-worktree and would all show as deleted. git still clears
  // the mark on files that are on disk, and the agent can claim a sparse checkout, so files whose index entry
  // differs from HEAD, which those outside a real one never do, are cleared too. A deleted one stays hidden.
  let clear = skipped;
  if ((await git(['config', '--bool', 'core.sparseCheckout']).catch(() => '')).trim() === 'true') {
    // Without a HEAD to compare with, every mark is cleared
    const differ = await git(['diff', '--cached', '--name-only', '--no-renames', '-z', 'HEAD'], undefined, { env }).then(
      (out) => new Set(out.split('\0')),
      () => undefined,
    );
    if (differ) clear = skipped.filter((file) => differ.has(file));
  }
  if (clear.length) await git(['update-index', '--no-skip-worktree', '-z', '--stdin'], clear.join('\0') + '\0', { env });
  return assumed.length + clear.length > 0;
}

// Runs a diff of a worktree on Prereview's own index, with the files the worktree's index hides shown. It rarely hides
// any, so the diff doesn't wait to know, and runs again if it did.
function worktreeDiff<T>(run: Git, cwd: string, global: string[], diff: (env?: Record<string, string>) => Promise<T>): Promise<T> {
  return withOwnIndex(cwd, global, async (index) => {
    const first = diff(index);
    if (!index) return first;
    const [out, hidden] = await Promise.all([first, unhide(run, index, first)]);
    return hidden ? diff(index) : out;
  });
}

const indexes = new Map<string, Promise<string>>();
let links = 0;

// The index file of a checkout, as git names it with these global options, asked once
export function indexFile(cwd: string, global: string[] = []): Promise<string> {
  const key = [cwd, ...global].join('\0');
  let found = indexes.get(key);
  if (!found) {
    found = git(cwd, [...global, 'rev-parse', '--git-path', 'index']).then((out) => path.resolve(cwd, out.trim()));
    indexes.set(key, found);
    // Asked again after a failure
    found.catch(() => indexes.get(key) === found && indexes.delete(key));
  }
  return found;
}

// Runs git on a hard link to the worktree's index, or a copy if the link fails. A working-tree diff writes refreshed
// file stats to the index it reads, which takes index.lock and can make an agent's `git add` or `git commit` fail at
// that moment. Git replaces the index file rather than writing into it, so the link stays a snapshot.
async function withOwnIndex<T>(cwd: string, global: string[], run: (env?: Record<string, string>) => Promise<T>): Promise<T> {
  let index: string;
  try {
    // Global options, such as a git dir, can say where the index is
    index = await indexFile(cwd, global);
  } catch {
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

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += limit) results.push(...(await Promise.all(items.slice(i, i + limit).map(fn))));
  return results;
}
