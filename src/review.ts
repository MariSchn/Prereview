import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { Changes, CodePlace, DELETED, changesAt, filesAt, idsAt, placeOf, versionOf } from './code';
import { orderFiles } from './fileTree';
import { ChangedFile, Hunk, REPOSITORY, catBlob, commitOf, generatedPaths, git, gitVersion, hunksIn, ignoredPaths, indexFile, revParse, show, worktreeList } from './git';
import { Handoff } from './handoff';
import {
  Comment,
  Decision,
  FileError,
  REVIEWER,
  ReviewData,
  ReviewDocument,
  Thread,
  commentKey,
  describeFileError,
  fileError,
  follow,
  isInside,
  isSameReview,
  lineMap,
  locate,
  matchesAt,
  newComment,
  newId,
  pairLabel,
  parseReview,
  readPair,
  reviewFilePath,
  serializeReview,
  suggestions,
  unlinked,
} from './model';
import { Plan } from './plan';
import { Progress } from './progress';
import { listReviews } from './reviewsView';
import { anchorsKey, checkPinsKey, checkRunsKey, clearState, commentedKey, lastReadKey, readKey, seenKey, viewedKey } from './state';
import { existingFiles, readingRank, steps } from './walkthrough';

export const SCHEME = 'prereview';
// The id of a version git stores, which a deleted file, a symlink or a submodule hasn't
const BLOB = /^[0-9a-f]{40,64}$/;
// Git writes to .git all the time (objects, logs); only refs, the index, excludes and worktrees affect a review.
const GIT_STATE = /^\.git\/(HEAD$|packed-refs$|index$|info\/exclude$|refs\/|reftable\/|worktrees\/[^/]+(\/(HEAD|index))?$)/;
// Ask git again where branches point at least this often, in case a ref changed somewhere not watched
const REFS_TTL = 10_000;
// How often, and how long apart, a review file that can't be read is looked at before a change to it fails, as an agent
// may be writing it
const READ_TRIES = 5;
const READ_PAUSE = 200;
// How long after git failed it is asked again, doubled each time, and how many times
const RETRY_PAUSE = 2000;
const RETRIES = 5;

// Shown in place of a submodule, or a folder that is a git repository of its own, at one of its commits
const repositoryText = (commit: string) => `A git repository of its own${commit && `, at commit ${commit}`}.\nIts files aren't part of this review.\n`;

export class GitContentProvider implements vscode.TextDocumentContentProvider {
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const { root, file, ref, blob, commit } = JSON.parse(uri.query);
    // Git deletes versions nothing points to after a while, two weeks by default
    if (blob) return catBlob(root, blob).catch(() => "Prereview can't show this version of the file. Git may have deleted it since.\n");
    if (commit !== undefined) return repositoryText(commit);
    if (!ref) return '';
    return show(root, ref, file).catch(async () => {
      try {
        await commitOf(root, ref);
      } catch (e) {
        return `Prereview can't show this file: ${(e as Error).message}\n`;
      }
      // A file the commit doesn't have shows as empty
      return revParse(root, `${ref}:${file}`).then(repositoryText, () => '');
    });
  }

  refreshOpen(): void {
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme === SCHEME) this.changed.fire(doc.uri);
    }
  }
}

export const contentProvider = new GitContentProvider();

async function writeReview(filePath: string, data: ReviewData): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, '.gitignore'), '*\n');
  await replaceFile(filePath, serializeReview(data));
}

// Replaces the review file in one step, so neither an agent reading it meanwhile nor a crash finds half of it
async function replaceFile(filePath: string, text: string): Promise<void> {
  const next = `${filePath}.${newId()}.tmp`;
  try {
    await fs.writeFile(next, text);
    // Windows doesn't replace a file another program has open
    await fs.rename(next, filePath).catch(() => fs.writeFile(filePath, text));
  } finally {
    await fs.rm(next, { force: true });
  }
}

// Finds the review file of a pair, in any worktree, or creates it, and returns its path. A review of a branch
// checked out in another worktree goes in that worktree, where the agent working there may write it.
export async function createReview(root: string, base: string, target: string | null, state: vscode.Memento): Promise<string> {
  const trees = await worktreeList(root).catch(() => []);
  const existing = (await listReviews(root, trees)).find((e) => e.data.base === base && e.data.target === target);
  if (existing) return existing.filePath;
  const dir = (target && trees.find((w) => w.branch === target)?.dir) || root;
  const filePath = await reviewFilePath(dir, base, target);
  try {
    await fs.access(filePath);
  } catch {
    // What is kept of an earlier review at this path, which ended without Finish, isn't about this one
    clearState(filePath, state);
    await writeReview(filePath, { id: newId(), title: '', description: '', base, target, threads: [] });
  }
  return filePath;
}

export async function deleteReview(filePath: string, state: vscode.Memento): Promise<void> {
  await fs.rm(filePath, { force: true });
  clearState(filePath, state);
}

export type Side = 'head' | 'base';

export interface Location {
  file: string;
  side: Side;
}

export interface Position {
  start: number;
  end: number;
  outdated: boolean;
}

export type ViewState = 'viewed' | 'updated' | 'unviewed';

export interface ReviewChange {
  external: boolean;
}

interface Source {
  text: string;
  lines: string[];
}

// A version of a file and the file now, with which line of `after` each line of `before` is
type Compared = { before: string[]; after: string[]; map: Int32Array } | undefined;

// The hunks a refresh worked out, and what from
interface HunksLoaded {
  key?: string;
  hunks?: Map<string, Hunk[]>;
  error?: string;
}

// What a refresh found, or why it couldn't tell. Without `hunks`, what they are worked out from is as before.
interface Loaded {
  changes?: { at: CodePlace; files: ChangedFile[]; blobs: Map<string, string>; version?: string; index?: string | null; hunks?: HunksLoaded };
  error?: string;
}

export class Review implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<ReviewChange>();
  readonly onDidChange = this.changed.event;
  // Fires after every refresh, also one that found nothing new to show
  private readonly refreshed = new vscode.EventEmitter<void>();
  readonly onDidRefresh = this.refreshed.event;
  private readonly watcher: vscode.FileSystemWatcher;
  private readonly fileWatcher?: vscode.FileSystemWatcher;
  private readonly listeners: vscode.Disposable[];
  private targetWatcher?: vscode.FileSystemWatcher;
  private timer?: NodeJS.Timeout;
  private flushed?: Promise<void>;
  private firstEvent = 0;
  // File events since the last refresh: in .git, on the review file, and paths in the worktree under review
  private events = { git: false, review: false, paths: new Set<string>() };
  // Whether git ignores a path in the worktree under review; cleared when ignore rules change
  private ignored = new Map<string, boolean>();
  // The index of the checkout under review, relative to .git, null for a review of commits, which no index changes, and
  // undefined while that isn't known
  private ownIndex?: string | null;
  // How long the last full refresh took; refreshes wait longer when they are slow
  private cost = 0;
  // Code changed while the window was in the background; refresh once it is back
  private stale = false;
  // The next try after git failed, and how many there were
  private retryTimer?: NodeJS.Timeout;
  private retries = 0;
  private refsChanged = true;
  private refsChecked = 0;
  private refsWatched?: Promise<boolean>;
  private shown = new Map<string, string>();
  private sourcesVersion = 0;
  private editTimer?: NodeJS.Timeout;
  private hintTimer?: NodeJS.Timeout;
  private edits = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  // Refreshes, one at a time. They ask git outside `queue`, so actions such as a comment don't wait for git.
  private refreshes: Promise<unknown> = Promise.resolve();
  private pendingRefresh?: Promise<void>;
  // Versions of files that actions noted while a refresh asked git, which replace what it found
  private noted?: Map<string, string>;
  private warnings = new Set<string>();
  private disposed = false;
  // Where the code is, once git said so
  private at: CodePlace = { baseSha: '', checkedOutHere: false, gitDir: [], global: [] };
  private positions = new Map<string, Position>();
  private sources = new Map<string, Source | undefined>();
  // Where each thread was last placed, to start from after a restart
  private hints: Record<string, [number, number]>;
  private pendingViewed = new Map<string, boolean>();
  private snapshot?: string;
  private pair?: string;
  private lastRead?: string;
  // Whether the review file was gone when last looked for
  private gone = false;
  // When Prereview first saw each agent comment without a time of its own; '' for the ones that were already
  // there when the review was first opened
  private seen?: Record<string, string>;
  // When the reviewer last looked at each thread
  private looked: Record<string, string>;
  // The version of a thread's file when the reviewer last commented in it
  private commented: Record<string, { file: string; id: string }>;
  private generated = new Set<string>();
  private generatedFor?: string;
  // What takes back each resolve, reopen and viewed tick of the reviewer, the last one at the end
  private undos: (() => Promise<void>)[] = [];
  // What the hunks were worked out for, and a count of the times that changed
  private hunksFor?: string;
  private hunksVersion = 0;
  // Comparisons of a version of a file with its saved version, by both ids
  private readonly comparisons = new Map<string, Promise<Compared>>();
  // Parts of the review with a class of their own, which use what isn't private here
  readonly progress: Progress;
  readonly plan: Plan;
  readonly handoff: Handoff;
  files: ChangedFile[] = [];
  // The version of each changed file, of those a refresh needed or that were noted since
  blobs = new Map<string, string>();
  // The hunks of each changed file, worked out while the walkthrough has steps
  hunks?: Map<string, Hunk[]>;
  coverageError?: string;
  changesError?: string;
  // Set while the review file can't be read; `data` then still holds what was last read from it
  fileError?: FileError;
  // The code's version, if the refresh needed the ids of all changed files; checks tell from it whether they are about
  // the code as it is
  version?: string;

  private constructor(
    readonly root: string,
    readonly filePath: string,
    public data: ReviewData,
    readonly state: vscode.Memento,
  ) {
    this.watcher = this.watch(root);
    // A review kept in another worktree changes there, whatever that worktree has checked out
    this.fileWatcher = isInside(filePath, root) ? undefined : this.watch(path.dirname(filePath));
    this.hints = state.get<Record<string, [number, number]>>(anchorsKey(filePath)) ?? {};
    this.seen = state.get(seenKey(filePath));
    this.looked = state.get(readKey(filePath)) ?? {};
    this.commented = state.get(commentedKey(filePath)) ?? {};
    this.progress = new Progress(this);
    this.plan = new Plan(this);
    this.handoff = new Handoff(this);
    this.listeners = [
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length) this.edited(e.document.uri);
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => this.edited(doc.uri)),
      vscode.window.onDidChangeWindowState((window) => {
        if (!window.focused || !this.stale) return;
        this.stale = false;
        void this.queueRefresh();
      }),
    ];
  }

  static async open(root: string, base: string, target: string | null, state: vscode.Memento): Promise<Review> {
    return Review.load(await createReview(root, base, target, state), state, root);
  }

  // `root` is the repository checkout the review is looked at from, which isn't where the file is when it was
  // kept in the worktree of the branch under review
  static async load(filePath: string, state: vscode.Memento, root = path.dirname(path.dirname(filePath))): Promise<Review> {
    const text = await fs.readFile(filePath, 'utf8');
    const last = state.get<ReviewData>(lastReadKey(filePath));
    let data: ReviewData;
    try {
      data = parseReview(text);
      // The first refresh then puts back comments an agent dropped while the review wasn't open
      if (last && isSameReview(last, data)) data = last;
    } catch (e) {
      // Open it on what was last read from it, or at least on what it compares, until the file is fixed
      const pair = readPair(text);
      if (!last && !pair) throw new Error(`${path.basename(filePath)} ${describeFileError(fileError(e as Error, text))}.`);
      data = last ?? { title: '', description: '', base: pair!.base, target: pair!.target, threads: [] };
    }
    const review = new Review(root, filePath, data, state);
    await review.refresh();
    return review;
  }

  get baseSha(): string {
    return this.at.baseSha;
  }

  private get targetSha(): string | undefined {
    return this.at.targetSha;
  }

  get targetDir(): string | undefined {
    return this.at.dir;
  }

  get checkedOutHere(): boolean {
    return this.at.checkedOutHere;
  }

  get targetLabel(): string {
    return this.data.target ?? 'working tree';
  }

  get title(): string {
    return pairLabel(this.data);
  }

  // What the hunks were worked out from, which changes with any changed file
  get hunksKey(): string | undefined {
    return this.hunksFor;
  }

  // Reads everything again, including where the branches point
  refresh(): Promise<void> {
    this.refsChanged = true;
    return this.queueRefresh();
  }

  // A refresh that hasn't started yet covers later requests. One that has started may miss what changed since,
  // so another is queued after it.
  private queueRefresh(): Promise<void> {
    if (this.pendingRefresh) return this.pendingRefresh;
    const next: Promise<void> = this.refreshes.then(async () => {
      if (this.pendingRefresh === next) this.pendingRefresh = undefined;
      await this.refreshOnce();
    });
    this.refreshes = next.catch(() => undefined);
    this.pendingRefresh = next;
    return next;
  }

  // Asks git what changed, then shows it once the actions waiting by then are done
  private async refreshOnce(): Promise<void> {
    if (this.disposed) return;
    const started = Date.now();
    this.noted = new Map();
    const loaded: Loaded = {};
    try {
      // The review file as it is now, for what it compares and its walkthrough; it is read again to show it
      const text = await fs.readFile(this.filePath, 'utf8').catch(() => undefined);
      await this.loadChanges((text !== undefined && this.parse(text)) || this.data, loaded);
    } catch (e) {
      loaded.error = (e as Error).message;
    }
    await this.enqueue(async () => {
      if (this.disposed) return;
      const warnings: string[] = [];
      this.apply(loaded);
      // Once the target's worktree is known, so absolute paths into it are made relative
      try {
        this.read(await this.reviewText());
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') warnings.push(`Could not read ${path.basename(this.filePath)}: ${(e as Error).message}`);
      }
      if (loaded.error !== undefined) warnings.push(loaded.error);
      for (const warning of warnings) {
        if (!this.warnings.has(warning)) vscode.window.showWarningMessage(`Prereview: ${unlinked(warning)}`);
      }
      this.warnings = new Set(warnings);
      await this.reanchor();
      this.remember();
      this.cost = Date.now() - started;
      this.announce(true);
      this.refreshed.fire();
      this.retry();
    });
  }

  // Asks git again a while after it failed, as nothing else may set off a refresh
  private retry(): void {
    clearTimeout(this.retryTimer);
    if (this.changesError === undefined) this.retries = 0;
    else if (this.retries < RETRIES) this.retryTimer = setTimeout(() => void this.refresh(), RETRY_PAUSE * 2 ** this.retries++);
  }

  // Runs the refresh that is due, as after a change to the code a moment ago or while the window was in the background,
  // so what is noted of the code is what the agent finds
  async catchUp(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.flushed = this.flush();
    }
    await this.flushed;
    if (this.stale || this.changesError !== undefined) {
      this.stale = false;
      void this.queueRefresh();
    }
    await this.refreshes;
  }

  // Takes over what a refresh found. When git failed, the review stays on what it said last.
  private apply(loaded: Loaded): void {
    const noted = this.noted;
    this.noted = undefined;
    const { changes } = loaded;
    this.changesError = loaded.error;
    this.version = changes?.version;
    if (!changes) {
      this.refsChanged = true;
      return;
    }
    const { targetSha, targetDir } = this;
    this.at = changes.at;
    if (this.targetSha !== targetSha) contentProvider.refreshOpen();
    if (this.targetDir !== targetDir) {
      this.targetWatcher?.dispose();
      this.targetWatcher = !this.disposed && this.targetDir && !isInside(this.targetDir, this.root) ? this.watch(this.targetDir) : undefined;
    }
    this.files = changes.files;
    this.ownIndex = changes.index;
    for (const [file, id] of noted ?? []) changes.blobs.set(file, id);
    this.blobs = changes.blobs;
    const { hunks } = changes;
    if (!hunks) return;
    if (hunks.key !== this.hunksFor) this.hunksVersion++;
    this.hunksFor = hunks.key;
    this.hunks = hunks.hunks;
    this.coverageError = hunks.error;
  }

  // Notes a file's version, also for a refresh asking git now, which may have found an older one
  private setBlob(file: string, id: string): void {
    this.blobs.set(file, id);
    this.noted?.set(file, id);
  }

  private parse(text: string): ReviewData | undefined {
    try {
      return parseReview(text, { roots: this.roots() });
    } catch {
      return undefined;
    }
  }

  // Picks up a change to the review file alone, without asking git anything
  private reload(): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed) return;
      const text = await this.reviewText().catch(() => undefined);
      if (text === undefined) return;
      this.read(text);
      this.coverSteps();
      await this.reanchor(new Set());
      this.remember();
      this.announce(true);
    });
  }

  // Tells the views about a change, unless nothing they show is different. Unrelated file activity triggers
  // refreshes too, and redrawing the views each time makes them flicker.
  announce(external: boolean): void {
    const snapshot = JSON.stringify([
      this.data,
      this.fileError,
      this.files,
      this.changesError,
      this.baseSha,
      this.targetSha,
      this.targetDir,
      this.viewed(),
      this.looked,
      this.handoff.at,
      this.hunksVersion,
      this.coverageError,
      [...this.blobs],
      [...this.pendingViewed],
      [...this.positions],
      this.sourcesVersion,
      this.undos.length,
      this.progress.shown,
      this.plan.shown,
    ]);
    if (snapshot === this.snapshot) return;
    this.snapshot = snapshot;
    this.changed.fire({ external });
  }

  async addThread(
    location: { file?: string; side?: 'base'; startLine?: number; endLine?: number; step?: string; explain?: boolean; decision?: string },
    body: string,
  ): Promise<void> {
    const { file, side, startLine, endLine, step, explain, decision } = location;
    const text = file && startLine !== undefined ? await this.text(file, side) : undefined;
    const snippet = text?.split(/\r?\n/).slice(startLine! - 1, endLine).join('\n');
    let id = '';
    await this.update((doc) => (id = doc.addThread({ file, side, startLine, endLine, snippet, step, explain, decision }, newComment(body))));
    this.noteCommented(id, file, side);
  }

  async reply(id: string, body: string, resolve = false): Promise<void> {
    let resolves = false;
    await this.update((doc) => {
      resolves = resolve && doc.data.threads.find((t) => t.id === id)?.resolved === false;
      doc.addComment(id, newComment(body));
      if (resolve) doc.setResolved(id, true);
    });
    // Undo reopens the thread and keeps the reply
    if (resolves) this.undoable(() => this.update((doc) => doc.setResolved(id, false)));
    this.markRead([id]);
    const thread = this.data.threads.find((t) => t.id === id);
    this.noteCommented(id, thread?.file, thread?.side);
  }

  // The option the reviewer chose for a decision the agent left: a reply on the thread about it, open again for the
  // agent, or a new thread on its code. The thread is looked up as the change is written, so a second click while the
  // first is saved isn't another thread.
  async choose(decision: Decision, option: string): Promise<void> {
    const { id: decided, code } = decision;
    const text = code?.startLine !== undefined ? await this.text(code.file) : undefined;
    const snippet = text?.split(/\r?\n/).slice(code!.startLine! - 1, code!.endLine).join('\n');
    let id = '';
    await this.update((doc) => {
      const thread = doc.data.threads.find((t) => t.decision === decided);
      if (!thread) return (id = doc.addThread({ file: code?.file, startLine: code?.startLine, endLine: code?.endLine, snippet, decision: decided }, newComment(option)));
      id = thread.id;
      // A second click on the option chosen last adds nothing
      if ([...thread.comments].reverse().find((c) => decision.options.includes(c.body.trim()))?.body.trim() === option) return;
      doc.addComment(id, newComment(option));
      doc.setResolved(id, false);
    });
    this.markRead([id]);
    this.noteCommented(id, code?.file);
  }

  async setResolved(id: string, resolved: boolean): Promise<void> {
    // Read from the file as the change is written, so a second click while the first is saved isn't another step
    let changes = false;
    await this.update((doc) => {
      changes = doc.data.threads.find((t) => t.id === id)?.resolved !== resolved;
      doc.setResolved(id, resolved);
    });
    if (changes) this.undoable(() => this.update((doc) => doc.setResolved(id, !resolved)));
    this.markRead([id]);
  }

  get canUndo(): boolean {
    return this.undos.length > 0;
  }

  // Takes back the last resolve, reopen or viewed tick
  async undo(): Promise<void> {
    const undo = this.undos.pop();
    try {
      await undo?.();
    } finally {
      this.announce(false);
    }
  }

  undoable(undo: () => Promise<void>): void {
    this.undos.push(undo);
    this.announce(false);
  }

  // When a comment was written, or for an agent comment without a time, when Prereview first saw it
  commentTime(thread: Thread, comment: Comment): string | undefined {
    return comment.createdAt ?? (this.seen?.[commentKey(thread.id, comment.id)] || undefined);
  }

  // Whether an agent comment arrived since the reviewer last looked at its thread, by when Prereview first saw it, as
  // an agent's times can be in another time zone or off
  isNew(thread: Thread, comment: Comment): boolean {
    return comment.author !== REVIEWER && (this.seen?.[commentKey(thread.id, comment.id)] ?? '') > (this.looked[thread.id] ?? '');
  }

  unread(thread: Thread): number {
    return thread.comments.filter((c) => this.isNew(thread, c)).length;
  }

  // Whether a suggestion in the thread can be applied: its lines are in a checked-out file and unchanged
  canApply(thread: Thread): boolean {
    return !!this.targetDir && !!thread.file && thread.side !== 'base' && this.position(thread)?.outdated === false;
  }

  // Files in the order to read them: the walkthrough's, then the order of Changed Files
  ordered(files: ChangedFile[]): ChangedFile[] {
    return orderFiles(files, readingRank(steps(this.data)));
  }

  // Which of these paths, outside the diff, are files in the version under review
  filesAt(paths: string[]): Promise<Set<string>> {
    return existingFiles(this.root, { dir: this.targetDir, ref: this.targetSha }, paths);
  }

  markRead(ids: string[]): void {
    const now = new Date().toISOString();
    const unread = ids.filter((id) => {
      const thread = this.data.threads.find((t) => t.id === id);
      return thread && this.unread(thread);
    });
    if (!unread.length) return;
    for (const id of unread) this.looked[id] = now;
    void this.state.update(readKey(this.filePath), this.looked);
    this.announce(false);
  }

  // Replaces a thread's lines with a comment's suggested code, saves the file and resolves the thread
  async applySuggestion(threadId: string, commentId: string): Promise<void> {
    const thread = this.data.threads.find((t) => t.id === threadId);
    const code = suggestions(thread?.comments.find((c) => c.id === commentId)?.body ?? '')[0];
    const pos = thread && this.position(thread);
    if (!thread?.file || code === undefined || !pos) return;
    if (!this.canApply(thread) || !this.targetDir) {
      throw new Error(pos.outdated ? 'The lines this suggestion replaces have changed since. Apply it by hand.' : 'Suggestions can only be applied to checked-out files.');
    }
    const uri = vscode.Uri.file(path.join(this.targetDir, thread.file));
    const doc = await vscode.workspace.openTextDocument(uri);
    // The file may have changed since the thread's position was worked out
    const source = this.source(thread);
    for (let line = pos.start - 1; line < pos.end; line++) {
      if (!source || line >= doc.lineCount || doc.lineAt(line).text !== source[line]) {
        throw new Error(`${thread.file} changed since the review was last updated. Try again in a moment.`);
      }
    }
    const edit = new vscode.WorkspaceEdit();
    // An empty suggestion removes the lines, line breaks included
    const end = code || pos.end >= doc.lineCount ? doc.lineAt(pos.end - 1).range.end : new vscode.Position(pos.end, 0);
    edit.replace(uri, new vscode.Range(pos.start - 1, 0, end.line, end.character), code);
    if (!(await vscode.workspace.applyEdit(edit)) || !(await doc.save())) throw new Error(`Couldn't change ${thread.file}.`);
    await this.reply(threadId, 'Applied the suggestion.', true);
  }

  // The version of a thread's file from when the reviewer last commented in it, next to the current one, if it changed since
  sinceCommentUris(thread: Thread): [vscode.Uri, vscode.Uri] | undefined {
    const at = this.commented[thread.id];
    const file = at && this.files.find((f) => f.path === at.file);
    return file && this.blobs.get(file.path) !== at.id ? this.sinceUris(file.path, at.id) : undefined;
  }

  // Notes the version of the file a comment was just left on. The comment is saved by then, so it doesn't wait for git
  // here or fail with it.
  private noteCommented(threadId: string, file?: string, side?: 'base'): void {
    const changed = file && side !== 'base' && this.files.find((f) => f.path === file);
    if (!changed) return;
    this.enqueue(async () => {
      const id = (await this.noteVersions([changed])).get(changed.path);
      if (!id || id === DELETED) return;
      this.commented[threadId] = { file: changed.path, id };
      void this.state.update(commentedKey(this.filePath), this.commented);
    }).catch(() => undefined);
  }

  editComment(threadId: string, commentId: string, body: string): Promise<void> {
    if (!body.trim()) return Promise.reject(new Error("A comment can't be empty. Delete it instead."));
    return this.update((doc) => {
      const comment = doc.data.threads.find((t) => t.id === threadId)?.comments.find((c) => c.id === commentId);
      if (comment && comment.author !== REVIEWER) throw new Error('Only your own comments can be edited.');
      doc.editComment(threadId, commentId, body);
    });
  }

  deleteComment(threadId: string, commentId: string): Promise<void> {
    return this.update((doc) => doc.deleteComment(threadId, commentId));
  }

  // Writes the lines every thread is on now to the review file, so the agent finds them where they are
  syncLines(): Promise<void> {
    const moved = this.data.threads.some((t) => {
      const pos = this.positions.get(t.id);
      return pos && t.startLine !== undefined && !this.unsaved(t) && (pos.start !== t.startLine || pos.end !== t.endLine);
    });
    return moved && !this.fileError ? this.update(() => undefined) : Promise.resolve();
  }

  position(thread: Thread): Position | undefined {
    if (thread.startLine === undefined) return undefined;
    return this.positions.get(thread.id) ?? { start: thread.startLine, end: thread.endLine ?? thread.startLine, outdated: true };
  }

  source(thread: Thread): string[] | undefined {
    return thread.file ? this.sources.get(sourceKey(thread.file, thread.side))?.lines : undefined;
  }

  headUri(file: string): vscode.Uri {
    return this.targetDir ? vscode.Uri.file(path.join(this.targetDir, file)) : this.gitUri(file, { ref: this.data.target! });
  }

  baseUri(file: string): vscode.Uri {
    return this.gitUri(this.oldPath(file), { ref: this.baseSha });
  }

  threadUri(thread: Thread): vscode.Uri | undefined {
    if (!thread.file) return undefined;
    return thread.side === 'base' ? this.baseUri(thread.file) : this.headUri(thread.file);
  }

  diffUris(file: ChangedFile): [vscode.Uri, vscode.Uri] {
    const left = file.status === 'A' ? this.gitUri(file.path) : this.gitUri(file.oldPath, { ref: this.baseSha });
    if (file.status === 'D') return [left, this.gitUri(file.path)];
    if (file.mode === REPOSITORY) return [left, this.gitUri(file.path, { commit: (this.blobs.get(file.path) ?? '').replace('submodule:', '') })];
    return [left, this.headUri(file.path)];
  }

  diffTitle(file: ChangedFile): string {
    return `${path.posix.basename(file.path)} (${this.title})`;
  }

  sinceViewedUris(file: ChangedFile): [vscode.Uri, vscode.Uri] | undefined {
    const seen = this.viewed()[file.path];
    return seen ? this.sinceUris(file.path, seen) : undefined;
  }

  // A version of a file by its id, empty for one git doesn't store, such as a symlink's, next to the current one. A file
  // that left the diff is as it is in the base.
  sinceUris(file: string, id = ''): [vscode.Uri, vscode.Uri] {
    const changed = this.files.find((f) => f.path === file);
    const version = changed?.mode === REPOSITORY && id ? { commit: id.replace('submodule:', '') } : BLOB.test(id) ? { blob: id } : {};
    return [this.gitUri(file, version), changed ? this.diffUris(changed)[1] : this.baseUri(file)];
  }

  // Every document a review diff can show for a file, as URI strings
  documentsOf(file: ChangedFile): string[] {
    const uris = [...this.diffUris(file), ...(this.sinceViewedUris(file) ?? [])];
    return [...new Set(uris.map((uri) => uri.toString()))];
  }

  // The changed file a document belongs to, on either side of any review diff
  fileOf(uri: vscode.Uri): ChangedFile | undefined {
    if (uri.scheme === SCHEME) {
      const { ref, file } = JSON.parse(uri.query);
      if (ref && ref === this.baseSha) return this.files.find((f) => f.oldPath === file && f.status !== 'A');
      return this.files.find((f) => f.path === file);
    }
    if (uri.scheme === 'file' && this.targetDir) {
      const file = path.relative(this.targetDir, uri.fsPath).split(path.sep).join('/');
      return this.files.find((f) => f.path === file && f.status !== 'D');
    }
    return undefined;
  }

  // Where a comment left in a document belongs. Only the old and new version of a changed file take comments;
  // the empty side of an added or deleted file and the snapshot in "since viewed" diffs don't.
  commentLocation(uri: vscode.Uri): Location | undefined {
    if (uri.scheme === SCHEME) {
      const { ref, file } = JSON.parse(uri.query);
      if (ref && ref === this.baseSha) {
        const f = this.files.find((f) => f.oldPath === file && f.status !== 'A');
        return f && { file: f.path, side: 'base' };
      }
      if (ref && !this.targetDir && ref === this.data.target) {
        const f = this.files.find((f) => f.path === file && f.status !== 'D');
        return f && { file: f.path, side: 'head' };
      }
      return undefined;
    }
    const f = this.fileOf(uri);
    return f && { file: f.path, side: 'head' };
  }

  viewState(file: ChangedFile): ViewState {
    const pending = this.pendingViewed.get(file.path);
    if (pending !== undefined) return pending ? 'viewed' : 'unviewed';
    const seen = this.viewed()[file.path];
    if (!seen) return 'unviewed';
    return this.blobs.get(file.path) === seen ? 'viewed' : 'updated';
  }

  async setViewed(files: ChangedFile[], viewed: boolean): Promise<void> {
    const before = await this.applyViewed(files, viewed);
    // Puts back the versions noted before, so a file changed since it was viewed shows that again
    if (before) this.undoable(() => this.restoreViewed(before));
  }

  // Ticks or unticks files, and returns the versions noted before if that changed any
  applyViewed(files: ChangedFile[], viewed: boolean): Promise<[string, string | undefined][] | undefined> {
    // Show the new state right away, so a refresh that finishes first does not briefly undo the checkbox.
    for (const f of files) this.pendingViewed.set(f.path, viewed);
    let saved = false;
    return this.enqueue(async () => {
      try {
        const all = { ...this.viewed() };
        const before = files.map((f): [string, string | undefined] => [f.path, all[f.path]]);
        if (viewed) {
          for (const [file, id] of await this.noteVersions(files)) all[file] = id;
        } else {
          for (const f of files) delete all[f.path];
        }
        // VS Code takes the value at once and stores it after, so other actions don't wait for that
        void this.state.update(this.viewedKey, all);
        saved = true;
        return before.some(([file, id]) => all[file] !== id) ? before : undefined;
      } finally {
        for (const f of files) {
          if (this.pendingViewed.get(f.path) === viewed) this.pendingViewed.delete(f.path);
        }
        // A failed save leaves nothing different to show, but the checkbox that was clicked needs to be put back
        if (!saved) this.snapshot = undefined;
        this.announce(false);
      }
    });
  }

  restoreViewed(entries: [string, string | undefined][]): Promise<void> {
    return this.enqueue(async () => {
      const all = { ...this.viewed() };
      for (const [file, id] of entries) {
        if (id) all[file] = id;
        else delete all[file];
      }
      void this.state.update(this.viewedKey, all);
      // A refresh since the untick dropped the versions of files that weren't viewed
      const viewed = this.files.filter((f) => all[f.path] && !this.blobs.has(f.path));
      for (const [file, id] of await idsAt(this.at, viewed, false)) this.setBlob(file, id);
      this.announce(false);
    });
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    clearTimeout(this.retryTimer);
    this.shown.clear();
    clearTimeout(this.editTimer);
    if (this.hintTimer) {
      clearTimeout(this.hintTimer);
      this.saveHints();
    }
    this.watcher.dispose();
    this.fileWatcher?.dispose();
    this.targetWatcher?.dispose();
    for (const listener of this.listeners) listener.dispose();
    this.changed.dispose();
    this.refreshed.dispose();
  }

  private gitUri(file: string, query: { ref?: string; blob?: string; commit?: string } = {}): vscode.Uri {
    const fsPath = vscode.Uri.file(path.join(this.targetDir ?? this.root, file)).path;
    return vscode.Uri.from({ scheme: SCHEME, path: fsPath, query: JSON.stringify({ root: this.root, file, ...query }) });
  }

  private get viewedKey(): string {
    return viewedKey(this.filePath);
  }

  private viewed(): Record<string, string> {
    return this.state.get<Record<string, string>>(this.viewedKey) ?? {};
  }

  // The versions of these files as they are now, without those that went away, kept in git to compare with later
  async noteVersions(files: ChangedFile[]): Promise<Map<string, string>> {
    const ids = await idsAt(this.at, files, true);
    for (const [file, id] of ids) this.setBlob(file, id);
    return ids;
  }

  // Asks git what changed for the review file `data`, into `loaded`, without changing what the review shows
  private async loadChanges(data: ReviewData, loaded: Loaded): Promise<void> {
    let { at } = this;
    // Branches only move with a write in .git, so edits to the code don't need git to look them up again. Where
    // git keeps its refs outside the folder watched, as in a linked worktree, they are looked up every time.
    this.refsWatched ??= this.gitWatched();
    const pair = `${data.base}\n${data.target}`;
    if (this.refsChanged || pair !== this.pair || Date.now() - this.refsChecked > REFS_TTL || !(await this.refsWatched)) {
      // Cleared first, so a write in .git while git is asked counts for the next refresh
      this.refsChanged = false;
      at = await placeOf(this.root, data, await gitVersion());
      this.pair = pair;
      this.refsChecked = Date.now();
    }
    const changes: Changes = steps(data).length ? await changesAt(this.root, at) : { files: await filesAt(this.root, at) };
    // A review closed meanwhile asks git nothing more
    if (this.disposed) return;
    const files = changes.files.sort((a, b) => a.path.localeCompare(b.path));
    const paths = files.map((f) => f.path);
    // Ids are needed of all files after a hand-off and with a walkthrough or checks, also ones only pinned or run, and
    // otherwise of viewed files, files with threads to compare, and repositories, which show theirs
    const viewed = this.viewed();
    const commented = new Set(Object.values(this.commented).map((c) => c.file));
    const { state } = this;
    const checks = [data.checks, state.get<string[]>(checkPinsKey(this.root)), Object.keys(state.get<object>(checkRunsKey(this.filePath)) ?? {})];
    const all = !!this.handoff.at || steps(data).length > 0 || checks.some((list) => list?.length);
    const [blobs, generated, index] = await Promise.all([
      idsAt(at, all ? files : files.filter((f) => viewed[f.path] || commented.has(f.path) || f.mode === REPOSITORY), false),
      // An edit to a changed .gitattributes can mark other files
      paths.join('\n') === this.generatedFor && !paths.some((p) => path.posix.basename(p) === '.gitattributes') ? this.generated : generatedPaths(at.dir ?? this.root, paths, at.gitDir).catch(() => new Set<string>()),
      at.dir ? indexFile(at.dir, at.global).then((file) => this.inGitDir(file), () => undefined) : null,
    ]);
    this.generated = generated;
    this.generatedFor = paths.join('\n');
    for (const f of files) if (generated.has(f.path)) f.generated = true;
    const version = all ? versionOf(at, files, blobs) : undefined;
    loaded.changes = { at, files, blobs, version, index, hunks: this.loadHunks(data, changes, blobs, at) };
  }

  // Works out the hunks while the walkthrough has steps, unless no file, mode, version, line or merge-base changed.
  // Without a patch, the rest of the review shows as it is.
  private loadHunks(data: ReviewData, { files, patch, error }: Changes, blobs: Map<string, string>, at: CodePlace): HunksLoaded | undefined {
    // A file can change after git's diff and before it gets its id, so the diff counts as well
    const lines = createHash('sha1').update(patch ?? '').digest('hex');
    const key = steps(data).length
      ? JSON.stringify([at.baseSha, at.targetSha, at.dir, lines, files.map((f) => [f.path, f.oldPath, f.status, f.mode, f.added, blobs.get(f.path) ?? f.blob])])
      : undefined;
    // After an error, they are worked out again
    if (key === this.hunksFor && !this.coverageError) return undefined;
    if (!key) return {};
    if (patch === undefined) return { key, error };
    // The lines of every file but generated ones, to find same edits, moved code and what looks mechanical
    const keep = new Set(files.filter((f) => !f.generated).map((f) => f.path));
    return { key, hunks: hunksIn(patch, files, keep) };
  }

  // Steps read from a write to the review file alone get their hunks from a full refresh, which isn't awaited, as this
  // runs in the queue the refresh joins
  private coverSteps(): void {
    if (steps(this.data).length && !this.hunks && !this.coverageError) void this.queueRefresh();
  }

  private read(text: string): void {
    try {
      this.data = parseReview(text, { roots: this.roots() });
      this.fileError = undefined;
      this.note();
    } catch (e) {
      this.fileError = fileError(e as Error, text);
    }
  }

  // Notes when agent comments without a time of their own show up
  private note(): void {
    const first = !this.seen;
    const seen = (this.seen ??= {});
    const now = new Date().toISOString();
    let changed = first;
    for (const t of this.data.threads) {
      for (const c of t.comments) {
        const key = commentKey(t.id, c.id);
        if (c.author === REVIEWER || key in seen) continue;
        seen[key] = first ? '' : now;
        changed = true;
      }
    }
    if (changed) void this.state.update(seenKey(this.filePath), seen);
  }

  // Folders an agent's absolute paths may point into, the target's worktree first since it can be inside the repository
  private roots(): string[] {
    return this.targetDir && this.targetDir !== this.root ? [this.targetDir, this.root] : [this.root];
  }

  // Keeps what was last read, to open the review on it while the file can't be read
  private remember(): void {
    if (this.fileError) return;
    const text = JSON.stringify(this.data);
    if (text === this.lastRead) return;
    this.lastRead = text;
    void this.state.update(lastReadKey(this.filePath), this.data);
  }

  // The review file as it is now, with the comments of the reviewer that a write from outside dropped put back
  private async reviewText(): Promise<string> {
    let text: string;
    try {
      text = await fs.readFile(this.filePath, 'utf8');
    } catch (e) {
      this.gone = true;
      throw e;
    }
    let doc: ReviewDocument;
    try {
      doc = new ReviewDocument(text, { roots: this.roots() });
    } catch {
      return text;
    }
    // A file that is back is a new review, which the comments of the one before don't belong in
    const restored = this.gone ? 0 : doc.restore(this.data);
    this.gone = false;
    if (!restored) return text;
    text = doc.toString();
    await replaceFile(this.filePath, text);
    const comments = restored === 1 ? 'a comment of yours' : `${restored} of your comments`;
    void vscode.window.showWarningMessage(`Prereview: the review file was saved without ${comments}, probably by an agent that hadn't read ${restored === 1 ? 'it' : 'them'} yet. Prereview put ${restored === 1 ? 'it' : 'them'} back.`);
    return text;
  }

  // The review file to change
  private async document(): Promise<ReviewDocument> {
    for (let tries = 1; ; tries++) {
      const text = await this.reviewText();
      try {
        return new ReviewDocument(text, { roots: this.roots() });
      } catch (e) {
        if (tries < READ_TRIES) {
          await new Promise((resolve) => setTimeout(resolve, READ_PAUSE));
          continue;
        }
        this.fileError = fileError(e as Error, text);
        this.announce(false);
        throw new Error(`${path.basename(this.filePath)} ${describeFileError(this.fileError)}, so the change was not saved.`);
      }
    }
  }

  update(edit: (doc: ReviewDocument) => void): Promise<void> {
    return this.enqueue(async () => {
      const doc = await this.document();
      edit(doc);
      this.keepLines(doc);
      const next = doc.toString();
      await replaceFile(this.filePath, next);
      this.read(next);
      this.coverSteps();
      await this.reanchor(new Set());
      this.remember();
      // The file watcher reports this write too; by then there is nothing new to show
      this.announce(false);
    });
  }

  // Writes the lines each thread is on now, and the code of threads the agent opened without it
  private keepLines(doc: ReviewDocument): void {
    for (const t of doc.data.threads) {
      if (!t.file || t.startLine === undefined || this.unsaved(t)) continue;
      const pos = this.positions.get(t.id);
      if (pos && (pos.start !== t.startLine || pos.end !== t.endLine)) doc.setLines(t.id, pos.start, pos.end);
      const lines = this.sources.get(sourceKey(t.file, t.side))?.lines;
      const start = pos?.start ?? t.startLine;
      if (t.snippet === undefined && lines && start <= lines.length && !pos?.outdated) {
        doc.setSnippet(t.id, lines.slice(start - 1, pos?.end ?? t.endLine).join('\n'));
      }
    }
  }

  // The agent reads the file on disk, so lines in a file with unsaved edits would point it at the wrong code
  private unsaved(t: Thread): boolean {
    return t.side !== 'base' && !!t.file && this.unsavedFile(t.file);
  }

  private unsavedFile(file: string): boolean {
    if (!this.targetDir) return false;
    const uri = vscode.Uri.file(path.join(this.targetDir, file)).toString();
    return vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.toString() === uri);
  }

  // Resolves once the work queued so far is done, such as a refresh still asking git after the review was closed
  idle(): Promise<void> {
    return Promise.all([this.refreshes, this.queue]).then(() => undefined);
  }

  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private watch(dir: string): vscode.FileSystemWatcher {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, '**/*'));
    const record = (uri: vscode.Uri) => this.record(dir, uri);
    watcher.onDidChange(record);
    watcher.onDidCreate(record);
    watcher.onDidDelete(record);
    return watcher;
  }

  // Notes what a file event can change. Only the worktree under review shows uncommitted changes; a branch
  // that isn't checked out only changes with writes in .git.
  private record(dir: string, uri: vscode.Uri): void {
    if (this.disposed) return;
    const rel = path.relative(dir, uri.fsPath).split(path.sep).join('/');
    // VS Code may spell the path differently, such as the drive letter in lower case
    if (!path.relative(this.filePath, uri.fsPath)) this.events.review = true;
    else if (dir === this.root && rel.startsWith('.git/')) {
      if (!GIT_STATE.test(rel) || !this.mayChange(rel.slice('.git/'.length))) return;
      // An ignored file that gets added is tracked from then on
      if (rel === '.git/info/exclude' || rel.endsWith('/index')) this.ignored.clear();
      this.events.git = true;
    } else {
      const file = this.targetDir && path.relative(this.targetDir, uri.fsPath).split(path.sep).join('/');
      if (!file || file.startsWith('..') || path.isAbsolute(file) || /^(\.git|\.prereview)(\/|$)/.test(file)) return;
      if (/(^|\/)\.gitignore$/.test(file)) this.ignored.clear();
      if (this.ignored.get(file)) return;
      this.events.paths.add(file);
    }
    this.schedule();
  }

  // Waits for a pause in file activity, but not indefinitely, and longer when refreshing is slow
  private schedule(): void {
    const now = Date.now();
    if (!this.timer) this.firstEvent = now;
    clearTimeout(this.timer);
    // Only changes to code wait longer when refreshing is slow; a reply in the review file is just read
    const code = this.events.git || this.events.paths.size > 0;
    const pause = code ? Math.max(300, this.cost * 2) : 300;
    const longest = code ? Math.max(1500, this.cost * 4) : 300;
    this.timer = setTimeout(() => (this.flushed = this.flush()), Math.max(0, Math.min(pause, this.firstEvent + longest - now)));
  }

  private async flush(): Promise<void> {
    this.timer = undefined;
    const { git, review, paths } = this.events;
    this.events = { git: false, review: false, paths: new Set() };
    if (this.ignored.size > 5000) this.ignored.clear();
    const unknown = [...paths].filter((file) => !this.ignored.has(file));
    let unsure = false;
    if (unknown.length && this.targetDir) {
      const ignored = await ignoredPaths(this.targetDir, unknown, this.at.gitDir);
      // Without an answer from git, they count as changes this time, and git is asked again next time
      if (ignored) for (const file of unknown) this.ignored.set(file, ignored.has(file));
      else unsure = true;
    }
    if (this.disposed) return;
    const code = git || unsure || [...paths].some((file) => this.ignored.get(file) === false);
    if (git) this.refsChanged = true;
    // In the background, only the review file is read, so agent replies still show up and notify
    if (code && !vscode.window.state.focused) this.stale = true;
    else if (code) return void this.queueRefresh();
    if (review) void this.reload();
  }

  // Whether a write to this path in .git can change what the review compares: an index only if it is the checkout's under
  // review, and refs only if they are named as git looks up the base or target, as a branch, tag or remote branch, or
  // hold them, as a folder git removes with the last branch in it. A working-tree review compares with HEAD, whose
  // branch can be any.
  private mayChange(name: string): boolean {
    if (name === 'index' || /^worktrees\/[^/]+\/index$/.test(name)) return this.ownIndex === undefined || name === this.ownIndex;
    if (!name.startsWith('refs/') || this.data.target === null) return true;
    const refs = [this.data.base, this.data.target].flatMap((n) => (n ? [`refs/${n}`, `refs/tags/${n}`, `refs/heads/${n}`, `refs/remotes/${n}`] : []));
    return refs.some((ref) => ref === name || ref.startsWith(`${name}/`) || name.startsWith(`${ref}/`));
  }

  // A path relative to the .git folder the watcher sees, or undefined for one outside it
  private inGitDir(file: string): string | undefined {
    const rel = path.relative(path.join(this.root, '.git'), file);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : undefined;
  }

  // Whether git's own folders are the .git folder the watcher sees
  private async gitWatched(): Promise<boolean> {
    const dirs = (await git(this.root, ['rev-parse', '--absolute-git-dir', '--git-common-dir']).catch(() => '')).trim().split('\n');
    const own = path.join(this.root, '.git');
    return dirs.length === 2 && dirs.every((dir) => !path.relative(own, path.resolve(this.root, dir)));
  }

  // Threads move with the code while it is edited, before it is saved
  private edited(uri: vscode.Uri): void {
    if (this.disposed || uri.scheme !== 'file' || !this.targetDir) return;
    const key = sourceKey(path.relative(this.targetDir, uri.fsPath).split(path.sep).join('/'));
    if (!this.sources.has(key)) return;
    this.edits.add(key);
    clearTimeout(this.editTimer);
    this.editTimer = setTimeout(() => {
      const edits = this.edits;
      this.edits = new Set();
      void this.enqueue(async () => {
        if (!this.disposed && (await this.reanchor(edits))) this.announce(false);
      });
    }, 150);
  }

  // Puts every thread on the lines it is about now, following it from where it was in the file's previous
  // version, and the walkthrough's entries on theirs. Files in `only` are read again and the others reused; without
  // `only`, all are read.
  async reanchor(only?: Set<string>): Promise<boolean> {
    const sources = new Map<string, Source | undefined>();
    const source = async (file: string, side?: 'base') => {
      const key = sourceKey(file, side);
      if (!sources.has(key)) {
        const reuse = only && !only.has(key) && this.sources.has(key);
        sources.set(key, reuse ? this.sources.get(key) : await this.readSource(file, side));
      }
      return sources.get(key);
    };
    const positions = new Map<string, Position>();
    for (const t of this.data.threads) {
      if (!t.file || t.startLine === undefined) continue;
      positions.set(t.id, this.anchor(t, this.sources.get(sourceKey(t.file, t.side)), await source(t.file, t.side)));
    }
    // Hunks come from git, which reads the disk, so entries in a file with unsaved edits are placed in it as saved
    const saved = new Map<string, Promise<string[] | undefined>>();
    const placed = await this.progress.place(async (file) => {
      if (!this.unsavedFile(file)) return (await source(file))?.lines;
      if (!saved.has(file)) saved.set(file, this.savedLines(file));
      return saved.get(file);
    });
    const read = sources.size !== this.sources.size || [...sources].some(([key, source]) => source?.text !== this.sources.get(key)?.text);
    const changed = read || placed || !samePositions(positions, this.positions);
    if (read) this.sourcesVersion++;
    this.sources = sources;
    this.positions = positions;
    if (changed) {
      clearTimeout(this.hintTimer);
      this.hintTimer = setTimeout(() => this.saveHints(), 1000);
    }
    return changed;
  }

  private anchor(t: Thread, before: Source | undefined, after: Source | undefined): Position {
    const known = this.positions.get(t.id);
    const hint = this.hints[t.id];
    const stored = hint ? { start: hint[0], end: hint[1] } : { start: t.startLine!, end: t.endLine ?? t.startLine! };
    if (!after) return { ...(known ?? stored), outdated: true };
    const snippet = t.snippet?.split('\n');
    let pos: Position;
    if (known && before) {
      if (before.text === after.text) return known;
      const moved = follow(before.lines, after.lines, known, snippet);
      pos = { start: moved.start, end: moved.end, outdated: moved.lost || (!!snippet && !matchesAt(after.lines, moved.start, snippet)) };
    } else if (t.snippet === undefined) {
      pos = { ...stored, outdated: false };
    } else {
      const found = locate(after.lines, t.snippet, stored.start);
      pos = found ? { start: found.start, end: found.end, outdated: found.ambiguous } : { ...stored, outdated: true };
    }
    // Lines past the end of the file point at nothing: show the thread on the last line instead
    const last = after.lines.length;
    if (pos.end > last) return { start: Math.min(pos.start, last), end: last, outdated: true };
    return pos;
  }

  // A version of a file next to the file as saved, whose lines `text` gives. Kept while its saved version is the same, so
  // typing elsewhere doesn't diff it again.
  compared(blob: string, file: string, text = (file: string) => this.savedLines(file)): Promise<Compared> {
    const key = this.comparison(blob, file);
    const compared = this.comparisons.get(key) ?? this.compare(blob, file, text);
    if (this.blobs.has(file)) this.cache(this.comparisons, key, compared);
    return compared;
  }

  private comparison(blob: string, file: string): string {
    return JSON.stringify([blob, file, this.blobs.get(file)]);
  }

  // Reads versions that will be compared with their files as they are now, which git gives faster all at once than one
  // after another
  async fetch(versions: [file: string, blob: string][]): Promise<void> {
    const wanted = versions.filter(([file, blob]) => BLOB.test(blob) && blob !== this.blobs.get(file) && !this.shown.has(blob) && !this.comparisons.has(this.comparison(blob, file)));
    await Promise.all([...new Set(wanted.map(([, blob]) => blob))].map((blob) => this.blobLines(blob)));
  }

  // Keeps a value as the last one used, and drops those not used for longest. Each changed file can be compared with how
  // it was at the hand-off, when its step was marked and when the plan was approved, so there is room for all of these.
  private cache<T>(kept: Map<string, T>, key: string, value: T): void {
    kept.delete(key);
    kept.set(key, value);
    for (const oldest of kept.keys()) {
      if (kept.size <= Math.max(200, 3 * this.files.length)) return;
      kept.delete(oldest);
    }
  }

  private async compare(blob: string, file: string, text: (file: string) => Promise<string[] | undefined>): Promise<Compared> {
    const before = BLOB.test(blob) ? await this.blobLines(blob) : undefined;
    const after = before && (await text(file));
    return after ? { before: before!, after, map: lineMap(before!, after) } : undefined;
  }

  // A blob's lines, which never change, so it is only asked from git once
  private async blobLines(id: string): Promise<string[] | undefined> {
    const text = this.shown.get(id) ?? (await catBlob(this.root, id).catch(() => undefined));
    if (text === undefined) return undefined;
    this.cache(this.shown, id, text);
    return text.split(/\r?\n/);
  }

  // A file's lines as git sees them: as saved, or at the target's commit
  private async savedLines(file: string): Promise<string[] | undefined> {
    const read = this.targetDir ? fs.readFile(path.join(this.targetDir, file), 'utf8') : this.show(this.targetSha ?? this.data.target!, file);
    return (await read.catch(() => undefined))?.split(/\r?\n/);
  }

  private saveHints(): void {
    this.hintTimer = undefined;
    this.hints = Object.fromEntries([...this.positions].map(([id, p]) => [id, [p.start, p.end]]));
    void this.state.update(anchorsKey(this.filePath), this.hints);
  }

  private async readSource(file: string, side?: 'base'): Promise<Source | undefined> {
    const text = await this.text(file, side);
    return text === undefined ? undefined : { text, lines: text.split(/\r?\n/) };
  }

  // A file as it is under review, or with `side`, as it was at the base
  async text(file: string, side?: 'base'): Promise<string | undefined> {
    try {
      if (side === 'base') return await this.show(this.baseSha, this.oldPath(file));
      if (this.targetDir) {
        const uri = vscode.Uri.file(path.join(this.targetDir, file));
        const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
        return doc?.isDirty ? doc.getText() : await fs.readFile(uri.fsPath, 'utf8');
      }
      return await this.show(this.targetSha ?? this.data.target!, file);
    } catch {
      return undefined;
    }
  }

  // A file at a commit never changes, so it is only asked from git once
  private async show(sha: string, file: string): Promise<string> {
    const key = `${sha}:${file}`;
    const text = this.shown.get(key) ?? (await show(this.root, sha, file));
    this.cache(this.shown, key, text);
    return text;
  }

  private oldPath(file: string): string {
    return this.files.find((f) => f.path === file)?.oldPath ?? file;
  }
}

function sourceKey(file: string, side?: 'base'): string {
  return `${side ?? 'head'}:${file}`;
}

function samePositions(a: Map<string, Position>, b: Map<string, Position>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, p] of a) {
    const q = b.get(id);
    if (!q || q.start !== p.start || q.end !== p.end || q.outdated !== p.outdated) return false;
  }
  return true;
}
