import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { orderFiles } from './fileTree';
import { ChangedFile, Hunk, blobIds, catBlob, changedFiles, changedHunks, generatedPaths, git, hashObjects, ignoredPaths, indexFile, mapLimit, mergeBase, revParse, show, worktreeList, worktrees } from './git';
import { PlanApproval, PlanChanges, PlanRecord, approvedStep, planChanges, planHash } from './plan';
import { listReviews } from './reviewsView';
import {
  AGENT_PROMPT,
  CodeRef,
  Comment,
  Decision,
  FileError,
  REVIEWER,
  PLAN_APPROVED,
  PLAN_PROMPT,
  PLAN_REOPENED,
  PLAN_REQUEST,
  PlanPhase,
  REVIEW_AGENT_PROMPT,
  ReviewData,
  WALKTHROUGH_PROMPT,
  agentPrompt,
  ReviewDocument,
  Span,
  Step,
  Thread,
  describeFileError,
  fileError,
  follow,
  hasControlCharacter,
  lineMap,
  locate,
  matchesAt,
  newId,
  pairLabel,
  parseReview,
  readPair,
  reviewFilePath,
  serializeReview,
  stretch,
  suggestions,
  unlinked,
} from './model';
import {
  Checking,
  Coverage,
  FileText,
  SavedRecord,
  StepChange,
  StepMark,
  StepRecord,
  StepState,
  Stop,
  TourStep,
  changedFileOf,
  checkableRenames,
  reflection,
  valueRenames,
  completedFiles,
  coverage,
  entryLines,
  existingFiles,
  fileText,
  followedRecord,
  hunkKey,
  isStopOf,
  mechanicalNeeds,
  readingRank,
  stepChange,
  stepFiles,
  stepHash,
  stepState,
  steps,
  stopKeys,
  tourSteps,
  uncoveredStops,
  walkthroughState,
  writtenEntries,
} from './walkthrough';

// A walkthrough entry Prereview followed to other lines than the agent wrote, unless none of them are left
const movedEntry = (c: CodeRef) => !!c.written && !c.lost && (c.startLine !== c.written.start || c.endLine !== c.written.end);

export const SCHEME = 'prereview';
const DELETED = 'deleted';
// Git writes to .git all the time (objects, logs); only refs, the index, excludes and worktrees affect a review.
const GIT_STATE = /^\.git\/(HEAD$|packed-refs$|index$|info\/exclude$|refs\/|reftable\/|worktrees\/[^/]+(\/(HEAD|index))?$)/;
// Ask git again where branches point at least this often, in case a ref changed somewhere not watched
const REFS_TTL = 10_000;

export class GitContentProvider implements vscode.TextDocumentContentProvider {
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const { root, file, ref, blob } = JSON.parse(uri.query);
    try {
      if (blob) return await catBlob(root, blob);
      if (ref) return await show(root, ref, file);
      return '';
    } catch {
      return '';
    }
  }

  refreshOpen(): void {
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme === SCHEME) this.changed.fire(doc.uri);
    }
  }
}

export const contentProvider = new GitContentProvider();

function isInside(dir: string, parent: string): boolean {
  const rel = path.relative(parent, dir);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function writeReview(filePath: string, data: ReviewData): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, '.gitignore'), '*\n');
  await fs.writeFile(filePath, serializeReview(data));
}

function viewedKey(filePath: string): string {
  return `prereview.viewed:${filePath}`;
}

function anchorsKey(filePath: string): string {
  return `prereview.anchors:${filePath}`;
}

function lastReadKey(filePath: string): string {
  return `prereview.lastRead:${filePath}`;
}

function seenKey(filePath: string): string {
  return `prereview.seen:${filePath}`;
}

function readKey(filePath: string): string {
  return `prereview.read:${filePath}`;
}

function commentedKey(filePath: string): string {
  return `prereview.commented:${filePath}`;
}

function handoffKey(filePath: string): string {
  return `prereview.handoff:${filePath}`;
}

// The steps the reviewer marked reviewed
function stepsKey(filePath: string): string {
  return `prereview.steps:${filePath}`;
}

// Where the walkthrough tour is
function tourKey(filePath: string): string {
  return `prereview.tour:${filePath}`;
}

// The code version each reported check was first seen on
export function checkReportsKey(filePath: string): string {
  return `prereview.checkReports:${filePath}`;
}

// The reviewer's runs of checks
export function checkRunsKey(filePath: string): string {
  return `prereview.checkRuns:${filePath}`;
}

// The commands the reviewer approved to run, and what they were approved for
export function checkApprovalsKey(filePath: string): string {
  return `prereview.checkApprovals:${filePath}`;
}

// What Prereview keeps of the agent's plan
function planKey(filePath: string): string {
  return `prereview.plan:${filePath}`;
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
    await writeReview(filePath, { title: '', description: '', base, target, threads: [] });
  }
  return filePath;
}

export async function deleteReview(filePath: string, state: vscode.Memento): Promise<void> {
  await fs.rm(filePath, { force: true });
  clearState(filePath, state);
}

function clearState(filePath: string, state: vscode.Memento): void {
  const keys = [viewedKey, anchorsKey, lastReadKey, seenKey, readKey, commentedKey, handoffKey, stepsKey, tourKey, checkReportsKey, checkRunsKey, checkApprovalsKey, planKey].map((key) => key(filePath));
  for (const key of keys) void state.update(key, undefined);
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

// The tour's current stop, by its key and its step and entry, and the stops it visited
export interface TourState {
  stop?: string;
  step?: string;
  entry?: number;
  visited: string[];
}

interface Source {
  text: string;
  lines: string[];
}

// A version of a file and the file now, with which line of `after` each line of `before` is
type Compared = { before: string[]; after: string[]; map: Int32Array } | undefined;

// Where the code under review is: the commits compared and the checkout holding the target, if any
interface At {
  targetSha?: string;
  baseSha: string;
  targetDir?: string;
}

// The hunks a refresh worked out, unless what they are worked out from is as before, and what checking the
// mechanical steps takes
interface HunksLoaded {
  mechanicalFor: string;
  found?: { key?: string; hunks?: Map<string, Hunk[]>; checking: Checking; error?: string };
}

// What a refresh found: where the branches point, if it looked them up, and what changed, or why it couldn't tell
interface Loaded {
  refs?: { targetSha?: string; baseSha: string; checkedOutHere: boolean };
  changes?: { files: ChangedFile[]; blobs: Map<string, string>; targetDir?: string; index?: string | null; hunks: HunksLoaded };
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
  private refsChanged = true;
  private refsChecked = 0;
  private refsWatched?: boolean;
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
  private baseSha = '';
  private targetSha?: string;
  private positions = new Map<string, Position>();
  private sources = new Map<string, Source | undefined>();
  // Where each thread was last placed, to start from after a restart
  private hints: Record<string, [number, number]>;
  private blobs = new Map<string, string>();
  private pendingViewed = new Map<string, boolean>();
  private snapshot?: string;
  private pair?: string;
  private lastRead?: string;
  // When Prereview first saw each agent comment without a time of its own; '' for the ones that were already
  // there when the review was first opened
  private seen?: Record<string, string>;
  // When the reviewer last looked at each thread
  private looked: Record<string, string>;
  // The version of a thread's file when the reviewer last commented in it
  private commented: Record<string, { file: string; id: string }>;
  // The version of each file when the review was last handed to the agent, and what each step said then
  // The version of each file when the review was last handed to the agent, what each step said then, and the plan's phase
  private handoff?: { at: string; ids: Record<string, string>; steps?: Record<string, SavedRecord>; plan?: PlanPhase };
  private generated = new Set<string>();
  private generatedFor?: string;
  // What takes back each resolve, reopen and viewed tick of the reviewer, the last one at the end
  private undos: (() => Promise<void>)[] = [];
  // The tour's stop keys each write of entry lines changed, so an undo gives back visits to the stops they are on now
  private keyChanges: Map<string, string>[] = [];
  // What the hunks were worked out for, and a count of the times that changed
  private hunksFor?: string;
  private hunksVersion = 0;
  // What checking the mechanical steps took when the hunks were worked out, and what Prereview checks them with
  private mechanicalFor?: string;
  private checking: Checking = { renamable: new Set(), texts: new Map() };
  private covered?: { steps: Step[]; files: ChangedFile[]; hunks: Map<string, Hunk[]>; checking: Checking; coverage: Coverage };
  // The steps the reviewer marked reviewed, by id
  private marks: Record<string, StepMark>;
  // What Prereview keeps of the plan: the thread it was asked for in, and what the reviewer approved
  private planRecord?: PlanRecord;
  // The steps of `data` with their entries on the lines their code is on now, and by step id, the files where code
  // under them changed since the step's record, and since the mark it was worked out for
  private placement?: {
    data: ReviewData;
    written: string;
    key: string;
    steps: Step[];
    stale: Record<string, string[]>;
    marked: Record<string, { mark: StepMark; files: string[]; followed?: StepMark }>;
  };
  private tourState: TourState;
  files: ChangedFile[] = [];
  // The hunks of each changed file, worked out while the walkthrough has steps
  hunks?: Map<string, Hunk[]>;
  coverageError?: string;
  changesError?: string;
  // Set while the review file can't be read; `data` then still holds what was last read from it
  fileError?: FileError;
  targetDir?: string;
  // Whether the target is the branch checked out in the repository's own checkout, which reviews it as commits
  checkedOutHere = false;

  private constructor(
    readonly root: string,
    readonly filePath: string,
    public data: ReviewData,
    private readonly state: vscode.Memento,
  ) {
    this.watcher = this.watch(root);
    // A review kept in another worktree changes there, whatever that worktree has checked out
    this.fileWatcher = isInside(filePath, root) ? undefined : this.watch(path.dirname(filePath));
    this.hints = state.get<Record<string, [number, number]>>(anchorsKey(filePath)) ?? {};
    this.seen = state.get(seenKey(filePath));
    this.looked = state.get(readKey(filePath)) ?? {};
    this.commented = state.get(commentedKey(filePath)) ?? {};
    this.handoff = state.get(handoffKey(filePath));
    this.marks = state.get(stepsKey(filePath)) ?? {};
    this.tourState = state.get(tourKey(filePath)) ?? { visited: [] };
    this.planRecord = state.get(planKey(filePath));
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
    let data: ReviewData;
    try {
      data = parseReview(text);
    } catch (e) {
      // Open it on what was last read from it, or at least on what it compares, until the file is fixed
      const pair = readPair(text);
      const last = state.get<ReviewData>(lastReadKey(filePath));
      if (!last && !pair) throw new Error(`${path.basename(filePath)} ${describeFileError(fileError(e as Error, text))}.`);
      data = last ?? { title: '', description: '', base: pair!.base, target: pair!.target, threads: [] };
    }
    const review = new Review(root, filePath, data, state);
    await review.refresh();
    return review;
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
      let text: string | undefined;
      try {
        text = await fs.readFile(this.filePath, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') warnings.push(`Could not read ${path.basename(this.filePath)}: ${(e as Error).message}`);
      }
      this.apply(loaded);
      // Once the target's worktree is known, so absolute paths into it are made relative
      if (text !== undefined) this.read(text);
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
    });
  }

  // Takes over what a refresh found
  private apply(loaded: Loaded): void {
    const noted = this.noted;
    this.noted = undefined;
    const { refs, changes } = loaded;
    if (refs) {
      if (refs.targetSha !== this.targetSha) contentProvider.refreshOpen();
      this.targetSha = refs.targetSha;
      this.baseSha = refs.baseSha;
      this.checkedOutHere = refs.checkedOutHere;
    }
    if (loaded.error !== undefined || !changes) {
      this.files = [];
      this.changesError = loaded.error;
      this.hunks = undefined;
      this.hunksFor = undefined;
      return;
    }
    this.files = changes.files;
    this.changesError = undefined;
    this.ownIndex = changes.index;
    if (changes.targetDir !== this.targetDir) {
      this.targetDir = changes.targetDir;
      this.targetWatcher?.dispose();
      this.targetWatcher = !this.disposed && changes.targetDir && !isInside(changes.targetDir, this.root) ? this.watch(changes.targetDir) : undefined;
    }
    for (const [file, id] of noted ?? []) changes.blobs.set(file, id);
    this.blobs = changes.blobs;
    const { hunks } = changes;
    this.mechanicalFor = hunks.mechanicalFor;
    if (!hunks.found) return;
    if (hunks.found.key !== this.hunksFor) this.hunksVersion++;
    this.hunksFor = hunks.found.key;
    this.hunks = hunks.found.hunks;
    this.checking = hunks.found.checking;
    this.coverageError = hunks.found.error;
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
      const text = await fs.readFile(this.filePath, 'utf8').catch(() => undefined);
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
  private announce(external: boolean): void {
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
      this.handoff?.at,
      this.hunksVersion,
      this.coverageError,
      [...this.blobs],
      [...this.pendingViewed],
      [...this.positions],
      this.sourcesVersion,
      this.undos.length,
      this.marks,
      this.tourState,
      this.placement?.key,
      this.planRecord,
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
    await this.noteCommented(id, file, side);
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
    await this.noteCommented(id, thread?.file, thread?.side);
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
    await this.noteCommented(id, code?.file);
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

  private undoable(undo: () => Promise<void>): void {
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

  // What to send the agent so it picks up the review, from the prereview.agentPrompt setting
  prompt(): string {
    return agentPrompt(vscode.workspace.getConfiguration('prereview').get<string>('agentPrompt') || AGENT_PROMPT, this.filePath);
  }

  // What to send an agent so it reviews the changes before the reviewer does, from the prereview.reviewAgentPrompt setting
  reviewAgentPrompt(): string {
    // It would flag every step of the plan, none of which is built yet
    if (this.planPhase === 'draft') throw new Error('The plan is still a draft, with no code built from it to review.');
    return agentPrompt(vscode.workspace.getConfiguration('prereview').get<string>('reviewAgentPrompt') || REVIEW_AGENT_PROMPT, this.filePath);
  }

  // What to send the agent, with the task, so it plans the change before making it, offered only while the review has
  // no walkthrough
  planPrompt(): string {
    const state = walkthroughState(this.data);
    if (state === 'unsafeNames') throw new Error("Prereview doesn't offer the plan prompt for branch names with characters a shell treats specially.");
    if (state !== 'none') throw new Error(this.data.plan ? 'The review already has a plan.' : 'The review already has a walkthrough.');
    return agentPrompt(PLAN_PROMPT, this.filePath);
  }

  // What to send the agent so it writes a walkthrough, offered only while the review has none
  walkthroughPrompt(): string {
    const state = walkthroughState(this.data);
    if (this.planPhase) throw new Error("The review starts from the agent's plan, which is its walkthrough.");
    if (state === 'unsafeNames') throw new Error("Prereview doesn't offer the walkthrough prompt for branch names with characters a shell treats specially.");
    if (state !== 'none') throw new Error('The review already has a walkthrough.');
    return agentPrompt(WALKTHROUGH_PROMPT, this.filePath);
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
    if (!file || this.blobs.get(file.path) === at.id) return undefined;
    return [this.gitUri(file.path, { blob: at.id }), this.diffUris(file)[1]];
  }

  // Notes every file as it is now, when the review goes to the agent, to show later what the agent changed
  async handOff(): Promise<void> {
    // A file the agent would read out-of-date instructions or missing step ids in is written again, as is one whose
    // `plan` the agent dropped
    const lost = !this.data.plan && this.planPhase;
    await ((this.data.rewrite || lost) && !this.fileError ? this.update((doc) => lost && doc.setPlan(lost)) : this.syncLines());
    // The round that builds an approved plan, the first hand-off since the file says it is approved, changes the code
    // under every step, so its steps get no records to be flagged against
    const phase = this.planPhase;
    const building = phase === 'approved' && this.handoff?.plan !== 'approved';
    const files = this.files;
    const ids = await this.blobsOf(files, true);
    files.forEach((f, i) => ids[i] && this.setBlob(f.path, ids[i]!));
    const blobs = Object.fromEntries(files.map((f, i) => [f.path, ids[i] ?? '']));
    // Placed again from the files as just noted, so a record's lines are in the version it keeps
    await this.enqueue(() => this.reanchor());
    if (!this.fileError && this.placedSteps().some((s) => s.code.some(movedEntry))) await this.writeEntryLines();
    const placed = this.placedSteps();
    const versions = { ...(await this.unchangedBlobs(placed)), ...blobs };
    // A step keeps its record while it says and points at the same, followed from where its entries are now, with the
    // files where code under them changed and the entries lost so far; else it gets a new one
    const record = (s: Step, i: number): StepRecord => {
      const kept = followedRecord(this.handoff?.steps?.[s.id]);
      const now = { lines: entryLines(placed[i]), blobs: this.namedBlobs(s, versions) };
      if (kept && kept.hash === stepHash(s) && kept.written === writtenEntries(s)) {
        const lost = placed[i].code.flatMap((c, k) => (c.lost ? [k] : []));
        return { ...kept, ...now, stale: this.placement?.stale[s.id] ?? [], lost };
      }
      return { hash: stepHash(s), title: s.title, written: writtenEntries(s), ...now, described: now.blobs, stale: [], lost: [] };
    };
    this.handoff = {
      at: new Date().toISOString(),
      ids: blobs,
      steps: building ? {} : Object.fromEntries(steps(this.data).map((s, i) => [s.id, record(s, i)])),
      ...(phase ? { plan: phase } : {}),
    };
    void this.state.update(handoffKey(this.filePath), this.handoff);
    // A mark is followed the same way while the step says the same as when it was marked
    const followed = (id: string, mark: StepMark) => {
      const checked = this.placement?.marked[id];
      return checked?.mark === mark && checked.followed ? checked.followed : mark;
    };
    await this.saveMarks(Object.fromEntries(Object.entries(this.marks).map(([id, mark]) => [id, followed(id, mark)])));
  }

  // Writes the review file again before a review agent reads it: with this version's instructions, which a file from an
  // older one lacks, and the lines every thread and walkthrough entry is on now. A review agent doesn't change the code,
  // so nothing is noted to compare with later.
  async handOffToReviewAgent(): Promise<void> {
    if (!this.fileError) await this.writeEntryLines();
  }

  // Writes the review file with the lines walkthrough entries are on now, where Prereview followed their code elsewhere,
  // in the form the agent wrote them in, and goes on following their steps from their records. Only before an agent
  // reads the file, as other writes would race the agent's edits of its walkthrough.
  private async writeEntryLines(): Promise<void> {
    // The tour's stops by their keys before and after, which hold the lines as written, and the lines now written,
    // kept in the record only once the file is written
    const keys = new Map<string, string>();
    const records = new Map<string, string>();
    await this.update((doc) => {
      const placed = new Map(this.placedSteps().map((s) => [s.id, s]));
      for (const step of steps(doc.data)) {
        const at = placed.get(step.id);
        // Only entries the file still has as Prereview placed them
        if (!at || writtenEntries(at) !== writtenEntries(step) || !at.code.some(movedEntry)) continue;
        const code = at.code.map((c, k) => {
          if (!movedEntry(c)) return c;
          doc.setEntryLines(step.id, k, { start: c.startLine!, end: c.endLine! });
          return { ...c, written: undefined };
        });
        const written = { ...at, code };
        records.set(step.id, writtenEntries(written));
        const now = stopKeys(written);
        stopKeys(at).forEach((key, k) => keys.set(key, now[k]));
      }
    });
    if (!keys.size) return;
    const kept = { ...this.handoff!.steps };
    for (const [id, written] of records) kept[id] = { ...(kept[id] as StepRecord), written };
    this.handoff = { ...this.handoff!, steps: kept };
    this.keyChanges.push(keys);
    void this.state.update(handoffKey(this.filePath), this.handoff);
    const { stop, visited } = this.tourState;
    await this.setTour({ ...this.tourState, stop: stop && (keys.get(stop) ?? stop), visited: visited.map((k) => keys.get(k) ?? k) });
  }

  // Writes the review file before the agent writes a walkthrough into it: with an empty one to fill in, and the
  // instructions on how. Nothing is noted to compare with later, as the agent doesn't change the code.
  handOffForWalkthrough(): Promise<void> {
    return this.update((doc) => doc.addWalkthrough());
  }

  // Writes the review file before the agent plans the change in it: as a draft plan, with an empty walkthrough to write
  // it in, the instructions on how, and a comment asking for it, which the agent's reply to ends the round. Nothing is
  // noted to compare with later, as the agent doesn't change the code yet.
  handOffForPlan(): Promise<void> {
    return this.updatePlan((doc, record) => {
      doc.addPlan();
      const asked = record?.thread;
      return asked && doc.data.threads.some((t) => t.id === asked && !t.resolved) ? record : { ...record, thread: doc.addThread({}, newComment(PLAN_REQUEST)) };
    });
  }

  // Whether the review starts from the agent's plan, and whether it is approved, as the file says. Without the key, which
  // only Prereview writes, the phase Prereview kept stands until the next hand-off writes it back.
  get planPhase(): PlanPhase | undefined {
    return this.data.plan ?? (this.planRecord && (this.planRecord.approval ? 'approved' : 'draft'));
  }

  // What the reviewer approved in this window, while the plan is approved by the comment that approved it here. Without
  // it, the plan was approved in another window, or again there since, or the file was changed by the agent, and there is
  // nothing to compare the code with.
  get approval(): PlanApproval | undefined {
    const approval = this.planRecord?.approval;
    return this.planPhase === 'approved' && approval?.comment === latestApproval(this.data.threads) ? approval : undefined;
  }

  // Approves the plan as it is in the file, if it is the one the reviewer read (`shown`, the planHash of the plan on
  // screen, or else the plan Prereview last read), and isn't approved yet: keeps what each step says, the version of each
  // changed file and which of them the reviewer viewed, to show later how the agent built it, and asks the agent to build
  // it, in the thread the plan was asked for in while it is open
  async approvePlan(shown?: string): Promise<void> {
    if (this.fileError) throw new Error(`${path.basename(this.filePath)} ${describeFileError(this.fileError)}. Fix it before you approve the plan.`);
    if (!steps(this.data).length) throw new Error('The plan has no steps to approve yet.');
    const read = shown ?? planHash(steps(this.data));
    const files = this.files;
    const viewed = files.filter((f) => this.viewState(f) === 'viewed').map((f) => f.path);
    const ids = await this.blobsOf(files, true);
    files.forEach((f, i) => ids[i] && this.setBlob(f.path, ids[i]!));
    const blobs = Object.fromEntries(files.flatMap((f, i) => (ids[i] ? [[f.path, ids[i]!]] : [])));
    const at = new Date().toISOString();
    await this.updatePlan((doc, record) => {
      // A second click, or an approval from another window, leaves the approval as it is
      if (doc.data.plan === 'approved') return record;
      // The agent may have changed the plan since Prereview last read the file
      const list = steps(doc.data);
      if (planHash(list) !== read) throw new Error('The agent changed the plan since the overview showed it. Read it again before you approve it.');
      doc.setPlan('approved');
      const comment = newComment(PLAN_APPROVED);
      const asked = record?.thread;
      const open = !!asked && doc.data.threads.some((t) => t.id === asked && !t.resolved);
      if (open) doc.addComment(asked, comment);
      const thread = open ? asked : doc.addThread({}, comment);
      return { thread, approval: { at, steps: list.map(approvedStep), blobs, viewed, comment: comment.id } };
    });
  }

  // Takes the approval back: the plan is a draft again, and what Prereview kept of it is forgotten. An approval the agent
  // hasn't answered yet is taken back with it; once it has, the agent is told the plan is a draft again.
  reopenPlan(): Promise<void> {
    return this.updatePlan((doc, record) => {
      doc.setPlan('draft');
      const unanswered = doc.data.threads.filter((t) => {
        const last = t.comments[t.comments.length - 1];
        return !t.resolved && last?.author === REVIEWER && last.body === PLAN_APPROVED;
      });
      for (const t of unanswered) doc.deleteComment(t.id, t.comments[t.comments.length - 1].id);
      const asked = record?.thread;
      if (unanswered.length) return { thread: asked && doc.data.threads.some((t) => t.id === asked && t.comments.length > 1) ? asked : undefined };
      if (asked && doc.data.threads.some((t) => t.id === asked && !t.resolved)) {
        doc.addComment(asked, newComment(PLAN_REOPENED));
        return { thread: asked };
      }
      return { thread: doc.addThread({}, newComment(PLAN_REOPENED)) };
    });
  }

  // The approved steps with a change under them since the approval: a hunk they claim with lines that changed since,
  // or in a file that had no changes then. Tests asked for first and changes made before the plan don't build a step.
  // Undefined until the plan is approved here and the hunks are known.
  async builtSinceApproval(): Promise<Set<string> | undefined> {
    const approval = this.approval;
    const covered = this.coverage();
    if (!approval || !covered) return undefined;
    const list = this.placedSteps();
    // By file: whether all of its changes are since the approval, or none, or what changed since then
    const found = new Map<string, Promise<Since | boolean>>();
    const since = (file: string) => {
      if (!found.has(file)) found.set(file, this.newSince(approval.blobs[file], file));
      return found.get(file)!;
    };
    const viewed = new Set(approval.viewed);
    const built = new Set<string>();
    for (const [i, step] of list.entries()) {
      const claimed = covered.steps[i]?.claimed ?? [];
      // A step whose every entry has changes, all in files the reviewer viewed and approved, such as tests asked for
      // first, was built before the approval
      if (claimed.length && covered.steps[i].claims.every((n) => n > 0) && claimed.every((c) => viewed.has(c.file))) built.add(step.id);
      // Generated and lock files hold no claimed hunks, so a step naming one counts once the file changed
      const generated = step.code.map((c) => changedFileOf(c.file, this.files)).filter((f) => f?.generated);
      if (generated.some((f) => this.blobs.get(f!.path) !== approval.blobs[f!.path])) built.add(step.id);
      for (const { file, hunk } of built.has(step.id) ? [] : claimed) {
        const now = await since(file);
        if (now === true || (now !== false && changedSince(hunk, now))) {
          built.add(step.id);
          break;
        }
      }
    }
    return built;
  }

  // How the steps hold to the plan approved in this window: how they changed since, and which of the approved ones have
  // no change under them since, once that is known. Nothing while the steps can't be read, and no step dropped while
  // some can't, which aren't known to be gone.
  async planFacts(): Promise<{ changes: PlanChanges; notBuilt?: string[] } | undefined> {
    const approval = this.approval;
    const w = this.data.walkthrough;
    if (!approval || w === 'unreadable') return undefined;
    const list = this.placedSteps();
    const changes = planChanges(list, approval);
    if (w?.unreadable) changes.dropped = [];
    const built = await this.builtSinceApproval();
    return { changes, notBuilt: built && list.filter((s) => !changes.added.has(s.id) && !built.has(s.id)).map((s) => s.id) };
  }

  // Whether every line of a file is new since a version of it, as when it had none, or none is, or which lines are new
  // and where lines of that version were removed
  private async newSince(blob: string | undefined, file: string): Promise<Since | boolean> {
    const current = this.blobs.get(file);
    if (blob === undefined) return true;
    if (blob === current) return false;
    const key = JSON.stringify([blob, file, current]);
    if (!this.comparisons.has(key)) {
      if (this.comparisons.size >= 200) this.comparisons.clear();
      const text = (f: string) => (this.targetDir ? this.savedLines(f) : this.show(this.targetSha ?? this.data.target!, f).then((t) => t.split(/\r?\n/), () => undefined));
      this.comparisons.set(key, this.compare(blob, file, text));
    }
    const versions = await this.comparisons.get(key);
    if (!versions) return true;
    const kept = new Set<number>();
    const removed = new Set<number>();
    let above = 0;
    for (const j of versions.map) {
      if (j >= 0) kept.add((above = j + 1));
      // A removed line was right above the line after the last one kept
      else removed.add(above + 1);
    }
    return { added: new Set(versions.after.flatMap((_, j) => (kept.has(j + 1) ? [] : [j + 1]))), removed };
  }

  // The files the reviewer had viewed when approving the plan that changed since, also ones changed back to their base
  // version, which have left the diff
  approvedChangedSince(): ChangedFile[] {
    const approval = this.approval;
    if (!approval) return [];
    return approval.viewed.flatMap((p): ChangedFile[] => {
      const file = this.files.find((f) => f.path === p);
      if (!file) return [{ path: p, oldPath: p, status: 'M' }];
      return this.blobs.get(p) !== approval.blobs[p] ? [file] : [];
    });
  }

  sinceApprovedUris(file: ChangedFile): [vscode.Uri, vscode.Uri] {
    const id = this.approval?.blobs[file.path];
    const left = id && /^[0-9a-f]{40,64}$/.test(id) ? this.gitUri(file.path, { blob: id }) : this.gitUri(file.path);
    // A file that left the diff is as it is in the base
    return [left, this.files.includes(file) ? this.diffUris(file)[1] : this.baseUri(file.path)];
  }

  // Edits the review file and what Prereview keeps of the plan together, so the views never show one without the other.
  // The edit gets the record as it is when the file is read, after any edit queued before it.
  private async updatePlan(edit: (doc: ReviewDocument, record: PlanRecord | undefined) => PlanRecord | undefined): Promise<void> {
    let before: { record?: PlanRecord } | undefined;
    try {
      await this.update((doc) => {
        const record = this.planRecord;
        this.planRecord = edit(doc, record);
        before = { record };
      });
    } catch (e) {
      // The file may not have been written
      if (before) this.planRecord = before.record;
      throw e;
    }
    void this.state.update(planKey(this.filePath), this.planRecord);
  }

  get handedOff(): string | undefined {
    return this.handoff?.at;
  }

  // Which hunks the walkthrough's steps claim, once the hunks are worked out
  coverage(): Coverage | undefined {
    const { files, hunks } = this;
    if (!hunks) return undefined;
    const list = this.placedSteps();
    const { checking } = this;
    if (this.covered?.steps !== list || this.covered.files !== files || this.covered.hunks !== hunks || this.covered.checking !== checking) {
      this.covered = { steps: list, files, hunks, checking, coverage: coverage(list, files, hunks, checking) };
    }
    return this.covered.coverage;
  }

  // The walkthrough's steps with their entries on the lines their code is on now
  placedSteps(): Step[] {
    const { placement } = this;
    if (!placement) return steps(this.data);
    // A refresh reads the review file before it places the steps again, so steps as they were keep their places meanwhile
    if (placement.data !== this.data) {
      if (JSON.stringify(steps(this.data)) !== placement.written) return steps(this.data);
      placement.data = this.data;
    }
    return placement.steps;
  }

  // Whether the agent rewrote a step since its record, or left it as it was while code under its entries changed
  stepChange(step: Step): StepChange | undefined {
    return stepChange(step, this.handoff?.steps?.[step.id], this.placement?.stale[step.id] ?? []);
  }

  // A file as it was when the agent last described the step, next to the current one
  sinceDescribedUris(step: Step, file: string): [vscode.Uri, vscode.Uri] {
    const id = followedRecord(this.handoff?.steps?.[step.id])?.described[file] ?? this.handoff?.ids[file];
    const left = id && /^[0-9a-f]{40,64}$/.test(id) ? this.gitUri(file, { blob: id }) : this.gitUri(file);
    const changed = this.files.find((f) => f.path === file);
    // A file that left the diff is as it is in the base
    return [left, changed ? this.diffUris(changed)[1] : this.baseUri(file)];
  }

  // The title a step had at the hand-off, for threads about a step that is gone since
  handedOffTitle(id: string): string | undefined {
    return this.handoff?.steps?.[id]?.title || this.approval?.steps.find((s) => s.id === id)?.title || undefined;
  }

  // Whether every changed file a step names is viewed, or the reviewer marked it and it is as it was then
  stepState(step: Step): StepState {
    return stepState(step, stepFiles(step, this.files), this.marks[step.id], this.sinceMark(step), (f) => this.viewState(f) === 'viewed');
  }

  // The files of a step where code under it changed since the reviewer marked it, while the mark no longer matches
  sinceReviewed(step: Step): ChangedFile[] {
    if (!this.marks[step.id] || this.stepState(step) !== 'changed') return [];
    return stepFiles(step, this.files).filter(this.sinceMark(step));
  }

  // Whether code under a step's entries in a file changed since its mark: as worked out for that mark, or until then,
  // whether the file changed
  private sinceMark(step: Step): (file: ChangedFile) => boolean {
    const mark = this.marks[step.id];
    const checked = this.placement?.marked[step.id];
    if (checked && checked.mark === mark) return (f) => checked.files.includes(f.path);
    return (f) => mark?.blobs[f.path] !== this.blobs.get(f.path) || !!mark?.changed?.includes(f.path);
  }

  // A file as it was when the reviewer marked the step, next to the current one
  sinceReviewedUris(step: Step, file: ChangedFile): [vscode.Uri, vscode.Uri] {
    const mark = this.marks[step.id];
    const id = (mark?.marked ?? mark?.blobs)?.[file.path];
    const left = id && /^[0-9a-f]{40,64}$/.test(id) ? this.gitUri(file.path, { blob: id }) : this.gitUri(file.path);
    return [left, this.diffUris(file)[1]];
  }

  // Marks a step reviewed, with its files as they are now, and ticks the files that leaves nothing unread in; or takes
  // the mark back and unticks its files. Either way the tour's visits to the step are forgotten, so a tour of it
  // after the mark no longer matches, or is taken back, visits each stop again. Undo takes back all at once.
  async setStepReviewed(step: Step, reviewed: boolean): Promise<void> {
    const mine = stepFiles(step, this.files);
    const versions = reviewed
      ? await this.enqueue(async () => {
          const ids = await this.blobsOf(mine, true);
          mine.forEach((f, i) => ids[i] && this.setBlob(f.path, ids[i]!));
          // Placed again from the files as just noted, so the mark's lines are in the versions it keeps
          await this.reanchor();
          return { ...(await this.unchangedBlobs([step])), ...Object.fromEntries(mine.map((f, i) => [f.path, ids[i] ?? ''])) };
        })
      : {};
    // Taken after the wait, so a mark set meanwhile isn't lost
    const before = this.marks[step.id];
    const marks = { ...this.marks };
    if (reviewed) {
      const placed = this.placedSteps().find((s) => s.id === step.id) ?? step;
      marks[step.id] = { hash: stepHash(step), blobs: this.namedBlobs(step, versions), lines: entryLines(placed) };
    } else delete marks[step.id];
    await this.saveMarks(marks);
    const ticks = await this.applyViewed(reviewed ? this.completed(mine) : mine.filter((f) => this.viewState(f) !== 'unviewed'), reviewed);
    const visits = this.tourState.visited.filter((k) => isStopOf(step, k));
    if (visits.length) await this.setTour({ ...this.tourState, visited: this.tourState.visited.filter((k) => !isStopOf(step, k)) });
    if (!reviewed && !before && !ticks && !visits.length) return;
    const since = this.keyChanges.length;
    this.undoable(async () => {
      const marks = { ...this.marks };
      if (before) marks[step.id] = before;
      else delete marks[step.id];
      await this.saveMarks(marks);
      if (ticks) await this.restoreViewed(ticks);
      const now = visits.map((key) => this.keyChanges.slice(since).reduce((k, changed) => changed.get(k) ?? k, key));
      if (visits.length) await this.setTour({ ...this.tourState, visited: [...new Set([...this.tourState.visited, ...now])] });
    });
  }

  // Notes these stops of the changes no step claims visited, and ticks the files that leaves nothing unread in. Undo
  // takes back both at once.
  async visitStops(stops: Stop[]): Promise<void> {
    const added = stops.map((s) => s.key).filter((k) => !this.tourState.visited.includes(k));
    if (added.length) await this.setTour({ ...this.tourState, visited: [...this.tourState.visited, ...added] });
    const ticks = await this.applyViewed(this.completed(this.files.filter((f) => stops.some((s) => s.file === f.path))), true);
    if (!added.length && !ticks) return;
    this.undoable(async () => {
      await this.setTour({ ...this.tourState, visited: this.tourState.visited.filter((k) => !added.includes(k)) });
      if (ticks) await this.restoreViewed(ticks);
    });
  }

  // Of these files, the ones not yet viewed that every step naming them is reviewed for, with each hunk no step claims visited
  completed(files: ChangedFile[]): ChangedFile[] {
    const { hunks } = this;
    if (!hunks) return [];
    const visited = new Set(this.tourState.visited);
    const list = this.placedSteps();
    const done = completedFiles(list, (s) => this.stepState(s) === 'reviewed', files, hunks, (file, h) => visited.has(hunkKey(file, hunks.get(file)!, h)));
    return done.filter((f) => this.viewState(f) !== 'viewed');
  }

  private async saveMarks(marks: Record<string, StepMark>): Promise<void> {
    this.marks = marks;
    void this.state.update(stepsKey(this.filePath), marks);
    await this.enqueue(() => this.reanchor(new Set()));
    this.announce(false);
  }

  get tour(): TourState {
    return this.tourState;
  }

  async setTour(tour: TourState): Promise<void> {
    this.tourState = tour;
    // VS Code takes the value at once and stores it after, so the tour doesn't wait for that
    void this.state.update(tourKey(this.filePath), tour);
    this.announce(false);
  }

  // The tour's steps and their stops
  async tourSteps(present?: Set<string>): Promise<TourStep[]> {
    // A draft plan has no code to tour yet, and touring it would mark its steps reviewed
    if (this.planPhase === 'draft') return [];
    const list = this.placedSteps();
    present ??= await this.filesAt(list.flatMap((s) => s.code.map((c) => c.file)).filter((p) => !changedFileOf(p, this.files)));
    const visited = new Set(this.tourState.visited);
    return tourSteps(list, this.files, this.hunks, {
      present,
      visited,
      reviewed: (s) => this.stepState(s) === 'reviewed',
      covered: this.coverage(),
      since: (s) => {
        const files = this.sinceReviewed(s);
        return files.length ? files.map((f) => f.path) : undefined;
      },
    });
  }

  // How many of the steps that count are reviewed: those with changed files, and while there are changes no step
  // claims, those, once the tour visited each
  progress(): { reviewed: number; total: number } {
    const list = this.placedSteps();
    if (!list.length) return { reviewed: 0, total: 0 };
    const counted = list.filter((s) => stepFiles(s, this.files).length);
    const reviewed = counted.filter((s) => this.stepState(s) === 'reviewed').length;
    const rest = uncoveredStops(list, this.files, this.hunks, this.coverage());
    if (!rest.length) return { reviewed, total: counted.length };
    const visited = new Set(this.tourState.visited);
    return { reviewed: reviewed + (rest.every((s) => visited.has(s.key)) ? 1 : 0), total: counted.length + 1 };
  }

  // Files the agent changed since the review was last handed to it, also ones it changed back to their base
  // version, which have left the diff
  changedSinceHandoff(): ChangedFile[] {
    const handoff = this.handoff;
    if (!handoff) return [];
    const paths = new Set(this.files.map((f) => f.path));
    const gone = Object.keys(handoff.ids).filter((p) => !paths.has(p));
    return [...this.files.filter((f) => this.blobs.get(f.path) !== handoff.ids[f.path]), ...gone.map((p): ChangedFile => ({ path: p, oldPath: p, status: 'M' }))];
  }

  sinceHandoffUris(file: ChangedFile): [vscode.Uri, vscode.Uri] | undefined {
    if (!this.handoff) return undefined;
    const id = this.handoff.ids[file.path];
    const left = id && /^[0-9a-f]{40,64}$/.test(id) ? this.gitUri(file.path, { blob: id }) : this.gitUri(file.path);
    // A file that left the diff is as it is in the base
    return [left, this.files.includes(file) ? this.diffUris(file)[1] : this.baseUri(file.path)];
  }

  private async noteCommented(threadId: string, file?: string, side?: 'base'): Promise<void> {
    const changed = file && side !== 'base' && this.files.find((f) => f.path === file);
    if (!changed) return;
    const [id] = await this.blobsOf([changed], true);
    if (!id || id === DELETED) return;
    this.commented[threadId] = { file: changed.path, id };
    this.setBlob(changed.path, id);
    void this.state.update(commentedKey(this.filePath), this.commented);
  }

  editComment(threadId: string, commentId: string, body: string): Promise<void> {
    if (!body.trim()) return Promise.reject(new Error("A comment can't be empty."));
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
    const right = file.status === 'D' ? this.gitUri(file.path) : this.headUri(file.path);
    return [left, right];
  }

  diffTitle(file: ChangedFile): string {
    return `${path.posix.basename(file.path)} (${this.title})`;
  }

  sinceViewedUris(file: ChangedFile): [vscode.Uri, vscode.Uri] | undefined {
    const seen = this.viewed()[file.path];
    if (!seen) return undefined;
    // Only regular files are stored when viewed; for symlinks and submodules the id is not a blob
    const left = /^[0-9a-f]{40,64}$/.test(seen) ? this.gitUri(file.path, { blob: seen }) : this.gitUri(file.path);
    return [left, this.diffUris(file)[1]];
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
  private applyViewed(files: ChangedFile[], viewed: boolean): Promise<[string, string | undefined][] | undefined> {
    // Show the new state right away, so a refresh that finishes first does not briefly undo the checkbox.
    for (const f of files) this.pendingViewed.set(f.path, viewed);
    let saved = false;
    return this.enqueue(async () => {
      try {
        const all = { ...this.viewed() };
        const before = files.map((f): [string, string | undefined] => [f.path, all[f.path]]);
        if (viewed) {
          const blobs = await this.blobsOf(files, true);
          files.forEach((f, i) => {
            if (!blobs[i]) return;
            all[f.path] = blobs[i];
            this.setBlob(f.path, blobs[i]);
          });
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

  private restoreViewed(entries: [string, string | undefined][]): Promise<void> {
    return this.enqueue(async () => {
      const all = { ...this.viewed() };
      for (const [file, id] of entries) {
        if (id) all[file] = id;
        else delete all[file];
      }
      void this.state.update(this.viewedKey, all);
      // A refresh since the untick dropped the versions of files that weren't viewed
      const viewed = this.files.filter((f) => all[f.path] && !this.blobs.has(f.path));
      const blobs = await this.blobsOf(viewed, false);
      viewed.forEach((f, i) => blobs[i] && this.setBlob(f.path, blobs[i]!));
      this.announce(false);
    });
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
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

  private gitUri(file: string, query: { ref?: string; blob?: string } = {}): vscode.Uri {
    const fsPath = vscode.Uri.file(path.join(this.targetDir ?? this.root, file)).path;
    return vscode.Uri.from({ scheme: SCHEME, path: fsPath, query: JSON.stringify({ root: this.root, file, ...query }) });
  }

  private get viewedKey(): string {
    return viewedKey(this.filePath);
  }

  private viewed(): Record<string, string> {
    return this.state.get<Record<string, string>>(this.viewedKey) ?? {};
  }

  private async blobsOf(files: ChangedFile[], write: boolean): Promise<(string | undefined)[]> {
    const present = files.filter((f) => f.status !== 'D');
    const shas = this.targetDir ? await hashObjects(this.targetDir, present.map((f) => f.path), write) : [];
    return files.map((f) => (f.status === 'D' ? DELETED : this.targetDir ? shas[present.indexOf(f)] : f.blob));
  }

  // The versions of the unchanged files the steps name, which are as at the base
  private async unchangedBlobs(list: Step[]): Promise<Record<string, string>> {
    const paths = [...new Set(list.flatMap((s) => s.code.map((c) => c.file)))].filter((p) => !changedFileOf(p, this.files) && !hasControlCharacter(p));
    const ids = await blobIds(this.root, this.baseSha, paths);
    return Object.fromEntries(paths.flatMap((p, i) => (ids[i] ? [[p, ids[i]!]] : [])));
  }

  // Of these versions, those of the files a step names
  private namedBlobs(step: Step, versions: Record<string, string>): Record<string, string> {
    const named = step.code.map((c) => changedFileOf(c.file, this.files)?.path ?? c.file);
    return Object.fromEntries(named.flatMap((file) => (versions[file] ? [[file, versions[file]]] : [])));
  }

  // Asks git what changed for the review file `data`, into `loaded`, without changing what the review shows
  private async loadChanges(data: ReviewData, loaded: Loaded): Promise<void> {
    const { base, target } = data;
    const at: At = { targetSha: this.targetSha, baseSha: this.baseSha, targetDir: this.targetDir };
    // Branches only move with a write in .git, so edits to the code don't need git to look them up again. Where
    // git keeps its refs outside the folder watched, as in a linked worktree, they are looked up every time.
    this.refsWatched ??= await this.gitWatched();
    const pair = `${base}\n${target}`;
    if (this.refsChanged || !this.refsWatched || pair !== this.pair || Date.now() - this.refsChecked > REFS_TTL) {
      // Cleared first, so a write in .git while git is asked counts for the next refresh
      this.refsChanged = false;
      try {
        at.targetSha = target ? await revParse(this.root, target) : undefined;
        const dir = target ? (await worktrees(this.root)).get(target) : this.root;
        // git may spell the path differently, such as a submodule's with forward slashes on Windows
        const checkedOutHere = !!target && dir !== undefined && !path.relative(dir, this.root);
        at.targetDir = checkedOutHere ? undefined : dir;
        at.baseSha = await mergeBase(this.root, base, at.targetSha ?? 'HEAD');
        loaded.refs = { targetSha: at.targetSha, baseSha: at.baseSha, checkedOutHere };
      } catch (e) {
        this.refsChanged = true;
        throw e;
      }
      this.pair = pair;
      this.refsChecked = Date.now();
    }
    const { targetDir } = at;
    const files = (await changedFiles(this.root, at.baseSha, { ref: targetDir ? undefined : at.targetSha, dir: targetDir })).sort((a, b) =>
      a.path.localeCompare(b.path),
    );
    const paths = files.map((f) => f.path);
    if (paths.join('\n') !== this.generatedFor) {
      this.generated = await generatedPaths(targetDir ?? this.root, paths).catch(() => new Set<string>());
      this.generatedFor = paths.join('\n');
    }
    for (const f of files) if (this.generated.has(f.path)) f.generated = true;
    // Versions are only needed of viewed files, files with threads to compare, and after a hand-off or with a
    // walkthrough, of all
    const viewed = this.viewed();
    const commented = new Set(Object.values(this.commented).map((c) => c.file));
    const walkthrough = steps(data).length > 0;
    const tracked = files.filter((f) => viewed[f.path] || commented.has(f.path) || this.handoff || walkthrough);
    const blobs = new Map<string, string>();
    if (targetDir) {
      const present = tracked.filter((f) => f.status !== 'D');
      const shas = await hashObjects(targetDir, present.map((f) => f.path), false).catch(() => []);
      present.forEach((f, i) => shas[i] && blobs.set(f.path, shas[i]));
    }
    for (const f of tracked) {
      if (f.status === 'D') blobs.set(f.path, DELETED);
      else if (!targetDir && f.blob) blobs.set(f.path, f.blob);
    }
    // A review closed meanwhile asks git nothing more
    if (this.disposed) return;
    const index = targetDir ? await indexFile(targetDir).then((file) => this.inGitDir(file), () => undefined) : null;
    loaded.changes = { files, blobs, targetDir, index, hunks: await this.loadHunks(data, files, blobs, at) };
  }

  // Works out the hunks while the walkthrough has steps, with the lines of every file but generated ones (all files with
  // renames) and the renames Prereview can check, unless no file, mode, version, merge-base or mechanical step's files
  // or renames changed. A failure leaves the rest of the review as it is.
  private async loadHunks(data: ReviewData, files: ChangedFile[], blobs: Map<string, string>, at: At): Promise<HunksLoaded> {
    const needs = mechanicalNeeds(steps(data), files);
    const mechanicalFor = JSON.stringify(needs);
    const key = steps(data).length
      ? JSON.stringify([at.baseSha, at.targetSha, at.targetDir, files.map((f) => [f.path, f.oldPath, f.status, f.mode, blobs.get(f.path) ?? f.blob]), needs])
      : undefined;
    // After an error, git is asked again
    if (key === this.hunksFor && !this.coverageError) return { mechanicalFor };
    // The last hunks stay until these replace them, so the views keep showing coverage while git runs
    let hunks: Map<string, Hunk[]> | undefined;
    let checking: Checking = { renamable: new Set(), texts: new Map() };
    let error: string | undefined;
    if (key) {
      const target = { ref: at.targetDir ? undefined : at.targetSha, dir: at.targetDir };
      try {
        // The lines of every file but generated ones, to find same edits and moved code, and with renames of every
        // file, to find what else binds a new name
        const keep = files.filter((f) => needs.renames.length || !f.generated).map((f) => f.path);
        hunks = await changedHunks(this.root, at.baseSha, target, files, new Set(keep));
        // A review closed meanwhile asks git nothing more
        if (this.disposed) return { mechanicalFor };
        const renamable = await checkableRenames(this.root, at.baseSha, target, needs.renames, hunks);
        const [asValue, reflected] = needs.renames.length
          ? await Promise.all([valueRenames(this.root, at.baseSha, needs.renames), reflection(this.root, at.baseSha, target)])
          : [new Set<string>(), new Set<string>()];
        if (this.disposed) return { mechanicalFor };
        const texts = await this.mechanicalTexts(needs.files, files, blobs, at);
        checking = { renamable, texts, asValue, reflection: reflected };
      } catch (e) {
        error = (e as Error).message;
      }
    }
    return { mechanicalFor, found: { key, hunks, checking, error } };
  }

  // The two versions of each of these changed files, which tell their code from their literals, the one under review
  // read from: in a checkout the one on disk, stored so it can be read as it was hashed, and left out when it isn't the
  // one hashed before git worked out the hunks, as lines written since are in no hunk, or when git's filters stored
  // other text than is on disk, as `ident` from .git/info/attributes can, apart from line endings
  private async mechanicalTexts(paths: string[], changed: ChangedFile[], blobs: Map<string, string>, at: At): Promise<Map<string, FileText>> {
    const { targetDir } = at;
    const files = paths.flatMap((p) => changed.find((f) => f.path === p && f.status !== 'D') ?? []);
    const ids = targetDir ? await hashObjects(targetDir, files.map((f) => f.path), true) : files.map((f) => f.blob);
    const texts = new Map<string, FileText>();
    await mapLimit(
      files.map((f, i) => [f, ids[i]] as const),
      8,
      async ([f, id]) => {
        if (!id || f.status === 'A' || (targetDir && id !== blobs.get(f.path))) return;
        const disk = targetDir ? fs.readFile(path.join(targetDir, f.path), 'utf8') : undefined;
        const read = await Promise.all([show(this.root, at.baseSha, f.oldPath), catBlob(this.root, id), disk]).catch(() => undefined);
        const lf = (text: string) => text.replace(/\r\n/g, '\n');
        if (!read || (read[2] !== undefined && lf(read[2]) !== lf(read[1]))) return;
        texts.set(f.path, fileText(f.path, read[0], read[1]));
      },
    );
    return texts;
  }

  // Steps read from a write to the review file alone get their hunks from a full refresh, which isn't awaited, as this
  // runs in the queue the refresh joins. So do mechanical steps that name other files or declare other renames.
  private coverSteps(): void {
    const list = steps(this.data);
    if (list.length && ((!this.hunks && !this.coverageError) || JSON.stringify(mechanicalNeeds(list, this.files)) !== this.mechanicalFor)) void this.queueRefresh();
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

  private update(edit: (doc: ReviewDocument) => void): Promise<void> {
    return this.enqueue(async () => {
      const text = await fs.readFile(this.filePath, 'utf8');
      let doc: ReviewDocument;
      try {
        doc = new ReviewDocument(text, { roots: this.roots() });
      } catch (e) {
        this.fileError = fileError(e as Error, text);
        this.announce(false);
        throw new Error(`${path.basename(this.filePath)} ${describeFileError(this.fileError)}, so the change was not saved.`);
      }
      edit(doc);
      this.keepLines(doc);
      const next = doc.toString();
      await fs.writeFile(this.filePath, next);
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

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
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
    this.timer = setTimeout(() => void this.flush(), Math.max(0, Math.min(pause, this.firstEvent + longest - now)));
  }

  private async flush(): Promise<void> {
    this.timer = undefined;
    const { git, review, paths } = this.events;
    this.events = { git: false, review: false, paths: new Set() };
    if (this.ignored.size > 5000) this.ignored.clear();
    const unknown = [...paths].filter((file) => !this.ignored.has(file));
    let unsure = false;
    if (unknown.length && this.targetDir) {
      const ignored = await ignoredPaths(this.targetDir, unknown);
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
  private async reanchor(only?: Set<string>): Promise<boolean> {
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
    const placed = await this.place(async (file) => {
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

  // Puts each step's entries on the lines their code is on now, followed from the step's record while the agent hasn't
  // changed them since, and notes the files where code under them changed since that record and since the mark.
  // Returns whether any of that changed.
  // Comparisons of a recorded version of a file with its saved version, by both ids
  private readonly comparisons = new Map<string, Promise<Compared>>();

  private async place(text: (file: string) => Promise<string[] | undefined>): Promise<boolean> {
    const placed: Step[] = [];
    const stale: Record<string, string[]> = {};
    const marked: Record<string, { mark: StepMark; files: string[]; followed?: StepMark }> = {};
    const sinceHandoff = new Set(this.changedSinceHandoff().map((f) => f.path));
    // Where code at these lines of a version of a file is now, and whether it changed since; without lines, whether the
    // file did. A version git can't show, such as one pruned since, counts as changed unless the file is that version.
    const compared = new Map<string, Promise<Compared>>();
    const moved = async (blob: string, file: string, span: Span | null): Promise<{ span?: Span & { lost: boolean }; changed: boolean }> => {
      const current = this.blobs.get(file);
      if (blob === current) return { span: span ? { ...span, lost: false } : undefined, changed: false };
      // Kept across placements while the file's saved version is the same, so typing elsewhere doesn't diff it again
      const cache = current === undefined ? compared : this.comparisons;
      const key = JSON.stringify([blob, file, current]);
      if (!cache.has(key)) {
        if (cache.size >= 200) cache.clear();
        cache.set(key, this.compare(blob, file, text));
      }
      const versions = await cache.get(key);
      if (!versions) return { changed: true };
      const { before, after, map } = versions;
      if (!span) return { changed: before.length !== after.length || before.some((line, i) => line !== after[i]) };
      const now = stretch(before, after, span, map);
      return { span: now, changed: now.changed };
    };
    for (const step of steps(this.data)) {
      const record = followedRecord(this.handoff?.steps?.[step.id]);
      const follows = record?.written === writtenEntries(step);
      // While only its line numbers differ from the record's, its entries are as written, but code under it is still
      // checked from the record's lines, until the next hand-off takes a new one
      const checked = follows || record?.hash === stepHash(step);
      const mark = this.marks[step.id];
      // A mark's lines are those of the entries as they were then, which only line up while the step says the same
      const markLines = mark?.hash === stepHash(step) ? mark.lines : undefined;
      const named = new Set(stepFiles(step, this.files).map((f) => f.path));
      const changed = new Set<string>();
      const sinceMark = new Set<string>();
      // The mark taken again from the files' versions now, for the next hand-off to keep
      const follow = mark?.hash === stepHash(step) ? { blobs: { ...mark.blobs }, lines: markLines && [...markLines] } : undefined;
      const code: CodeRef[] = [];
      for (const [k, ref] of step.code.entries()) {
        const file = changedFileOf(ref.file, this.files)?.path ?? ref.file;
        let at = ref;
        if (checked) {
          const blob = record!.blobs[file];
          // A file the record has no version of, as it wasn't there then, counts as changed when it changed since the hand-off
          const now = blob === undefined ? { changed: sinceHandoff.has(file) } : await moved(blob, file, record!.lines[k]);
          if (now.changed || record!.stale.includes(file)) changed.add(file);
          if (follows && now.span && ref.startLine !== undefined) {
            const { start, end } = now.span;
            const lost = now.span.lost || record!.lost.includes(k);
            at = { ...ref, startLine: start, endLine: end, written: { start: ref.startLine, end: ref.endLine ?? ref.startLine }, ...(lost ? { lost } : {}) };
          }
        }
        if (mark && named.has(file)) {
          const blob = mark.blobs[file];
          const now = blob === undefined ? { changed: true } : await moved(blob, file, markLines?.[k] ?? null);
          if (now.changed || mark.changed?.includes(file)) sinceMark.add(file);
          const current = this.blobs.get(file);
          if (follow && blob !== undefined && current !== undefined) {
            follow.blobs[file] = current;
            if (follow.lines && now.span) follow.lines[k] = { start: now.span.start, end: now.span.end };
          }
        }
        code.push(at);
      }
      placed.push({ ...step, code });
      if (changed.size) stale[step.id] = [...changed];
      const followed = follow && { ...mark!, ...follow, marked: mark!.marked ?? mark!.blobs, changed: [...sinceMark] };
      if (mark) marked[step.id] = { mark, files: [...sinceMark], ...(followed ? { followed } : {}) };
    }
    const key = JSON.stringify([placed, stale, marked]);
    const same = key === this.placement?.key;
    // Unchanged steps keep their identity, so what was worked out from them, such as the coverage, is reused
    this.placement = { data: this.data, written: JSON.stringify(steps(this.data)), key, steps: same ? this.placement!.steps : placed, stale, marked };
    return !same;
  }

  // A version of a file next to the file now
  private async compare(blob: string, file: string, text: (file: string) => Promise<string[] | undefined>): Promise<Compared> {
    const before = /^[0-9a-f]{40,64}$/.test(blob) ? await this.blobLines(blob) : undefined;
    const after = before && (await text(file));
    return after ? { before: before!, after, map: lineMap(before!, after) } : undefined;
  }

  // A blob's lines, which never change, so it is only asked from git once
  private async blobLines(id: string): Promise<string[] | undefined> {
    let text = this.shown.get(id);
    if (text === undefined) {
      text = await catBlob(this.root, id).catch(() => undefined);
      if (text === undefined) return undefined;
      if (this.shown.size >= 200) this.shown.clear();
      this.shown.set(id, text);
    }
    return text.split(/\r?\n/);
  }

  private async savedLines(file: string): Promise<string[] | undefined> {
    const text = await fs.readFile(path.join(this.targetDir!, file), 'utf8').catch(() => undefined);
    return text?.split(/\r?\n/);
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
    let text = this.shown.get(key);
    if (text === undefined) {
      text = await show(this.root, sha, file);
      if (this.shown.size >= 200) this.shown.clear();
      this.shown.set(key, text);
    }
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

// What changed in a file since a version of it: the lines that are new, and the lines right below where lines of that
// version were removed
interface Since {
  added: Set<number>;
  removed: Set<number>;
}

// Whether a hunk holds a change since that version: a new line, or lines removed inside it or at its edges, below the
// line above a deletion
function changedSince(hunk: Hunk, since: Since): boolean {
  if (!hunk.added) return since.removed.has(hunk.start + 1);
  for (let line = hunk.start; line < hunk.start + hunk.added; line++) if (since.added.has(line) || since.removed.has(line)) return true;
  return since.removed.has(hunk.start + hunk.added);
}

// The reviewer's latest comment approving the plan, by its id
function latestApproval(threads: Thread[]): string | undefined {
  let latest: Comment | undefined;
  for (const t of threads) for (const c of t.comments) if (c.author === REVIEWER && c.body === PLAN_APPROVED && (!latest || (c.createdAt ?? '') >= (latest.createdAt ?? ''))) latest = c;
  return latest?.id;
}

function newComment(body: string) {
  return { id: newId(), author: REVIEWER, body, createdAt: new Date().toISOString() };
}

function commentKey(threadId: string, commentId: string): string {
  return `${threadId}\n${commentId}`;
}
