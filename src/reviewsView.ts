import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { Worktree, branches, commonDir, defaultBase, git, submodules, worktreeList } from './git';
import { FileError, ReviewData, ThreadStatus, countStatuses, describeFileError, fileError, pairLabel, parseReview, readPair, tildify } from './model';

export interface ReviewEntry {
  filePath: string;
  root: string;
  data: ReviewData;
  counts: Record<ThreadStatus, number>;
  // Set when the file can't be read; `data` then only holds what it compares, if that could be found
  error?: FileError;
  // The submodule the review is of, relative to the repository
  submodule?: string;
}

// A branch checked out in another worktree, such as an agent's, that has no review yet
export interface Suggestion {
  branch: string;
  dir: string;
  root: string;
}

// The reviews of a repository: in its own .prereview folder, and in those of its other worktrees, except their
// reviews of the working tree, which only show that worktree's changes. Files that can't be read are all listed.
export async function listReviews(root: string, trees?: Worktree[]): Promise<ReviewEntry[]> {
  trees ??= await worktreeList(root).catch(() => []);
  const lists = await Promise.all(reviewDirs(root, trees).map((dir) => readReviews(root, dir)));
  return lists.flatMap((entries, i) => (i === 0 ? entries : entries.filter((e) => !e.data.base || e.data.target !== null)));
}

// The reviews of a repository and of its checked-out submodules, and the folders they are kept in
export async function allReviews(root: string, trees?: Worktree[]): Promise<{ entries: ReviewEntry[]; dirs: string[] }> {
  trees ??= await worktreeList(root).catch(() => []);
  const subs = await submodules(root).catch(() => []);
  const subTrees = await Promise.all(subs.map((sub) => worktreeList(path.join(root, sub)).catch(() => [])));
  const lists = await Promise.all([listReviews(root, trees), ...subs.map((sub, i) => listReviews(path.join(root, sub), subTrees[i]))]);
  return {
    entries: lists.flatMap((entries, i) => (i === 0 ? entries : entries.map((e) => ({ ...e, submodule: subs[i - 1] })))),
    dirs: [...reviewDirs(root, trees), ...subs.flatMap((sub, i) => reviewDirs(path.join(root, sub), subTrees[i]))],
  };
}

// The checkout a review is looked at from: the repository, or the submodule of it whose review file this is
export async function reviewRoot(root: string, filePath: string): Promise<string> {
  const subs = await submodules(root).catch(() => []);
  if (!subs.length) return root;
  const own = await commonDir(path.dirname(path.dirname(filePath))).catch(() => undefined);
  for (const sub of subs) if (own && own === (await commonDir(path.join(root, sub)).catch(() => undefined))) return path.join(root, sub);
  return root;
}

function reviewDirs(root: string, trees: Worktree[]): string[] {
  return [root, ...trees.map((w) => w.dir).filter((dir) => !!path.relative(dir, root))];
}

async function readReviews(root: string, worktree: string): Promise<ReviewEntry[]> {
  const dir = path.join(worktree, '.prereview');
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const entries: ReviewEntry[] = [];
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    const filePath = path.join(dir, name);
    let text: string;
    try {
      text = await fs.readFile(filePath, 'utf8');
    } catch {
      continue;
    }
    try {
      const data = parseReview(text);
      entries.push({ filePath, root, data, counts: countStatuses(data.threads) });
    } catch (e) {
      const pair = readPair(text);
      const data = { title: '', description: '', base: pair?.base ?? '', target: pair?.target ?? null, threads: [] };
      entries.push({ filePath, root, data, counts: countStatuses([]), error: fileError(e as Error, text) });
    }
  }
  return entries;
}

// What a review compares, or its file name when that can't be read from it, and in which submodule
export function entryLabel(entry: ReviewEntry): string {
  const label = entry.data.base ? pairLabel(entry.data) : path.basename(entry.filePath);
  return entry.submodule ? `${entry.submodule}: ${label}` : label;
}

export function countsLabel(counts: Record<ThreadStatus, number>): string {
  return (
    [
      counts.awaitingYou && `${counts.awaitingYou} awaiting you`,
      counts.awaitingAgent && `${counts.awaitingAgent} awaiting agent`,
      counts.resolved && `${counts.resolved} resolved`,
    ]
      .filter(Boolean)
      .join(' · ') || 'No comments yet'
  );
}

function icon(counts: Record<ThreadStatus, number>): vscode.ThemeIcon {
  if (counts.awaitingYou) return new vscode.ThemeIcon('comment-unresolved', new vscode.ThemeColor('list.warningForeground'));
  if (counts.awaitingAgent) return new vscode.ThemeIcon('comment-discussion', new vscode.ThemeColor('charts.purple'));
  if (counts.resolved) return new vscode.ThemeIcon('pass', new vscode.ThemeColor('charts.green'));
  return new vscode.ThemeIcon('git-pull-request');
}

type Item = ReviewEntry | Suggestion;

export class ReviewsView implements vscode.TreeDataProvider<Item>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  // Fires after every re-read of the review files, which the tree's own event doesn't tell apart from other changes
  private readonly reread = new vscode.EventEmitter<void>();
  readonly onDidRead = this.reread.event;
  private watchers: vscode.FileSystemWatcher[] = [];
  private watched = '';
  private timer?: NodeJS.Timeout;
  private version = 0;
  roots: readonly string[] = [];
  // What the list was last drawn with
  private shown?: string;
  entries: ReviewEntry[] = [];
  suggestions: Suggestion[] = [];
  active?: string;

  async setRoots(roots: string[]): Promise<void> {
    if (roots.length === this.roots.length && roots.every((root, i) => root === this.roots[i])) return;
    this.roots = roots;
    await this.refresh();
  }

  setActive(filePath: string | undefined): void {
    this.active = filePath;
    this.redraw();
  }

  async refresh(): Promise<void> {
    const version = ++this.version;
    const repositories = await Promise.all(this.roots.map(async (root) => {
      const trees = await worktreeList(root).catch(() => []);
      const [{ entries, dirs }, gitDir] = await Promise.all([
        allReviews(root, trees),
        git(root, ['rev-parse', '--git-common-dir']).then((out) => path.resolve(root, out.trim()), () => path.join(root, '.git')),
      ]);
      // Other worktrees' branches without a review, except the default branch, which reviews compare with
      const unreviewed = trees.filter((w) => w.branch && w.dir !== root && !entries.some((e) => !e.submodule && e.data.target === w.branch));
      const base = unreviewed.length ? defaultBase(await branches(root).catch(() => [])) : undefined;
      const suggestions = unreviewed.filter((w) => w.branch !== base).map((w) => ({ branch: w.branch!, dir: w.dir, root }));
      return { entries, dirs, gitDir, suggestions };
    }));
    if (version !== this.version) return;
    this.watch([...new Set(repositories.flatMap((repo) => repo.dirs))], [...new Set(repositories.map((repo) => repo.gitDir))]);
    const entries = new Map<string, ReviewEntry>();
    const suggestions = new Map<string, Suggestion>();
    for (const repo of repositories) {
      for (const entry of repo.entries) {
        // A worktree or submodule can show up through more than one registered checkout.
        if (!entries.has(entry.filePath) || !path.relative(path.dirname(path.dirname(entry.filePath)), entry.root)) entries.set(entry.filePath, entry);
      }
      for (const suggestion of repo.suggestions) if (!suggestions.has(suggestion.dir)) suggestions.set(suggestion.dir, suggestion);
    }
    this.entries = [...entries.values()];
    this.suggestions = [...suggestions.values()];
    this.redraw();
    this.reread.fire();
  }

  // Drawing the list again gives each item a new command, and a click on an item drawn before is lost, which is likely
  // over a slow remote connection. So the list is only drawn again when something on it changed. Commands are left
  // out: the review's data can change without changing what the item shows.
  private redraw(): void {
    const shown = JSON.stringify(this.getChildren().map((item) => ({ ...this.getTreeItem(item), command: undefined, root: item.root })));
    if (shown === this.shown) return;
    this.shown = shown;
    this.changed.fire();
  }

  // The review folders of all worktrees, and the repository's list of worktrees, which agents add and remove
  private watch(dirs: string[], gitDirs: string[]): void {
    const key = JSON.stringify([dirs, gitDirs]);
    if (key === this.watched) return;
    this.watched = key;
    for (const watcher of this.watchers) watcher.dispose();
    const schedule = () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.refresh(), 300);
    };
    const patterns = [
      ...dirs.map((dir) => new vscode.RelativePattern(dir, '.prereview/*.json')),
      ...gitDirs.map((dir) => new vscode.RelativePattern(dir, 'worktrees/*')),
    ];
    this.watchers = patterns.map((pattern) => {
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      watcher.onDidChange(schedule);
      watcher.onDidCreate(schedule);
      watcher.onDidDelete(schedule);
      return watcher;
    });
  }

  getChildren(item?: Item): Item[] {
    return item ? [] : [...this.entries, ...this.suggestions];
  }

  getTreeItem(item: Item): vscode.TreeItem {
    if (!('filePath' in item)) {
      const suggestion = new vscode.TreeItem(`Review ${item.branch}`);
      suggestion.id = `suggestion:${item.dir}`;
      suggestion.description = `worktree at ${tildify(item.dir)}`;
      suggestion.tooltip = `${item.branch} is checked out in ${item.dir}. Start a review of it.`;
      suggestion.iconPath = new vscode.ThemeIcon('add');
      suggestion.contextValue = 'suggestion';
      suggestion.command = { command: 'prereview.reviewWorktree', title: 'Start Review', arguments: [item] };
      return suggestion;
    }
    const entry = item;
    const pair = entryLabel(entry);
    const active = entry.filePath === this.active;
    const tree = new vscode.TreeItem(entry.data.title || pair);
    tree.id = entry.filePath;
    tree.description = [active && 'active', this.roots.length > 1 && vscode.workspace.asRelativePath(entry.root, true), entry.data.title && pair, entry.error ? "can't be read" : turn(entry.counts)].filter(Boolean).join(' · ');
    tree.tooltip = entry.error
      ? `${path.basename(entry.filePath)} ${describeFileError(entry.error)}.\n${entry.error.message}`
      : `${entry.data.title ? `${entry.data.title}\n` : ''}${pair}\n${countsLabel(entry.counts)}\n${tildify(entry.filePath)}`;
    tree.iconPath = entry.error ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground')) : icon(entry.counts);
    tree.contextValue = 'review';
    tree.command = { command: 'prereview.switchReview', title: 'Open Review', arguments: [entry] };
    return tree;
  }

  dispose(): void {
    this.version++;
    clearTimeout(this.timer);
    for (const watcher of this.watchers) watcher.dispose();
    this.changed.dispose();
    this.reread.dispose();
  }
}

// Whose move it is in a review
function turn(counts: Record<ThreadStatus, number>): string | undefined {
  if (counts.awaitingYou) return `your turn · ${counts.awaitingYou} waiting`;
  if (counts.awaitingAgent) return "agent's turn";
  if (counts.resolved) return 'all resolved';
  return undefined;
}
