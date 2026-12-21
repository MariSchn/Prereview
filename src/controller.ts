import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CheckRow, Checks, failingLabel } from './checks';
import { CommentsController, ReviewComment, WalkthroughNotes } from './comments';
import { TreeNode, flatten } from './fileTree';
import { FileItem, FilesView, Grouping } from './filesView';
import { ChangedFile, branches, commitOf, commonDir, defaultBase, git, gitVersion, repoRoot, submodules, worktrees } from './git';
import { FileError, Placed, Thread, ThreadStatus, checkPastable, countStatuses, describeFileError, hasControlCharacter, reviewMarkdown, tildify, unlinked } from './model';
import { Overview, VIEW_TYPE, confirmDelete } from './overview';
import { Review, ReviewChange, SCHEME, contentProvider, createReview, deleteReview } from './review';
import { ReviewEntry, ReviewsView, Suggestion, countsLabel, entryLabel, reviewRoot } from './reviewsView';
import { Stop, TourStep, currentStop, hintPlace, steps, uncoveredChanges, walkthroughState } from './walkthrough';

const ACTIVE_KEY = 'prereview.activeReview';
const TERMINAL_KEY = 'prereview.agentTerminal';
const REVIEW_AGENT_TERMINAL_KEY = 'prereview.reviewAgentTerminal';
const HIDE_VIEWED_KEY = 'prereview.hideViewed';
const GROUPING_KEY = 'prereview.grouping';
const NOTES_HIDDEN_KEY = 'prereview.notesHidden';

// Which prompt to give an agent: the agent's, the review agent's, or the one asking the agent for a walkthrough or a plan
type Prompt = 'agent' | 'reviewAgent' | 'walkthrough' | 'plan';

type ReviewLocation = Pick<ReviewEntry, 'filePath' | 'root'>;

interface GitRepository {
  readonly rootUri: vscode.Uri;
}

interface GitApi {
  readonly state: 'uninitialized' | 'initialized';
  readonly repositories: readonly GitRepository[];
  readonly onDidChangeState: vscode.Event<GitApi['state']>;
  readonly onDidOpenRepository: vscode.Event<GitRepository>;
  readonly onDidCloseRepository: vscode.Event<GitRepository>;
}

interface GitExtension {
  readonly enabled: boolean;
  readonly onDidChangeEnablement: vscode.Event<boolean>;
  getAPI(version: 1): GitApi;
}

// The active review and everything that shows it: the trees, comment threads, overview and status bar
export class Controller implements vscode.Disposable {
  review?: Review;
  private readonly comments: CommentsController;
  private readonly notes: WalkthroughNotes;
  private readonly reviews = new ReviewsView();
  private readonly reviewsTree: vscode.TreeView<ReviewEntry | Suggestion>;
  private readonly files = new FilesView();
  private readonly tree: vscode.TreeView<TreeNode<ChangedFile>>;
  private readonly overview: Overview;
  private readonly checks: Checks;
  private readonly statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  private readonly disposables: vscode.Disposable[];
  private listener?: vscode.Disposable;
  private repositoryListeners: vscode.Disposable[] = [];
  private disposed = false;
  private counts = countStatuses([]);
  // Counts the reviews asked to open, so a slow one that finishes late doesn't replace a later choice
  private opening = 0;
  // The thread Next or Previous Open Thread last went to, and where that left the cursor
  private lastThread?: { id: string; cursor: string };
  // How many steps the walkthrough had at the last update, and the notice of one that arrived, waiting for the agent
  // to finish writing it
  private stepCount = 0;
  private arrival?: NodeJS.Timeout;
  private announced = new Set<string>();
  private notesHidden: boolean;
  // Counts the updates of the tour's notes, so a slow one doesn't replace a later one
  private tourVersion = 0;
  readonly restored: Promise<void>;
  // The context keys as last set, so VS Code is only told what changed
  private readonly contexts = new Map<string, string>();

  constructor(private readonly context: vscode.ExtensionContext) {
    this.comments = new CommentsController(vscode.Uri.joinPath(context.extensionUri, 'media'));
    this.notes = new WalkthroughNotes(vscode.Uri.joinPath(context.extensionUri, 'media'));
    this.reviewsTree = vscode.window.createTreeView('prereview.reviews', { treeDataProvider: this.reviews });
    this.tree = vscode.window.createTreeView('prereview.files', {
      treeDataProvider: this.files,
      manageCheckboxStateManually: true,
      showCollapseAll: true,
    });
    this.checks = new Checks(context.workspaceState, gitVersion());
    this.overview = new Overview(
      context.extensionUri,
      (thread) => (this.review ? openThread(this.review, thread) : Promise.resolve()),
      this.checks,
      (filePath) => this.stopChecks(filePath),
      (key, file, line, at) => this.openStopByKey(key, file, line, at),
    );
    this.statusItem.command = 'prereview.openOverview';
    this.disposables = [
      this.reviews,
      this.reviewsTree,
      this.reviews.onDidChangeTreeData(() => this.updateBadge()),
      this.reviews.onDidRead(() => {
        if (this.review && !fs.existsSync(this.review.filePath)) this.setReview(undefined);
        void this.checks.read(this.reviews.entries, this.review);
      }),
      this.checks,
      this.checks.onDidChange(() => {
        void this.overview.update();
        this.updateStatus();
      }),
      this.comments,
      this.notes,
      this.tree,
      this.overview,
      this.statusItem,
      { dispose: () => (this.listener?.dispose(), this.review?.dispose()) },
      vscode.workspace.registerTextDocumentContentProvider(SCHEME, contentProvider),
      vscode.window.registerFileDecorationProvider(this.files),
      vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
        deserializeWebviewPanel: async (panel) => {
          await this.restored;
          this.overview.restore(panel);
        },
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.reveal(editor && this.review?.fileOf(editor.document.uri));
        this.updateActiveFile();
      }),
      // Threads in a file that is on screen count as looked at
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        const files = new Set(editors.map((e) => this.review?.fileOf(e.document.uri)?.path));
        this.review?.markRead(this.review.data.threads.filter((t) => t.file && files.has(t.file)).map((t) => t.id));
      }),
      vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('comments.visible') && void this.overview.update()),
      this.tree.onDidChangeCheckboxState(async (event) => {
        try {
          for (const [node, state] of event.items) {
            const changed = node.kind === 'file' ? [node.file] : flatten(node.children);
            await this.review?.setViewed(changed, state === vscode.TreeItemCheckboxState.Checked);
          }
        } catch (e) {
          vscode.window.showErrorMessage(`Prereview: ${unlinked((e as Error).message)}`);
          // The checkbox shows the click, which didn't take
          this.files.redraw();
        }
      }),
      ...this.registerCommands(),
    ];
    this.files.hideViewed = context.workspaceState.get<boolean>(HIDE_VIEWED_KEY) ?? false;
    void this.setContext('prereview.hidingViewed', this.files.hideViewed);
    this.files.grouping = context.workspaceState.get<Grouping>(GROUPING_KEY) ?? 'folder';
    void this.setContext('prereview.grouping', this.files.grouping);
    this.notesHidden = context.workspaceState.get<boolean>(NOTES_HIDDEN_KEY) ?? false;
    void this.setContext('prereview.notesHidden', this.notesHidden);
    this.restored = this.restore();
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.arrival);
    for (const listener of this.repositoryListeners) listener.dispose();
    for (const disposable of this.disposables) disposable.dispose();
  }

  // Stops a review's checks, before it goes to the agent that made the change, which may change the code or run the
  // same checks meanwhile
  private stopChecks(filePath: string): Promise<void> {
    return this.checks.handOff(filePath);
  }

  // Opens a review file, unless another review was asked for while it loaded
  async open(filePath: string, root = this.reviews.entries.find((entry) => entry.filePath === filePath)?.root): Promise<Review | undefined> {
    const ticket = ++this.opening;
    if (filePath === this.review?.filePath) return this.review;
    const next = await Review.load(filePath, this.context.workspaceState, root);
    if (this.disposed || ticket !== this.opening) {
      next.dispose();
      return undefined;
    }
    this.setReview(next);
    return next;
  }

  private async restore(): Promise<void> {
    await this.watchRepositories();
    const saved = this.context.workspaceState.get<ReviewLocation | string>(ACTIVE_KEY);
    if (!saved || this.disposed) return;
    try {
      if (typeof saved === 'string') {
        // Older versions saved only the file path and used the first workspace folder's checkout.
        const folder = vscode.workspace.workspaceFolders?.[0];
        const previous = folder && (await repoRoot(folder.uri.fsPath).catch(() => undefined));
        const root = previous && (await reviewRoot(previous, saved));
        const checkout = path.dirname(path.dirname(saved));
        const own = await commonDir(checkout).catch(() => undefined);
        await this.open(saved, own && root && own === (await commonDir(root).catch(() => undefined)) ? root : undefined);
      } else {
        await this.open(saved.filePath, saved.root);
      }
    } catch (e) {
      // A file that can't be read is still listed under Reviews, to fix or finish it there
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') this.context.workspaceState.update(ACTIVE_KEY, undefined);
      else vscode.window.showWarningMessage(`Prereview: ${unlinked((e as Error).message)}`);
    }
  }

  private async watchRepositories(): Promise<void> {
    const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
    const git = await extension?.activate().then(undefined, () => undefined);
    if (this.disposed) return;
    const update = (roots: string[]) => {
      void this.setContext('prereview.noRepository', !roots.length);
      return this.reviews.setRoots(roots);
    };
    if (!git) return update([]);
    await new Promise<void>((ready) => {
      const connect = () => {
        for (const listener of this.repositoryListeners) listener.dispose();
        this.repositoryListeners = [];
        if (!git.enabled) {
          void update([]).then(ready);
          return;
        }
        const api = git.getAPI(1);
        const sync = () => {
          if (api.state === 'initialized') void update(api.repositories.map((repo) => repo.rootUri.fsPath)).then(ready);
        };
        this.repositoryListeners.push(api.onDidChangeState(sync), api.onDidOpenRepository(sync), api.onDidCloseRepository(sync));
        sync();
      };
      this.disposables.push(git.onDidChangeEnablement(connect), { dispose: () => ready() });
      connect();
    });
  }

  private setReview(next: Review | undefined): void {
    this.listener?.dispose();
    this.review?.dispose();
    this.review = next;
    this.files.touring = false;
    this.files.review = next;
    this.comments.setReview(next);
    this.overview.setReview(next);
    this.reviews.setActive(next?.filePath);
    this.counts = countStatuses(next?.data.threads ?? []);
    this.stepCount = next ? steps(next.data).length : 0;
    // A review started anew in the same file, after Finish, may announce its walkthrough again
    if (next && !this.stepCount) this.announced.delete(next.filePath);
    clearTimeout(this.arrival);
    this.arrival = undefined;
    this.listener = next?.onDidChange((change) => this.updateUi(change));
    next?.onDidRefresh(() => void this.checks.update(next));
    void this.checks.update(next);
    void Promise.resolve(this.setContext('prereview.active', !!next)).then(() => {
      if (this.review === next) this.updateUi({ external: false });
    });
    this.context.workspaceState.update(ACTIVE_KEY, next && { filePath: next.filePath, root: next.root });
  }

  private updateUi(change: ReviewChange): void {
    const review = this.review;
    this.files.refresh();
    this.comments.render();
    void this.overview.update();
    const next = countStatuses(review?.data.threads ?? []);
    if (review) {
      const viewed = review.files.filter((f) => review.viewState(f) === 'viewed').length;
      const updated = review.files.filter((f) => review.viewState(f) === 'updated').length;
      const counted = review.progress();
      const progress = counted.total ? ` · ${counted.reviewed} of ${counted.total} steps` : '';
      this.tree.description = review.title;
      this.tree.message = review.fileError
        ? `The review file ${describeFileError(review.fileError)}. Comments can't be saved until it is fixed.`
        : review.changesError
          ? review.changesError
          : review.files.length
            ? `${viewed} of ${review.files.length} files viewed${updated ? ` · ${updated} changed since viewed` : ''}${progress}`
            : undefined;
      if (change.external && this.counts.awaitingAgent > 0 && next.awaitingAgent === 0 && next.awaitingYou > 0 && !this.overview.visible) {
        vscode.window.showInformationMessage('The agent replied to all open threads.', 'Open Overview').then((choice) => {
          if (choice) this.overview.show();
        });
      }
      this.noticeWalkthrough(review, change);
    } else {
      this.tree.description = undefined;
      this.tree.message = undefined;
    }
    this.updateStatus();
    this.counts = next;
    this.updateViewedContext();
    this.updateActiveFile();
    void this.updateTour();
    const noFiles = !!review && review.files.length === 0;
    const clean = noFiles && !review.changesError && review.data.threads.length === 0;
    void this.setContext('prereview.noFiles', noFiles);
    void this.setContext('prereview.hasUpdated', !!review?.files.some((f) => review.viewState(f) === 'updated'));
    void this.setContext('prereview.noChanges', clean);
    void this.setContext('prereview.emptyDiff', noFiles && !clean && !review?.changesError);
    void this.setContext('prereview.changedSinceHandoff', !!review?.changedSinceHandoff().length);
    void this.setContext('prereview.canUndo', !!review?.canUndo);
    void this.setContext('prereview.walkthrough', review && walkthroughState(review.data));
    void this.setContext('prereview.plan', review?.planPhase ?? 'none');
    void this.setContext('prereview.hasWalkthrough', !!review && steps(review.data).length > 0);
  }

  private setContext(key: string, value: unknown): Thenable<unknown> {
    const json = JSON.stringify(value) ?? 'undefined';
    if (this.contexts.get(key) === json) return Promise.resolve();
    this.contexts.set(key, json);
    return vscode.commands.executeCommand('setContext', key, value);
  }

  // Whose turn it is, and the checks that fail on the code now, in the status bar
  private updateStatus(): void {
    const review = this.review;
    if (!review) return this.statusItem.hide();
    const failing = review.fileError ? 0 : this.checks.failing(review);
    this.statusItem.text = review.fileError ? '$(warning) Review file has an error' : statusText(countStatuses(review.data.threads), failing);
    this.statusItem.tooltip = review.fileError
      ? `Prereview: ${path.basename(review.filePath)} ${describeFileError(review.fileError)}`
      : `Prereview: ${review.title}`;
    this.statusItem.backgroundColor = failing ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
    this.statusItem.show();
  }

  // Tells about a walkthrough that arrived while the overview is hidden, once per review. Agents may write it in several
  // edits, so the notice waits until the review file has been quiet for a few seconds.
  private noticeWalkthrough(review: Review, change: ReviewChange): void {
    const count = steps(review.data).length;
    const arrived = !this.stepCount && count > 0 && !this.announced.has(review.filePath);
    this.stepCount = count;
    // Prereview's own writes never add steps, but may be the first to read the agent's
    if (!arrived && !(change.external && this.arrival)) return;
    clearTimeout(this.arrival);
    this.arrival = setTimeout(() => {
      this.arrival = undefined;
      const now = steps(review.data).length;
      if (review !== this.review || !now || this.announced.has(review.filePath)) return;
      this.announced.add(review.filePath);
      if (this.overview.visible) return;
      const what = review.planPhase ? 'plan' : 'walkthrough';
      vscode.window.showInformationMessage(`The agent wrote a ${what} (${now} step${now === 1 ? '' : 's'}).`, 'Open Overview').then((choice) => {
        if (choice) this.overview.show();
      });
    }, 3000);
  }

  // Each diff's title bar shows the viewed buttons for its own file, so the states are published per document
  private updateViewedContext(): void {
    const documents: Record<'viewed' | 'unviewed' | 'updated', string[]> = { viewed: [], unviewed: [], updated: [] };
    for (const f of this.review?.files ?? []) {
      const state = this.review!.viewState(f);
      for (const uri of this.review!.documentsOf(f)) {
        documents[state === 'viewed' ? 'viewed' : 'unviewed'].push(uri);
        if (state === 'updated') documents.updated.push(uri);
      }
    }
    void this.setContext('prereview.viewedDocuments', documents.viewed);
    void this.setContext('prereview.unviewedDocuments', documents.unviewed);
    void this.setContext('prereview.updatedDocuments', documents.updated);
  }

  // A multi-diff editor's title bar has the multi-diff itself as its resource, so there the viewed buttons
  // follow the file with the focus
  private updateActiveFile(): void {
    const file = this.activeFile();
    const state = file && this.review?.viewState(file);
    void this.setContext('prereview.activeFile', state && (state === 'viewed' ? 'viewed' : 'unviewed'));
    void this.setContext('prereview.activeFileUpdated', state === 'updated');
  }

  private updateBadge(): void {
    const awaiting = this.reviews.entries.reduce((n, e) => n + e.counts.awaitingYou, 0);
    this.reviewsTree.badge = awaiting ? { value: awaiting, tooltip: `${awaiting} thread${awaiting === 1 ? '' : 's'} awaiting you` } : undefined;
  }

  // Selects a file in Changed Files. Grouped by step, a file is under each step naming it: the tour selects it under its
  // current step, and elsewhere a file already selected stays selected where it is.
  private reveal(file?: ChangedFile): void {
    if (!file || !this.tree.visible) return;
    const selected = this.tree.selection[0];
    // Grouped by step, a file selected under one of its steps stays there
    if (this.files.grouping === 'step' && !this.files.touring && selected?.kind === 'file' && selected.file.path === file.path) return;
    const node = this.files.nodeOf(file.path, this.files.touring ? (this.review!.tour.step ?? null) : undefined);
    if (node) void Promise.resolve(this.tree.reveal(node, { select: true, focus: false })).catch(() => undefined);
  }

  // The active review, or the given one, as Markdown, with the lines its threads are on now
  // Pastes the prompt into the terminal the agent runs in, without pressing Enter, so it can be checked first. A review
  // agent often runs in another terminal, so its terminal is remembered separately.
  private async sendToTerminal(prompt: Prompt): Promise<void> {
    const review = this.review;
    if (!review) return;
    const reviewAgent = prompt === 'reviewAgent';
    const agent = reviewAgent ? 'review agent' : 'agent';
    const key = reviewAgent ? REVIEW_AGENT_TERMINAL_KEY : TERMINAL_KEY;
    // A check's terminal runs its command again, not an agent
    const terminals = (await Promise.all(vscode.window.terminals.map(async (t) => ((await this.checks.isCheckTerminal(t)) ? [] : [t])))).flat();
    if (!terminals.length) throw new Error(`Open a terminal with your ${agent} in it first.`);
    const last = this.context.workspaceState.get<string>(key);
    terminals.sort((a, b) => Number(b.name === last) - Number(a.name === last));
    const terminal =
      terminals.length === 1
        ? terminals[0]
        : (await vscode.window.showQuickPick(terminals.map((t) => ({ label: t.name, terminal: t })), { placeHolder: `The terminal your ${agent} runs in` }))?.terminal;
    if (!terminal) return;
    const text = reviewAgent
      ? review.reviewAgentPrompt()
      : prompt === 'walkthrough'
        ? review.walkthroughPrompt()
        : prompt === 'plan'
          ? review.planPrompt()
          : review.prompt();
    if (hasControlCharacter(text)) throw new Error('The prompt contains a control character, which the terminal would act on. Copy the prompt instead.');
    void this.context.workspaceState.update(key, terminal.name);
    if (!reviewAgent) await this.stopChecks(review.filePath);
    await (reviewAgent
      ? review.handOffToReviewAgent()
      : prompt === 'walkthrough'
        ? review.handOffForWalkthrough()
        : prompt === 'plan'
          ? review.handOffForPlan()
          : review.handOff());
    terminal.show();
    terminal.sendText(text, false);
  }

  // Shows the current step's notes and publishes the current stop's documents while the tour is on. A stop's title bar
  // shows Next Stop, and V goes there, also in a stop beside the overview while the overview has the focus.
  private async updateTour(): Promise<void> {
    const version = ++this.tourVersion;
    const review = this.review;
    const plan = review && this.files.touring ? await review.tourSteps() : [];
    if (version !== this.tourVersion) return;
    const at = review && currentStop(plan, review.tour);
    let documents: string[] = [];
    if (review && at) {
      const stop = at.step.stops[at.index];
      const file = review.files.find((f) => f.path === stop.file);
      const since = file && stop.since && at.step.step ? review.sinceReviewedUris(at.step.step, file).map(String) : [];
      documents = file ? [...review.documentsOf(file), ...since] : [review.headUri(stop.file).toString()];
      if (this.notesHidden) this.notes.hide();
      else this.notes.show(review, at.step, steps(review.data).length, stop.key);
    } else {
      this.notes.hide();
    }
    this.comments.showTourStops(new Set(review && at && !this.notesHidden ? at.step.stops.map(hintPlace) : []));
    void this.setContext('prereview.inStep', documents);
  }

  // Opens a stop of the tour: in its diff in the preview tab, with the cursor on its first changed line, or for an entry
  // in an unchanged file, the file. Only from the overview does it open beside.
  private async openStop(stop: Stop, beside = false, line = stop.line): Promise<void> {
    const review = this.review;
    if (!review) return;
    this.files.touring = true;
    this.files.refresh();
    await review.setTour({ ...review.tour, stop: stop.key, step: stop.step, entry: stop.entry });
    const at = new vscode.Position(line - 1, 0);
    const selection = new vscode.Range(at, at);
    const viewColumn = beside ? vscode.ViewColumn.Beside : undefined;
    const file = review.files.find((f) => f.path === stop.file);
    const step = steps(review.data).find((s) => s.id === stop.step);
    if (!file) await vscode.window.showTextDocument(review.headUri(stop.file), { selection, preview: true, viewColumn });
    else if (stop.since && step) {
      const title = `${path.posix.basename(file.path)} (since reviewed)`;
      await vscode.commands.executeCommand('vscode.diff', ...review.sinceReviewedUris(step, file), title, { preview: true, selection, viewColumn });
    } else await openDiff(review, file, selection, beside);
    await this.updateTour();
    // The diff may already be open, as when the tour moves on in the same file, so no editor change reveals the file
    this.reveal(file);
  }

  // Opens the current stop, or the first stop of the first step not reviewed
  private async continueTour(beside = false): Promise<void> {
    const review = this.review;
    if (!review) return;
    const plan = await review.tourSteps();
    const at = currentStop(plan, review.tour);
    if (at && !at.step.reviewed) return this.openStop(at.step.stops[at.index], beside);
    const next = plan.find((t) => !t.reviewed && t.stops.length);
    if (!next) return void vscode.window.showInformationMessage("That's the whole walkthrough.");
    await this.openStop(firstStop(next, review.tour.visited), beside);
  }

  // Notes the stop as visited and opens the next, for the changes no step claims the next not visited. After a step's
  // last stop, once every stop of it was visited, the step is reviewed and the tour moves into the next step not
  // reviewed; with a stop skipped, it goes back to that one. A step already reviewed is left as it is.
  private async nextStop(): Promise<void> {
    const review = this.review;
    if (!review) return;
    const plan = await review.tourSteps();
    const at = currentStop(plan, review.tour);
    if (!at || !this.files.touring) return this.continueTour();
    const stop = at.step.stops[at.index];
    const visited = [...new Set([...review.tour.visited, stop.key])];
    const after = at.step.stops.slice(at.index + 1);
    const unvisited = (stops: Stop[]) => stops.find((s) => !visited.includes(s.key));
    const next = (at.step.step ? after[0] : unvisited(after)) ?? (at.step.reviewed ? undefined : unvisited(at.step.stops));
    if (next) {
      await review.setTour({ ...review.tour, visited });
      return this.openStop(next);
    }
    // Completing the step notes the last visit, so undo takes it back too
    if (!at.step.reviewed) await this.completeStep(at.step);
    await this.goToNextStep(at.step);
  }

  private async previousStop(): Promise<void> {
    const review = this.review;
    if (!review) return;
    const plan = await review.tourSteps();
    const at = currentStop(plan, review.tour);
    if (!at || !this.files.touring) return this.continueTour();
    const before = at.index > 0 ? at.step.stops[at.index - 1] : plan.slice(0, at.i).reverse().find((t) => t.stops.length)?.stops.at(-1);
    if (!before) return void vscode.window.showInformationMessage('This is the first stop of the walkthrough.');
    await this.openStop(before);
  }

  // Marks the current step reviewed, whatever was visited of it, and moves into the next one not reviewed
  private async markStepReviewed(): Promise<void> {
    const review = this.review;
    if (!review) return;
    const at = currentStop(await review.tourSteps(), review.tour);
    if (!at) return void vscode.window.showInformationMessage('Start the walkthrough first.');
    await this.completeStep(at.step);
    await this.goToNextStep(at.step);
  }

  // Marks a step reviewed or, for the changes no step claims, every stop visited, and ticks the files that leaves
  // nothing unread in
  private async completeStep(step: TourStep): Promise<void> {
    const review = this.review!;
    await (step.step ? review.setStepReviewed(step.step, true) : review.visitStops(step.stops));
  }

  // Opens the next step not reviewed after this one, or else before it
  private async goToNextStep(from: TourStep): Promise<void> {
    const review = this.review!;
    const plan = await review.tourSteps();
    const i = plan.findIndex((t) => t.step?.id === from.step?.id);
    const next = [...plan.slice(i + 1), ...plan.slice(0, i + 1)].find((t) => !t.reviewed && t.stops.length);
    if (!next) return void vscode.window.showInformationMessage("That's the whole walkthrough.");
    await this.openStop(firstStop(next, review.tour.visited));
  }

  // A step's files from when it was marked reviewed to now, the current step's without an id
  private async showSinceReviewed(id?: string): Promise<void> {
    const review = this.review;
    if (!review) return;
    id ??= currentStop(await review.tourSteps(), review.tour)?.step.step?.id;
    const step = steps(review.data).find((s) => s.id === id);
    const files = step ? review.sinceReviewed(step) : [];
    if (!step || !files.length) {
      const text = step && review.stepState(step) === 'changed' ? "Only the step's text changed since you reviewed it." : "The step hasn't changed since you reviewed it.";
      return void vscode.window.showInformationMessage(text);
    }
    const resources = files.map((f) => {
      const uris = review.sinceReviewedUris(step, f);
      return [uris[1], ...uris];
    });
    await vscode.commands.executeCommand('vscode.changes', `Since reviewed: ${step.title}`, resources);
  }

  // A stop clicked in the overview, which opens beside it, at a change of it shown on the card at that change's line;
  // one that isn't a stop now opens like a mention
  private async openStopByKey(key: string, file: string, line?: number, at?: number): Promise<void> {
    const review = this.review;
    if (!review) return;
    const stop = (await review.tourSteps()).flatMap((t) => t.stops).find((s) => s.key === key);
    await (stop ? this.openStop(stop, true, at ?? stop.line) : this.openPath(file, line));
  }

  // A mention in a note keeps the tour: a stop of the current step at the line becomes the current one, and anything
  // else opens like a stop, for Continue to come back from
  private async openNoteLink(file: string, line?: number): Promise<void> {
    const review = this.review;
    if (!review) return;
    const at = currentStop(await review.tourSteps(), review.tour);
    const stop = at?.step.stops.find((s) => s.file === file && (!s.lines || line === undefined || (line >= s.lines.start && line <= s.lines.end)));
    if (stop) return this.openStop(stop, false, line ?? stop.line);
    const pos = line ? new vscode.Position(line - 1, 0) : undefined;
    // Notes link only changed files
    const changed = review.files.find((f) => f.path === file);
    if (changed) await openDiff(review, changed, pos && new vscode.Range(pos, pos));
  }

  private leaveTour(): void {
    this.files.touring = false;
    this.files.refresh();
    void this.updateTour();
  }

  private setNotesHidden(hidden: boolean): void {
    this.notesHidden = hidden;
    void this.context.workspaceState.update(NOTES_HIDDEN_KEY, hidden);
    void this.setContext('prereview.notesHidden', hidden);
    void this.updateTour();
  }

  private async markViewedAndNext(arg?: FileItem | ChangedFile | vscode.Uri): Promise<void> {
    const review = this.review;
    const file = this.fileArg(arg);
    if (!review || !file) return;
    await review.setViewed([file], true);
    const order = review.ordered(review.files);
    const after = [...order.slice(order.findIndex((f) => f.path === file.path) + 1), ...order];
    const next = after.find((f) => f.path !== file.path && review.viewState(f) !== 'viewed');
    if (next) await openDiff(review, next);
    else vscode.window.showInformationMessage('All files are viewed.');
  }

  // Opens the next or previous open thread after the cursor, in reading order
  private async goToThread(step: 1 | -1): Promise<void> {
    const review = this.review;
    if (!review) return;
    const order = review.ordered(review.files).map((f) => f.path);
    const threads = review.data.threads
      .filter((t) => !t.resolved && t.file && order.includes(t.file))
      .map((t) => ({ t, at: [order.indexOf(t.file!), review.position(t)?.start ?? 0] }))
      .sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1]);
    if (!threads.length) return void vscode.window.showInformationMessage('There are no open threads on changed files.');
    const editor = vscode.window.activeTextEditor;
    const file = editor && review.fileOf(editor.document.uri);
    const here = [file ? order.indexOf(file.path) : -1, editor ? editor.selection.active.line + 1 : 0];
    const from = (at: number[]) => at[0] - here[0] || at[1] - here[1];
    // A thread on deleted lines or on a whole file leaves the cursor where it was, so the next step starts from it
    const cursor = (e?: vscode.TextEditor) => e && `${e.document.uri}#${e.selection.active.line}`;
    const last = this.lastThread && this.lastThread.cursor === cursor(editor) ? threads.findIndex((x) => x.t.id === this.lastThread!.id) : -1;
    const next =
      last >= 0
        ? threads[(last + step + threads.length) % threads.length]
        : step > 0
          ? (threads.find((x) => from(x.at) > 0) ?? threads[0])
          : ([...threads].reverse().find((x) => from(x.at) < 0) ?? threads[threads.length - 1]);
    await openThread(review, next.t, false);
    review.markRead([next.t.id]);
    const after = cursor(vscode.window.activeTextEditor);
    this.lastThread = after ? { id: next.t.id, cursor: after } : undefined;
  }

  // Opens a file mentioned in a comment, in its diff if it changed, at the line given
  private async openPath(file: string, line?: number): Promise<void> {
    const review = this.review;
    if (!review) return;
    const at = line ? new vscode.Position(line - 1, 0) : undefined;
    const selection = at && new vscode.Range(at, at);
    const changed = review.files.find((f) => f.path === file);
    if (changed) await openDiff(review, changed, selection, true);
    else await vscode.window.showTextDocument(review.headUri(file), { selection, viewColumn: vscode.ViewColumn.Beside });
  }

  private setHideViewed(hide: boolean): void {
    this.files.hideViewed = hide;
    void this.context.workspaceState.update(HIDE_VIEWED_KEY, hide);
    void this.setContext('prereview.hidingViewed', hide);
    this.files.refresh();
  }

  private setGrouping(grouping: Grouping): void {
    this.files.grouping = grouping;
    void this.context.workspaceState.update(GROUPING_KEY, grouping);
    void this.setContext('prereview.grouping', grouping);
    this.files.refresh();
  }

  // The active review, or the given one, as Markdown, with its checks as the Checks card shows them and its walkthrough
  private async markdown(entry?: ReviewEntry): Promise<{ text: string; checks: CheckRow[] } | undefined> {
    const review = entry && entry.filePath !== this.review?.filePath ? undefined : this.review;
    // The Reviews list keeps an item while it looks the same, so the item's comments can be older than the file's
    const current = entry && (this.reviews.entries.find((e) => e.filePath === entry.filePath) ?? entry);
    // A file that can't be read has no comments to copy, unless it is the active review, which keeps the last ones read
    const data = review?.data ?? (current?.error ? undefined : current?.data);
    if (!data) return undefined;
    const root = review?.root ?? current?.root;
    const checks = await this.checks.report(root, review?.filePath ?? entry!.filePath, data);
    const text = reviewMarkdown(
      data,
      (t) => {
        const pos = review?.position(t) ?? (t.startLine === undefined ? undefined : { start: t.startLine, end: t.endLine ?? t.startLine });
        return pos && { start: pos.start, end: pos.end };
      },
      checks,
      review && { steps: review.placedSteps(), uncovered: uncoveredChanges(review.placedSteps(), review.files, review.coverage()), plan: await planMarkdown(review) },
    );
    return { text, checks: checks.rows };
  }

  private fileAt(uri?: vscode.Uri): ChangedFile | undefined {
    return uri ? this.review?.fileOf(uri) : undefined;
  }

  private activeFile(): ChangedFile | undefined {
    return this.fileAt(vscode.window.activeTextEditor?.document.uri);
  }

  // The file a command was run on: a Changed Files item, a file from the overview, an editor, or the active editor
  private fileArg(arg?: FileItem | ChangedFile | vscode.Uri): ChangedFile | undefined {
    if (arg instanceof vscode.Uri) return this.fileAt(arg) ?? this.activeFile();
    return arg ? ('kind' in arg ? arg.file : arg) : this.activeFile();
  }

  private registerCommands(): vscode.Disposable[] {
    const command = (id: string, fn: (...args: any[]) => unknown) =>
      vscode.commands.registerCommand(id, async (...args: any[]) => {
        try {
          await fn(...args);
        } catch (e) {
          vscode.window.showErrorMessage(`Prereview: ${unlinked((e as Error).message)}`);
        }
      });
    const { comments, overview } = this;
    return [
      command('prereview.startReview', async () => {
        await this.restored;
        if (!this.reviews.roots.length) throw new Error('Open a Git repository in Source Control first.');
        await this.reviews.refresh();
        const picked = await pickReview(this.reviews, this.context.workspaceState);
        if (!picked) return;
        void this.reviews.refresh();
        if (await this.open(picked.filePath, picked.root)) overview.show();
      }),
      command('prereview.reviewWorktree', async (suggestion: Suggestion) => {
        const picked = await reviewWorktree(suggestion, this.context.workspaceState);
        if (picked && (await this.open(picked.filePath, picked.root))) overview.show();
      }),
      command('prereview.switchReview', async (entry: ReviewEntry) => {
        if (await this.open(entry.filePath, entry.root)) overview.show();
      }),
      command('prereview.openOverview', () => overview.show()),
      command('prereview.openDiff', (arg: FileItem | ChangedFile, options?: { beside?: boolean }) => {
        this.leaveTour();
        const file = this.fileArg(arg);
        if (this.review && file) return openDiff(this.review, file, undefined, options?.beside);
      }),
      command('prereview.openFile', (arg?: FileItem | ChangedFile) => {
        const file = this.fileArg(arg);
        // A deleted file is only there in its old version
        if (this.review && file) return vscode.window.showTextDocument(file.status === 'D' ? this.review.baseUri(file.path) : this.review.headUri(file.path));
      }),
      command('prereview.copyFilePath', (arg?: FileItem | ChangedFile) => {
        const file = this.fileArg(arg);
        if (this.review && file) return vscode.env.clipboard.writeText(path.join(this.review.targetDir ?? this.review.root, file.path));
      }),
      command('prereview.copyRelativeFilePath', (arg?: FileItem | ChangedFile) => {
        const file = this.fileArg(arg);
        if (file) return vscode.env.clipboard.writeText(file.path);
      }),
      command('prereview.revealInExplorer', (arg?: FileItem | ChangedFile) => {
        const file = this.fileArg(arg);
        if (this.review && file) {
          return vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(path.join(this.review.targetDir ?? this.review.root, file.path)));
        }
      }),
      command('prereview.openSinceViewed', (arg: FileItem | ChangedFile, options?: { beside?: boolean }) => {
        const file = this.fileArg(arg);
        const uris = file && this.review?.sinceViewedUris(file);
        const title = file && `${path.posix.basename(file.path)} (since viewed)`;
        if (uris) return vscode.commands.executeCommand('vscode.diff', ...uris, title, { viewColumn: options?.beside ? vscode.ViewColumn.Beside : undefined });
      }),
      command('prereview.copyReviewMarkdown', async (entry?: ReviewEntry) => {
        const markdown = await this.markdown(entry);
        if (!markdown) {
          if (entry?.error) vscode.window.showErrorMessage(`Prereview: ${unlinked(`${path.basename(entry.filePath)} ${describeFileError(entry.error)}`)}, so its comments can't be copied.`);
          return;
        }
        await vscode.env.clipboard.writeText(markdown.text);
        vscode.window.showInformationMessage('Review copied as Markdown.');
      }),
      command('prereview.openAllSinceViewed', () => {
        const review = this.review;
        if (!review) return;
        const resources = review.ordered(review.files).flatMap((f) => {
          const uris = review.sinceViewedUris(f);
          return uris && review.viewState(f) === 'updated' ? [[uris[1], ...uris]] : [];
        });
        if (resources.length) return vscode.commands.executeCommand('vscode.changes', `Since viewed: ${review.title}`, resources);
      }),
      command('prereview.openAllChanges', () => {
        const review = this.review;
        if (!review) return;
        if (!review.files.length) return overview.show();
        const dir = review.targetDir ?? review.root;
        const resources = review.ordered(review.files).map((f) => [vscode.Uri.file(path.join(dir, f.path)), ...review.diffUris(f)]);
        return vscode.commands.executeCommand('vscode.changes', `Review: ${review.title}`, resources);
      }),
      command('prereview.markViewed', (arg?: FileItem | ChangedFile | vscode.Uri) => {
        const file = this.fileArg(arg);
        if (file) return this.review?.setViewed([file], true);
      }),
      command('prereview.markUnviewed', (arg?: FileItem | ChangedFile | vscode.Uri) => {
        const file = this.fileArg(arg);
        if (file) return this.review?.setViewed([file], false);
      }),
      command('prereview.copyReviewPath', async (entry?: ReviewEntry) => {
        const filePath = entry?.filePath ?? this.review?.filePath;
        if (!filePath) return;
        checkPastable(filePath);
        await this.stopChecks(filePath);
        if (filePath === this.review?.filePath) await this.review.handOff();
        await vscode.env.clipboard.writeText(filePath);
        vscode.window.showInformationMessage('Review path copied. Send it to your agent.');
      }),
      command('prereview.copyPrompt', async () => {
        const review = this.review;
        if (!review) return;
        const text = review.prompt();
        await this.stopChecks(review.filePath);
        await review.handOff();
        await vscode.env.clipboard.writeText(text);
        vscode.window.showInformationMessage('Prompt copied. Paste it into your agent.');
      }),
      command('prereview.sendToTerminal', () => this.sendToTerminal('agent')),
      command('prereview.copyReviewAgentPrompt', async () => {
        const review = this.review;
        if (!review) return;
        const text = review.reviewAgentPrompt();
        await review.handOffToReviewAgent();
        await vscode.env.clipboard.writeText(text);
        vscode.window.showInformationMessage('Prompt copied. Paste it into your review agent.');
      }),
      command('prereview.sendToReviewAgentTerminal', () => this.sendToTerminal('reviewAgent')),
      command('prereview.copyWalkthroughPrompt', async () => {
        const review = this.review;
        if (!review) return;
        const text = review.walkthroughPrompt();
        await this.stopChecks(review.filePath);
        await review.handOffForWalkthrough();
        await vscode.env.clipboard.writeText(text);
        vscode.window.showInformationMessage('Prompt copied. Paste it into the agent that made the change.');
      }),
      command('prereview.sendWalkthroughPromptToTerminal', () => this.sendToTerminal('walkthrough')),
      command('prereview.copyPlanPrompt', async () => {
        const review = this.review;
        if (!review) return;
        const text = review.planPrompt();
        await this.stopChecks(review.filePath);
        await review.handOffForPlan();
        await vscode.env.clipboard.writeText(text);
        vscode.window.showInformationMessage('Prompt copied. Paste it into the agent with the task.');
      }),
      command('prereview.sendPlanPromptToTerminal', () => this.sendToTerminal('plan')),
      command('prereview.approvePlan', () => this.review?.approvePlan()),
      command('prereview.reopenPlan', async () => {
        const review = this.review;
        if (review?.planPhase !== 'approved') return;
        // What would be lost is the approval this window kept
        const choice = review.approval
          ? await vscode.window.showWarningMessage(
              'Reopen the plan?',
              { modal: true, detail: 'It goes back to a draft, and Prereview forgets what you approved, so it no longer shows how the agent built it differently.' },
              'Reopen',
            )
          : 'Reopen';
        if (choice === 'Reopen') await review.reopenPlan();
      }),
      command('prereview.runChecks', () => this.review && this.checks.run(this.review)),
      command('prereview.stopChecks', () => this.review && this.checks.stop(this.review.filePath)),
      command('prereview.markViewedAndNext', (arg?: FileItem | ChangedFile | vscode.Uri) => this.markViewedAndNext(arg)),
      command('prereview.nextThread', () => this.goToThread(1)),
      command('prereview.previousThread', () => this.goToThread(-1)),
      command('prereview.applySuggestion', (threadId: string, commentId: string) => this.review?.applySuggestion(threadId, commentId)),
      command('prereview.openPath', (file: string, line?: number) => {
        this.leaveTour();
        return this.openPath(file, line);
      }),
      command('prereview.openNoteLink', (file: string, line?: number) => this.openNoteLink(file, line)),
      command('prereview.continueWalkthrough', (options?: { beside?: boolean }) => this.continueTour(options?.beside)),
      command('prereview.nextStop', () => this.nextStop()),
      command('prereview.previousStop', () => this.previousStop()),
      command('prereview.markStepReviewed', () => this.markStepReviewed()),
      command('prereview.showSinceReviewed', (id?: string) => this.showSinceReviewed(typeof id === 'string' ? id : undefined)),
      command('prereview.hideNotes', () => this.setNotesHidden(true)),
      command('prereview.showNotes', () => this.setNotesHidden(false)),
      command('prereview.openSinceComment', (arg: string | vscode.CommentThread, options?: { beside?: boolean }) => {
        const review = this.review;
        const id = typeof arg === 'string' ? arg : comments.threadIdOf(arg);
        const thread = review?.data.threads.find((t) => t.id === id);
        const uris = thread && review!.sinceCommentUris(thread);
        if (!thread || !uris) return vscode.window.showInformationMessage("The code hasn't changed since your last comment in this thread.");
        const pos = review!.position(thread);
        const at = pos && new vscode.Range(pos.start - 1, 0, pos.start - 1, 0);
        const viewColumn = options?.beside ? vscode.ViewColumn.Beside : undefined;
        return vscode.commands.executeCommand('vscode.diff', ...uris, `${path.posix.basename(thread.file!)} (since your comment)`, { selection: at, viewColumn });
      }),
      command('prereview.openSinceHandoff', () => {
        const review = this.review;
        if (!review) return;
        const resources = review.ordered(review.changedSinceHandoff()).flatMap((f) => {
          const uris = review.sinceHandoffUris(f);
          return uris ? [[uris[1], ...uris]] : [];
        });
        if (!resources.length) return vscode.window.showInformationMessage('Nothing changed since you handed the review to the agent.');
        return vscode.commands.executeCommand('vscode.changes', `Since hand-off: ${review.title}`, resources);
      }),
      command('prereview.openSinceApproved', () => {
        const review = this.review;
        if (!review) return;
        const resources = review.ordered(review.approvedChangedSince()).map((f) => {
          const uris = review.sinceApprovedUris(f);
          return [uris[1], ...uris];
        });
        if (!review.approval) return vscode.window.showInformationMessage("The plan wasn't approved in this window, so Prereview can't tell what changed since.");
        if (!resources.length) return vscode.window.showInformationMessage('None of the files you viewed changed since you approved the plan.');
        return vscode.commands.executeCommand('vscode.changes', `Since approved: ${review.title}`, resources);
      }),
      command('prereview.openUnviewedChanges', () => {
        const review = this.review;
        if (!review) return;
        const resources = review
          .ordered(review.files)
          .filter((f) => !f.generated && review.viewState(f) !== 'viewed')
          .map((f) => [vscode.Uri.file(path.join(review.targetDir ?? review.root, f.path)), ...review.diffUris(f)]);
        if (!resources.length) return vscode.window.showInformationMessage('All files are viewed.');
        return vscode.commands.executeCommand('vscode.changes', `Not viewed: ${review.title}`, resources);
      }),
      command('prereview.hideViewedFiles', () => this.setHideViewed(true)),
      command('prereview.showViewedFiles', () => this.setHideViewed(false)),
      command('prereview.groupByStep', () => this.setGrouping('step')),
      command('prereview.groupByFolder', () => this.setGrouping('folder')),
      command('prereview.openReviewFile', async (entry?: { filePath: string; error?: FileError }) => {
        const filePath = entry?.filePath ?? this.review?.filePath;
        if (!filePath) return;
        const error = entry ? entry.error : this.review?.fileError;
        const at = error?.line === undefined ? undefined : new vscode.Position(error.line - 1, (error.column ?? 1) - 1);
        await vscode.window.showTextDocument(vscode.Uri.file(filePath), { selection: at && new vscode.Range(at, at) });
      }),
      command('prereview.refresh', () => this.review?.refresh()),
      command('prereview.undo', () => this.review?.undo()),
      command('prereview.finishReview', async (entry?: ReviewEntry) => {
        const filePath = entry?.filePath ?? this.review?.filePath;
        if (!filePath) return;
        const title = entry ? entryLabel(entry) : this.review!.title;
        const markdown = await this.markdown(entry);
        const copy = markdown ? 'Copy as Markdown and Finish' : undefined;
        const failing = markdown?.checks.filter((r) => r.tone === 'failing').length;
        const choice = await vscode.window.showWarningMessage(
          `Finish the review of ${title}?`,
          {
            modal: true,
            detail: `${failing ? `${failingLabel(failing)} on the current code. ` : ''}This deletes ${path.basename(filePath)} and all its comments.${copy ? ' To keep them, copy them as Markdown first.' : ''}`,
          },
          'Finish Review',
          ...(copy ? [copy] : []),
        );
        if (!choice) return;
        if (choice === copy) await vscode.env.clipboard.writeText((await this.markdown(entry))?.text ?? markdown!.text);
        await this.checks.finish(filePath);
        if (filePath === this.review?.filePath) this.setReview(undefined);
        await deleteReview(filePath, this.context.workspaceState);
        await this.reviews.refresh();
      }),
      command('prereview.createThread', (reply: vscode.CommentReply) => comments.createThread(reply)),
      command('prereview.reply', (reply: vscode.CommentReply) => comments.reply(reply)),
      command('prereview.replyAndResolve', (reply: vscode.CommentReply) => comments.reply(reply, true)),
      command('prereview.expandThread', (id: string) => comments.expandThread(id)),
      command('prereview.resolve', (thread: vscode.CommentThread) => comments.setResolved(thread, true)),
      command('prereview.unresolve', (thread: vscode.CommentThread) => comments.setResolved(thread, false)),
      command('prereview.editComment', (comment: ReviewComment) => comments.editComment(comment)),
      command('prereview.saveComment', (comment: ReviewComment) => comments.saveComment(comment)),
      command('prereview.cancelEdit', (comment: ReviewComment) => comments.cancelEdit(comment)),
      command('prereview.deleteComment', async (comment: ReviewComment) => {
        if (await confirmDelete()) await comments.deleteComment(comment);
      }),
    ];
  }
}

function statusText(counts: Record<ThreadStatus, number>, failing: number): string {
  const [icon, text, but = ' · '] = counts.awaitingYou
    ? ['comment-unresolved', `${counts.awaitingYou} awaiting you`]
    : counts.awaitingAgent
      ? ['comment-discussion', `${counts.awaitingAgent} awaiting agent`]
      : counts.resolved
        ? ['pass', 'All threads resolved', ', but ']
        : ['comment-discussion', 'Review'];
  return failing ? `$(error) ${text}${but}${failingLabel(failing)}` : `$(${icon}) ${text}`;
}

// How the open review's steps hold to the plan approved in its window, for Copy as Markdown
async function planMarkdown(review: Review): Promise<Placed['plan']> {
  const facts = await review.planFacts();
  if (!facts) return undefined;
  const { changes, notBuilt } = facts;
  return { notBuilt: notBuilt ?? [], changed: [...changes.changed.keys()], added: [...changes.added], dropped: changes.dropped.map((d) => d.step.title) };
}

// Where to start in a step: its first stop not visited, or its first
function firstStop(step: TourStep, visited: string[]): Stop {
  return step.stops.find((s) => !visited.includes(s.key)) ?? step.stops[0];
}

// From the overview, diffs open beside it, so it stays in view as a list of what to look at
function openDiff(review: Review, file: ChangedFile, selection?: vscode.Range, beside = false) {
  const [left, right] = review.diffUris(file);
  const viewColumn = beside ? vscode.ViewColumn.Beside : undefined;
  return vscode.commands.executeCommand('vscode.diff', left, right, review.diffTitle(file), { preview: true, selection, viewColumn });
}

async function openThread(review: Review, thread: Thread, beside = true): Promise<void> {
  const uri = review.threadUri(thread);
  if (!uri || !thread.file) return;
  const pos = review.position(thread);
  const range = pos && new vscode.Range(pos.start - 1, 0, pos.end - 1, 0);
  const file = review.files.find((f) => f.path === thread.file);
  if (!file) {
    await vscode.window.showTextDocument(uri, { selection: range, viewColumn: beside ? vscode.ViewColumn.Beside : undefined });
    return;
  }
  await openDiff(review, file, thread.side === 'base' ? undefined : range, beside);
  if (thread.side === 'base' && range) {
    const editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString());
    editor?.revealRange(range, vscode.TextEditorRevealType.InCenter);
  }
}

// Asks for a review to open, or what to compare in a new one, and returns the path of its file
async function pickReview(reviews: ReviewsView, state: vscode.Memento): Promise<ReviewLocation | undefined> {
  const existing = reviews.entries.map((e) => ({
    label: e.error ? `$(warning) ${entryLabel(e)}` : e.data.title || entryLabel(e),
    description: [reviews.roots.length > 1 && vscode.workspace.asRelativePath(e.root, true), e.data.title && entryLabel(e)].filter(Boolean).join(' · '),
    detail: e.error ? `${path.basename(e.filePath)} ${describeFileError(e.error)}` : countsLabel(e.counts),
    filePath: e.filePath,
    root: e.root,
  }));
  const worktreeItems = reviews.suggestions.map((s) => ({ ...s, label: `$(add) Review ${s.branch}`, description: `worktree at ${tildify(s.dir)}` }));
  if (existing.length || worktreeItems.length) {
    const separator = (label: string) => ({ label, kind: vscode.QuickPickItemKind.Separator });
    const picked = await vscode.window.showQuickPick(
      [
        { label: '$(add) New Review…' },
        ...(worktreeItems.length ? [separator('Agent worktrees'), ...worktreeItems] : []),
        ...(existing.length ? [separator('Open reviews'), ...existing] : []),
      ],
      { placeHolder: 'Open a review or start a new one' },
    );
    if (!picked) return undefined;
    if ('filePath' in picked) return picked;
    if ('branch' in picked) return reviewWorktree(picked, state);
  }
  const repo = await pickRepository(reviews.roots);
  if (!repo) return undefined;
  const refs = await branches(repo);
  const base = await pickBase(repo, refs);
  if (!base) return undefined;
  const head = (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  const trees = await worktrees(repo);
  const elsewhere = (r: string) => trees.has(r) && !!path.relative(trees.get(r)!, repo);
  const candidates = refs.filter((r) => r !== base).sort((a, b) => Number(elsewhere(b)) - Number(elsewhere(a)));
  const targets: (vscode.QuickPickItem & { target: string | null })[] = [
    { label: '$(edit) Working tree', description: `${head} + uncommitted changes`, target: null },
    ...candidates.map((r) => ({
      label: r,
      description: elsewhere(r) ? `$(folder) worktree at ${tildify(trees.get(r)!)}, includes uncommitted changes` : undefined,
      target: r,
    })),
  ];
  const picked = await vscode.window.showQuickPick(targets, { placeHolder: `Compare ${base} with` });
  if (!picked) return undefined;
  return { filePath: await createReview(repo, base, picked.target, state), root: repo };
}

// The registered repositories and their checked-out submodules
async function pickRepository(roots: readonly string[]): Promise<string | undefined> {
  const items = new Map(roots.map((root) => [root, { label: `$(repo) ${path.basename(root)}`, description: tildify(root), dir: root }]));
  const subs = await Promise.all(roots.map((root) => submodules(root).catch(() => [])));
  for (const [i, root] of roots.entries()) {
    for (const sub of subs[i]) {
      const dir = path.join(root, sub);
      if (!items.has(dir)) items.set(dir, { label: `$(file-submodule) ${sub}`, description: tildify(dir), dir });
    }
  }
  if (items.size <= 1) return roots[0];
  const picked = await vscode.window.showQuickPick([...items.values()], { placeHolder: 'Repository to review' });
  return picked?.dir;
}

// Starts a review of a worktree's branch against the default branch, and asks for a base only without one
async function reviewWorktree({ root, branch }: Suggestion, state: vscode.Memento): Promise<ReviewLocation | undefined> {
  const refs = await branches(root);
  const base = defaultBase(refs) ?? (await pickBase(root, refs));
  return base ? { filePath: await createReview(root, base, branch, state), root } : undefined;
}

// A branch, most recently committed first, or any commit, tag or revision such as HEAD~3 typed in. A typed one
// is pinned to the commit it points at now, so the review doesn't shift as new commits come in.
async function pickBase(root: string, refs: string[]): Promise<string | undefined> {
  const preferred = defaultBase(refs);
  const items = (preferred ? [preferred, ...refs.filter((r) => r !== preferred)] : refs).map((label) => ({ label }));
  const quickPick = vscode.window.createQuickPick();
  quickPick.placeholder = 'Base to compare against: a branch, or type a commit, tag or HEAD~3';
  quickPick.items = items;
  quickPick.onDidChangeValue((value) => {
    const typed = value.trim();
    quickPick.items = typed && !refs.includes(typed) ? [{ label: typed, description: 'commit, tag or revision' }, ...items] : items;
  });
  const picked = await new Promise<string | undefined>((resolve) => {
    quickPick.onDidAccept(() => {
      resolve(quickPick.selectedItems[0]?.label);
      quickPick.hide();
    });
    quickPick.onDidHide(() => resolve(undefined));
    quickPick.show();
  });
  quickPick.dispose();
  if (!picked || refs.includes(picked)) return picked;
  return (await commitOf(root, picked)).slice(0, 12);
}
