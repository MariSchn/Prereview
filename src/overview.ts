import { randomBytes } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { Caller, unchangedCallers } from './callers';
import { Checks } from './checks';
import { Hits, changeTests, countsIn, readLcov } from './coverage';
import { Prompt } from './handoff';
import {
  CodeRef,
  Flow,
  REVIEWER,
  Sequence,
  Step,
  Table,
  Thread,
  Walkthrough,
  authorName,
  checkKey,
  commentKind,
  countStatuses,
  describeFileError,
  fence,
  suggestions,
  threadStatus,
  unlinked,
  withoutSuggestion,
} from './model';
import { approvedStep, notBuiltRequest, planHash, stepText, textDiff } from './plan';
import { Position, Review } from './review';
import { changeMap, codeState, flowLayers, lineAfter, removedState } from './visual';
import { Claim, changedFileOf, checkLabel, currentStop, entryFlag, filesInSteps, fixRequest, hunkSpan, moveLabel, notInWalkthrough, stepFiles, stopKeys, steps, threadInStep, walkthroughState } from './walkthrough';
import { CheckRow, CodeView, Command, ExtensionMessage, PageMessage, State, ThreadView } from './webview/protocol';

// How many of a step's changes that aren't its common edit the card shows
const SHOWN_DIFFERENT = 10;

// Lines of each side a change shows in a step's card
const MINI_DIFF = 12;

export const VIEW_TYPE = 'prereview.overview';
const COMMANDS: Command[] = ['openAllChanges', 'openAllSinceViewed', 'openSinceHandoff', 'finishReview', 'refresh', 'sendWalkthroughPromptToTerminal', 'sendPlanPromptToTerminal', 'openSinceApproved', 'runChecks', 'stopChecks'];
const AFTER_CLICKS = new Set<PageMessage['type']>(['approvePlan', 'command', 'copyPrompt', 'sendToTerminal', 'copyReviewAgentPrompt', 'sendToReviewAgentTerminal', 'copyWalkthroughPrompt', 'copyPlanPrompt']);
// The page's scripts, which share one scope. The last one starts the page.
const SCRIPTS = ['dom', 'header', 'conversation', 'files', 'checks', 'walkthrough', 'pictures', 'page'];
const CONTEXT = 2;

export async function confirmDelete(): Promise<boolean> {
  return (await vscode.window.showWarningMessage('Delete this comment?', { modal: true }, 'Delete')) === 'Delete';
}

export class Overview implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private review?: Review;
  private version = 0;
  // The state the page shows; posting it again would only rebuild the page
  private posted?: string;
  private rendered = new Map<string, string>();
  private stale = new Map<string, string>();
  // The page's clicks, handled one after another, how many of them aren't done yet, and the number of the last one done
  private clicks: Promise<void> = Promise.resolve();
  private waiting = 0;
  private clicked = 0;
  // The code outside the change that calls what it changed, by review, with the code it was found on. Language servers
  // can take a while, so Prereview looks it up in the background, for one review at a time.
  private callers = new Map<string, { key: string; found: { callers: Caller[]; more: number } }>();
  private findingCallers = false;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly openThread: (thread: Thread) => Thenable<unknown>,
    private readonly checks: Checks,
    // Gets the review ready for the agent a prompt is for, and gives the prompt
    private readonly handOver: (review: Review, prompt: Prompt) => Promise<string>,
    // Opens a stop of the walkthrough tour by its key, at the line `at` if given, or the file and line if it isn't one
    private readonly openStop: (key: string, file: string, line?: number, at?: number) => Promise<void>,
  ) {}

  setReview(review: Review | undefined): void {
    this.review = review;
    if (review) void this.update();
    else this.panel?.dispose();
  }

  get visible(): boolean {
    return !!this.panel?.visible;
  }

  show(): void {
    if (!this.review) return;
    if (this.panel) return this.panel.reveal();
    this.adopt(
      vscode.window.createWebviewPanel(VIEW_TYPE, 'Review', vscode.ViewColumn.Active, {
        enableScripts: true,
        retainContextWhenHidden: true,
      }),
    );
  }

  // Takes over the panel VS Code brings back after a reload, or closes it when there is no review to show
  restore(panel: vscode.WebviewPanel): void {
    if (!this.review || this.panel) return panel.dispose();
    this.adopt(panel);
  }

  private adopt(panel: vscode.WebviewPanel): void {
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    const scripts = vscode.Uri.joinPath(this.extensionUri, 'out', 'webview');
    this.panel = panel;
    panel.iconPath = this.icon(false);
    const webview = panel.webview;
    webview.options = { enableScripts: true, localResourceRoots: [media, scripts] };
    const nonce = randomBytes(16).toString('hex');
    webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${webview.asWebviewUri(vscode.Uri.joinPath(media, 'overview.css'))}">
<title>Review</title>
</head>
<body>
<main id="app"></main>
${SCRIPTS.map((name) => `<script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(scripts, `${name}.js`))}"></script>`).join('\n')}
</body>
</html>`;
    webview.onDidReceiveMessage(async (message) => {
      // A text box keeps what was typed in it until this says that it is saved
      const answer = (type: 'sent' | 'failed') => message?.box && webview.postMessage({ type, box: message.box, reviewId: message.reviewId } satisfies ExtensionMessage);
      try {
        await this.handle(message);
        void answer('sent');
      } catch (e) {
        void answer('failed');
        void vscode.window.showErrorMessage(`Prereview: ${unlinked((e as Error).message)}`);
      }
    });
    panel.onDidChangeViewState(() => {
      if (panel.visible) void webview.postMessage({ type: 'shown' } satisfies ExtensionMessage);
    });
    this.panel.onDidDispose(() => {
      this.panel = undefined;
      this.posted = undefined;
    });
  }

  async update(): Promise<void> {
    const version = ++this.version;
    // The page shows its clicks by itself, so it gets one state once they are done, not one for each change they make
    if (!this.panel || !this.review || this.waiting) return;
    const state = await this.state(this.review);
    if (version !== this.version || !this.panel) return;
    this.stale = this.rendered;
    this.rendered = new Map();
    this.panel.title = `Review: ${state.title}`;
    this.panel.iconPath = this.icon(state.counts.awaitingYou > 0);
    const posted = JSON.stringify(state);
    if (posted === this.posted) return;
    this.posted = posted;
    await this.panel.webview.postMessage({ type: 'state', state } satisfies ExtensionMessage);
  }

  dispose(): void {
    this.panel?.dispose();
  }

  // Handles a click of the page after the ones before it, so an undo takes back the last of them. The page then gets the
  // state with its number, also when it failed, to stop showing it as done.
  private async inTurn(run: () => Promise<void>, click?: number): Promise<void> {
    this.waiting++;
    const done = this.clicks.then(run);
    this.clicks = done.catch(() => undefined);
    try {
      await done;
    } finally {
      this.waiting--;
      if (click !== undefined) this.clicked = click;
      void this.update();
    }
  }

  private async handle(message: PageMessage & { reviewId?: string }): Promise<void> {
    const review = this.review;
    if (!review || typeof message?.type !== 'string') return;
    // Sent from the page while it still showed another review
    if (message.type !== 'ready' && message.reviewId !== review.filePath) return;
    // These read what the clicks before them change
    if (AFTER_CLICKS.has(message.type)) await this.clicks;
    const body = 'body' in message && typeof message.body === 'string' ? message.body.trim() : '';
    switch (message.type) {
      case 'ready':
        this.posted = undefined;
        return this.update();
      case 'open': {
        const thread = review.data.threads.find((t) => t.id === message.id);
        if (!thread) return;
        await this.openThread(thread);
        review.markRead([thread.id]);
        return;
      }
      case 'copyPrompt':
        return vscode.env.clipboard.writeText(await this.handOver(review, 'agent'));
      case 'sendToTerminal':
        return vscode.commands.executeCommand('prereview.sendToTerminal');
      case 'copyReviewAgentPrompt':
        return vscode.env.clipboard.writeText(await this.handOver(review, 'reviewAgent'));
      case 'sendToReviewAgentTerminal':
        return vscode.commands.executeCommand('prereview.sendToReviewAgentTerminal');
      case 'copyWalkthroughPrompt':
        return vscode.env.clipboard.writeText(await this.handOver(review, 'walkthrough'));
      case 'copyPlanPrompt':
        return vscode.env.clipboard.writeText(await this.handOver(review, 'plan'));
      // With what the page showed of the plan, so a plan the agent changed meanwhile isn't approved unread
      case 'approvePlan':
        if (typeof message.hash === 'string') await review.plan.approve(message.hash);
        return;
      case 'reopenPlan':
        return vscode.commands.executeCommand('prereview.reopenPlan');
      case 'applySuggestion':
        return this.inTurn(() => review.applySuggestion(message.id, message.commentId));
      case 'openPath':
        if (typeof message.path !== 'string') return;
        await vscode.commands.executeCommand('prereview.openPath', message.path, typeof message.line === 'number' ? message.line : undefined);
        return;
      case 'seen':
        // A panel hidden behind another tab still reports its cards on screen
        if (Array.isArray(message.ids) && this.panel?.visible) review.markRead(message.ids.filter((id: unknown): id is string => typeof id === 'string'));
        return;
      case 'sinceComment':
        return vscode.commands.executeCommand('prereview.openSinceComment', message.id, { beside: true });
      case 'reply':
        if (!body) return;
        // Undo takes back the resolve
        return message.resolve === true ? this.inTurn(() => review.reply(message.id, body, true)) : review.reply(message.id, body);
      case 'resolve':
        return this.inTurn(() => review.setResolved(message.id, message.resolved === true), message.click);
      case 'undo':
        return this.inTurn(() => review.undo());
      case 'comment': {
        if (!body) return;
        const step = message.step === undefined ? undefined : steps(review.data).find((s) => s.id === message.step);
        if (message.step !== undefined && !step) throw new Error('This step is no longer in the walkthrough.');
        await review.addThread({ ...(step ? { step: step.id } : {}), ...(message.explain === true ? { explain: true } : {}) }, body);
        return;
      }
      case 'decide': {
        const walkthrough = review.data.walkthrough;
        const decision = typeof walkthrough === 'object' ? walkthrough.decisions?.find((d) => d.id === message.id) : undefined;
        if (!decision?.options.includes(message.option)) throw new Error('This decision is no longer in the walkthrough.');
        return review.choose(decision, message.option);
      }
      case 'openStep': {
        const list = steps(review.data);
        const i = list.findIndex((s) => s.id === message.id);
        const files = i < 0 ? [] : stepFiles(list[i], review.files);
        if (!files.length) return;
        const dir = review.targetDir ?? review.root;
        const resources = files.map((f) => [vscode.Uri.file(path.join(dir, f.path)), ...review.diffUris(f)]);
        await vscode.commands.executeCommand('vscode.changes', `Step ${i + 1}/${list.length} · ${list[i].title}`, resources);
        return;
      }
      case 'openStop':
        if (typeof message.path === 'string') {
          const number = (value: unknown) => (typeof value === 'number' ? value : undefined);
          await this.openStop(String(message.key), message.path, number(message.line), number(message.at));
        }
        return;
      case 'continueWalkthrough':
        return vscode.commands.executeCommand('prereview.continueWalkthrough', { beside: true });
      case 'stepReviewed':
        return this.inTurn(async () => {
          const step = steps(review.data).find((s) => s.id === message.id);
          if (step) await review.progress.setStepReviewed(step, message.reviewed === true);
        }, message.click);
      case 'stepSinceReviewed':
        if (typeof message.id === 'string') await vscode.commands.executeCommand('prereview.showSinceReviewed', message.id);
        return;
      case 'stepSinceHandoff': {
        const step = steps(review.data).find((s) => s.id === message.id);
        const change = step && review.progress.stepChange(step);
        if (!step || change?.kind !== 'stale') return;
        const resources = change.files.map((file) => {
          const uris = review.handoff.describedUris(step, file);
          return [uris[1], ...uris];
        });
        await vscode.commands.executeCommand('vscode.changes', `Since described: ${step.title}`, resources);
        return;
      }
      case 'edit':
        if (body) await review.editComment(message.id, message.commentId, body);
        return;
      case 'delete':
        if (await confirmDelete()) await review.deleteComment(message.id, message.commentId);
        return;
      case 'command':
        if (COMMANDS.includes(message.name)) await vscode.commands.executeCommand(`prereview.${message.name}`);
        return;
      // The key only finds the row; what runs is the command of the row in the extension's own state
      case 'runCheck':
        if (typeof message.key === 'string') await this.checks.run(review, [message.key]);
        return;
      case 'showCheckOutput':
        if (typeof message.key === 'string') await this.checks.showOutput(review.filePath, message.key);
        return;
      // Without a key, the reviewer types the command
      case 'pinCheck':
        return this.checks.pin(review, typeof message.key === 'string' ? message.key : undefined);
      case 'unpinCheck':
        if (typeof message.key === 'string') await this.checks.unpin(review, message.key);
        return;
      case 'openReviewFile':
        return vscode.commands.executeCommand('prereview.openReviewFile');
      case 'openFile': {
        const file = review.files.find((f) => f.path === message.path);
        if (file) await vscode.commands.executeCommand('prereview.openDiff', file, { beside: true });
        return;
      }
      case 'sinceViewed': {
        const file = review.files.find((f) => f.path === message.path);
        if (file) await vscode.commands.executeCommand('prereview.openSinceViewed', file, { beside: true });
        return;
      }
      case 'viewed':
        return this.inTurn(async () => {
          const file = review.files.find((f) => f.path === message.path);
          if (file) await review.setViewed([file], message.viewed === true);
        }, message.click);
    }
  }

  private async state(review: Review): Promise<State> {
    const counts = countStatuses(review.data.threads);
    const threads: ThreadView[] = [];
    const stepList = steps(review.data);
    for (const t of review.data.threads) {
      const status = threadStatus(t);
      const pos = review.position(t);
      let snippet: ThreadView['snippet'];
      if (pos && t.file && t.snippet !== undefined) {
        const source = pos.outdated ? undefined : review.source(t);
        const lines = source && pos.end <= source.length ? source : undefined;
        let start = pos.start;
        let end = pos.end;
        if (lines) {
          start = Math.max(1, start - CONTEXT);
          end = Math.min(lines.length, end + CONTEXT);
          while (start < pos.start && !lines[start - 1].trim()) start++;
          while (end > pos.end && !lines[end - 1].trim()) end--;
        }
        const code = lines ? lines.slice(start - 1, end).join('\n') : t.snippet;
        snippet = { start, focus: [pos.start, pos.end], lines: await this.highlight(t.file, code) };
      }
      threads.push({
        id: t.id,
        status,
        file: t.file,
        where: where(t, pos),
        outdated: !!pos?.outdated,
        base: t.side === 'base',
        snippet,
        comments: await Promise.all(
          t.comments.map(async (c) => {
            const suggested = c.author === REVIEWER ? suggestions(c.body)[0] : undefined;
            return {
              id: c.id,
              author: authorName(c.author),
              mine: c.author === REVIEWER,
              time: review.commentTime(t, c),
              isNew: review.isNew(t, c),
              html: await this.markdown(suggested === undefined ? c.body : withoutSuggestion(c.body)),
              body: c.author === REVIEWER ? c.body : undefined,
              suggestion: suggested === undefined ? undefined : { removed: replaced(review, t, pos), added: suggested.split('\n') },
            };
          }),
        ),
        unreadable: t.unreadable,
        kind: commentKind(t.comments[0]?.body ?? ''),
        unread: review.unread(t),
        canApply: review.canApply(t),
        sinceComment: !!review.sinceCommentUris(t),
        step: stepLabel(review, stepList, t),
      });
    }
    const { data } = review;
    const inSteps = filesInSteps(stepList, review.files);
    const changedSinceHandoff = review.handoff.changedFiles();
    const checks = await this.checks.view(review);
    return {
      reviewId: review.filePath,
      title: data.title || review.title,
      titleFromAgent: !!data.title,
      base: data.base,
      target: review.targetLabel,
      worktree: data.target && review.targetDir ? review.targetDir : undefined,
      files: review.ordered(review.files).map((f) => ({
        path: f.path,
        oldPath: f.oldPath,
        status: f.status,
        added: f.added,
        deleted: f.deleted,
        viewed: review.viewState(f),
        open: review.data.threads.filter((t) => t.file === f.path && !t.resolved).length,
        steps: inSteps.get(f.path)?.steps,
      })),
      added: review.files.reduce((n, f) => n + (f.added ?? 0), 0),
      deleted: review.files.reduce((n, f) => n + (f.deleted ?? 0), 0),
      counts,
      changesError: review.changesError,
      fileError: review.fileError && `${path.basename(review.filePath)} ${describeFileError(review.fileError)}.`,
      unreadable: data.unreadable,
      description: data.description ? await this.markdown(data.description) : undefined,
      plan: plan(review),
      walkthrough: await this.walkthrough(review, checks.rows),
      checks,
      handoff: {
        changed: changedSinceHandoff.length,
        steps: stepList.filter((s) => {
          const change = review.progress.stepChange(s);
          return change?.kind === 'stale' && change.files.some((file) => changedSinceHandoff.some((f) => f.path === file));
        }).length,
      },
      threads,
      clicked: this.clicked,
    };
  }

  // The lcov files of the checks that write one and that you or the agent ran, with the names of those checks and
  // whether any of them ran on older code
  private async testRuns(review: Review, rows: CheckRow[]) {
    const dir = review.targetDir;
    const found = (review.data.checks ?? []).flatMap((check) => {
      const row = rows.find((r) => r.key === checkKey(check))!;
      // A command for a subfolder starts with cd <folder> &&, as the instructions ask, and its tools write source paths
      // from there
      const folder = /^cd\s+(\S+)\s*&&/.exec(check.command ?? '')?.[1] ?? '';
      return dir && check.coverage && row.tone !== 'notRun' ? [{ file: path.join(dir, check.coverage), folder, row }] : [];
    });
    if (!dir || !found.length) return undefined;
    const roots = [dir, await fs.realpath(dir).catch(() => dir)];
    const read = await Promise.all(found.map(async (f) => ({ row: f.row, hits: await readLcov(f.file, roots, f.folder) })));
    const runs = read.filter((r): r is { row: CheckRow; hits: Hits } => r.hits !== undefined);
    return runs.length ? { reports: runs.map((r) => r.hits), names: runs.map((r) => r.row.name), older: runs.some((r) => r.row.tone === 'outdated') } : undefined;
  }

  // The callers last found for the review, looked up again once its code changed and shown as they are found. The
  // lookup stops once another review is shown or the code changed again, and starts over when the review shows next.
  private callersOf(review: Review) {
    const { targetDir: dir, hunks, hunksKey: key, files } = review;
    const known = this.callers.get(review.filePath);
    if (dir && hunks && key && known?.key !== key && !this.findingCallers) {
      this.findingCallers = true;
      void (async () => {
        for await (const found of unchangedCallers(dir, review.ordered(files), hunks)) {
          const shown = this.callers.get(review.filePath);
          if (shown?.key !== key || JSON.stringify(shown.found) !== JSON.stringify(found)) {
            this.callers.set(review.filePath, { key, found });
            void this.update();
          }
          if (this.review !== review || review.hunksKey !== key) {
            this.callers.delete(review.filePath);
            break;
          }
        }
      })()
        .catch(() => {
          if (this.callers.get(review.filePath)?.key !== key) this.callers.set(review.filePath, { key, found: { callers: [], more: 0 } });
        })
        .finally(() => {
          this.findingCallers = false;
          void this.update();
        });
    }
    return known?.found;
  }

  private async walkthrough(review: Review, rows: CheckRow[]): Promise<State['walkthrough']> {
    const state = walkthroughState(review.data);
    const list = review.progress.placedSteps();
    if (state !== 'steps') return { state, asked: !!review.data.walkthrough };
    const { files } = review;
    const w = review.data.walkthrough as Walkthrough;
    // The code the walkthrough points at, of which the files the change leaves alone are looked up
    const named = [...list.flatMap((s) => [...s.code, ...pictureCode(s), ...(s.recorded ? [s.recorded] : [])]), ...(w.decisions ?? []).flatMap((d) => d.code ?? [])];
    const present = await review.filesAt(named.map((c) => c.file).filter((file) => !files.some((f) => f.path === file)));
    const covered = review.progress.coverage();
    const unnamed = new Set(notInWalkthrough(list, files).map((f) => f.path));
    const span = (s: { start: number; end: number }, dash: string) => (s.start === s.end ? `${s.start}` : `${s.start}${dash}${s.end}`);
    // A renamed file named by its old path shows and opens at its new one
    const shownFile = (file: string) => files.find((f) => f.oldPath === file && f.path !== file && !files.some((g) => g.path === file))?.path ?? file;
    const fileOf = (file: string) => changedFileOf(file, files)?.path ?? file;
    // Without hunks, the changed files no step names
    const uncovered = (covered?.uncovered ?? review.ordered([...files].filter((f) => unnamed.has(f.path))).map((file) => ({ file, hunks: [] }))).map(({ file, hunks }) => {
      const spans = hunks.flatMap((h) => hunkSpan(h) ?? []);
      const shown = unnamed.has(file.path) ? [] : spans;
      return {
        path: file.path,
        line: shown[0]?.start,
        lines: shown.map((s) => span(s, '–')).join(', ') || undefined,
        added: covered ? hunks.reduce((n, h) => n + h.added, 0) : file.added,
        deleted: covered ? hunks.reduce((n, h) => n + h.deleted, 0) : file.deleted,
        mentions: spans.length ? spans.map((s) => `${file.path}:${span(s, '-')}`) : [file.path],
      };
    });
    const changes = list.map((s) => review.progress.stepChange(s));
    // How the steps hold to the plan approved in this window
    const facts = await review.plan.facts();
    const against = facts?.changes;
    const notBuilt = facts?.notBuilt ?? [];
    const approvedFiles = review.plan.changedFiles();
    const states = list.map((s) => review.progress.stepState(s));
    // A step without changed files doesn't count toward progress
    const counted = list.map((s) => stepFiles(s, files).length > 0);
    const stale = list.filter((_, i) => changes[i]?.kind === 'stale').map((s) => s.id);
    const tour = await review.progress.tourSteps(present);
    const found = currentStop(tour, review.progress.tour);
    const current = found?.step.stops[found.index];
    const at = found?.step;
    const next = at && !at.reviewed ? at : tour.find((t) => !t.reviewed && t.stops.length);
    const rest = tour.find((t) => !t.step);
    // In a draft plan, entries point at code as it is before the change, and at files it will add
    const draft = review.plan.phase === 'draft';
    const map = review.hunks && !draft ? changeMap(list, files, review.hunks) : undefined;
    // What the tests ran of each change on the map
    const tests = map && (await this.testRuns(review, rows));
    const tested =
      map &&
      tests &&
      map.map((f) => {
        const counts = countsIn(tests.reports, f.path);
        return f.changes.map((c) => changeTests(c.added ? c.lines : undefined, counts));
      });
    const all = tested?.flat();
    const callers = map && this.callersOf(review);
    // The steps of the change at a line
    const stepsAt = (file: string, line: number) => map?.find((f) => f.path === file)?.changes.find((c) => c.lines && line >= c.lines.start && line <= c.lines.end)?.steps ?? [];
    // Code a picture or a decision points at, with what the change does to it, opening as the step's entry on it if it
    // has one
    const codeAt = (ref: CodeRef, step?: Step, keys: string[] = []): CodeView => {
      const state = codeState(ref, files, review.hunks, present);
      const entry = step ? step.code.findIndex((c) => fileOf(c.file) === fileOf(ref.file) && overlaps(c, ref)) : -1;
      return {
        key: keys[entry] ?? '',
        file: shownFile(ref.file),
        line: ref.startLine,
        lines: ref.startLine === undefined ? undefined : span({ start: ref.startLine, end: ref.endLine ?? ref.startLine }, '–'),
        state: draft ? (state === 'not found' ? 'new file' : undefined) : state,
        current: !!current && fileOf(current.file) === fileOf(ref.file) && overlaps(current.lines ? { startLine: current.lines.start, endLine: current.lines.end } : {}, ref),
      };
    };
    // Code before the change that a box the change removes points at, opening the diff where it was
    const removedAt = (ref: CodeRef): CodeView => {
      const hunks = review.hunks?.get(fileOf(ref.file));
      return {
        key: '',
        file: shownFile(ref.file),
        line: ref.startLine !== undefined && hunks ? lineAfter(ref.startLine, hunks).line : ref.startLine,
        lines: ref.startLine === undefined ? undefined : span({ start: ref.startLine, end: ref.endLine ?? ref.startLine }, '–'),
        state: removedState(ref, files, review.hunks, present),
        current: false,
      };
    };
    return {
      state,
      unreadable: w.unreadable,
      // The choices the agent leaves to you, with the option last chosen in a thread about each
      decisions: w.decisions
        ? await Promise.all(
            w.decisions.map(async (d) => {
              const thread = review.data.threads.find((t) => t.decision === d.id);
              const chosen = [...(thread?.comments ?? [])].reverse().map((c) => d.options.indexOf(c.body.trim())).find((k) => k >= 0);
              return {
                id: d.id,
                title: d.title,
                body: d.body ? await this.markdown(d.body) : undefined,
                code: d.code && codeAt(d.code),
                options: d.options,
                chosen,
                thread: thread?.id,
              };
            }),
          )
        : undefined,
      unreadableDecisions: w.unreadableDecisions,
      budget: !files.length
        ? undefined
        : covered
          ? `Read ${covered.read} line${covered.read === 1 ? '' : 's'}${covered.generated ? ` · ${covered.generated} generated` : ''}`
          : review.coverageError && `Prereview can't work out which changes the steps cover: ${review.coverageError}`,
      progress: review.progress.counts(),
      // Every change, with the steps that claim it and the stop it opens at
      map: map?.map((f, i) => ({
        path: f.path,
        changes: f.changes.map((c, k) => {
          const t = tested?.[i][k];
          return {
            steps: c.steps,
            key: c.keys[0],
            line: c.lines?.start,
            lines: c.lines && span(c.lines, '–'),
            current: !!current && c.keys.includes(current.key),
            tests: t && { tested: t.tested, ran: t.ran, measured: t.measured, untested: t.untested.map((s) => span(s, '–')).join(', ') },
          };
        }),
      })),
      tests: tests && all && { names: tests.names, older: tests.older, ran: all.reduce((n, t) => n + t.ran, 0), measured: all.reduce((n, t) => n + t.measured, 0) },
      // Code outside the change that calls a function it changed, with the steps of the change
      callers: callers && {
        list: callers.callers.map((c) => ({ from: c.from, to: c.to, file: c.file, line: c.line, steps: stepsAt(c.changed.file, c.changed.line) })),
        more: callers.more,
      },
      // The changed lines no test ran, with the change they are in
      untested:
        map &&
        tested &&
        map.flatMap((f, i) =>
          f.changes.flatMap((c, k) => tested[i][k].untested.map((s) => ({ path: f.path, key: c.keys[0], line: s.start, lines: span(s, '–'), steps: c.steps }))),
        ),
      tour: {
        // The step the tour is on, null for the changes no step claims
        step: at ? (at.step?.id ?? null) : undefined,
        next: next && (next.step ? `${next.number} ${next.step.title}` : 'Not in the walkthrough'),
        started: !!review.progress.tour.stop || review.progress.tour.visited.length > 0,
        // Notes don't show while comments are turned off; the card then follows the tour
        notesOff: vscode.workspace.getConfiguration('comments').get<boolean>('visible') === false,
      },
      // Steps the agent changed since the approval say themselves why they aren't built
      fix: [fixRequest(stale, uncovered.flatMap((u) => u.mentions)), notBuiltRequest(notBuilt.filter((id) => !against?.changed.has(id)))].filter(Boolean).join(' ') || undefined,
      plan: against && {
        // Of the approved steps still in the plan, how many have code since the approval, once that is known
        summary: [
          facts.notBuilt ? `${list.length - against.added.size - notBuilt.length} of ${list.length - against.added.size} approved steps built` : '',
          against.changed.size ? `${against.changed.size} changed since approved` : '',
          against.added.size ? `${against.added.size} added` : '',
          against.dropped.length ? `${against.dropped.length} dropped` : '',
        ]
          .filter(Boolean)
          .join(' · '),
        dropped: against.dropped.map((d) => ({ number: d.number, title: d.step.title || `Step ${d.number}` })),
        files: approvedFiles.map((f) => f.path),
      },
      steps: await Promise.all(
        list.map(async (s, i) => {
          const asked = review.data.threads.find((t) => t.id === s.answers);
          const sizes = covered?.steps[i];
          const change = changes[i];
          const threads = review.data.threads.filter((t) => threadInStep(s, t, review.position(t), files));
          const flags = s.code.map((c) => entryFlag(c, files, present));
          const keys = stopKeys(s);
          const codeView = (ref: CodeRef) => codeAt(ref, s, keys);
          const flowView = (flow: Flow) => {
            const nodes = new Map(flow.nodes.map((n) => [n.id, n]));
            return {
              layers: flowLayers(flow).map((layer) =>
                layer.map((id) => {
                  const n = nodes.get(id)!;
                  // In a draft plan, a box the change will remove points at the code as it is
                  return { id, label: n.label, code: n.code && (n.change === 'removed' && !draft ? removedAt(n.code) : codeView(n.code)), change: n.change };
                }),
              ),
              edges: flow.edges,
              cases: flow.cases,
              unreadable: flow.unreadable,
            };
          };
          const sequenceView = (sequence: Sequence) => ({
            participants: sequence.participants.map((p) => ({ id: p.id, label: p.label, code: p.code && codeView(p.code) })),
            messages: sequence.messages.map((m) => ({ from: m.from, to: m.to, label: m.label, event: m.event, code: m.code && codeView(m.code) })),
            cases: sequence.cases,
            unreadable: sequence.unreadable,
          });
          const tableView = async (table: Table) => ({
            columns: table.columns,
            rows: await Promise.all(
              table.rows.map(async (row) => ({
                cells: await Promise.all(
                  row.cells.map(async (c) => {
                    // Text such as 10:30 reads as a file and line, so only a file that is there links
                    const code = c.code && codeView(c.code);
                    return code && code.state !== 'not found' ? { code } : { html: c.text.trim() ? await this.markdown(c.text) : '' };
                  }),
                ),
                verdict: row.verdict,
                test: row.test && codeView(row.test),
                note: row.note ? await this.markdown(row.note) : undefined,
              })),
            ),
            unreadable: table.unreadable,
          });
          const checked = sizes?.checks ?? [];
          const shown = checked.filter((c) => c.check.diff);
          // A change as a link to its stop, the first of an entry claiming it, with its label, and also as a mini-diff
          const hunkLink = ({ file, entry, hunk }: Claim, text: string) => {
            const at = hunkSpan(hunk);
            return { key: keys[entry], path: file, line: at?.start, lines: at && span(at, '–'), text };
          };
          const hunkView = (c: Claim, text: string) => {
            const lines = c.hunk.lines ?? { removed: [], added: [] };
            return {
              ...hunkLink(c, text),
              removed: lines.removed.slice(0, MINI_DIFF),
              added: lines.added.slice(0, MINI_DIFF),
              more: Math.max(lines.removed.length - MINI_DIFF, 0) + Math.max(lines.added.length - MINI_DIFF, 0),
            };
          };
          return {
            id: s.id,
            number: i + 1,
            title: s.title,
            body: s.body ? await this.markdown(s.body) : undefined,
            attention: s.attention ? await this.markdown(s.attention) : undefined,
            flow: s.flow === 'unreadable' ? s.flow : s.flow?.nodes.length || s.flow?.unreadable ? flowView(s.flow) : undefined,
            table: s.table === 'unreadable' ? s.table : s.table?.rows.length || s.table?.unreadable ? await tableView(s.table) : undefined,
            sequence: s.sequence === 'unreadable' ? s.sequence : s.sequence?.participants.length || s.sequence?.unreadable ? sequenceView(s.sequence) : undefined,
            mechanical: !!s.mechanical,
            // What Prereview made of the changes only mechanical steps claim, as hints: how many look mechanical, the ones it
            // lists as diffs, and how many others it can't tell about
            checked: checked.length
              ? {
                  looks: checked.filter((c) => c.check.result === 'looks mechanical').length,
                  total: checked.length,
                  others: checked.filter((c) => c.check.result !== 'looks mechanical' && !shown.includes(c)).length,
                  shown: shown.map((c) => hunkView(c, checkLabel(c.check))),
                }
              : undefined,
            // Its changes that make the same edit, shown once, and those that differ, as hints
            same: sizes?.same && {
              count: sizes.same.edit.length,
              edit: hunkView(sizes.same.edit[0], `The same edit, also at ${sizes.same.edit.length - 1} other places`),
              // The first ones that differ, as a step can have thousands; the tour stops at all of them
              differ: sizes.same.differ.slice(0, SHOWN_DIFFERENT).map((c) => hunkView(c, 'Not the same edit')),
              differing: sizes.same.differ.length,
            },
            // Its changes that look moved, as hints
            moved: sizes?.moved.length ? sizes.moved.map((c) => hunkLink(c, moveLabel(c.move).replace(/`/g, ''))) : undefined,
            files: new Set(s.code.map((c) => c.file)).size,
            unreadable: s.unreadable,
            recorded: s.recorded && codeView(s.recorded),
            state: states[i],
            // Whether files changed since the step was reviewed, not only its text
            since: review.progress.sinceReviewed(s).length > 0,
            counted: counted[i],
            added: sizes?.added,
            deleted: sizes?.deleted,
            large: !!sizes?.large,
            nothing: !draft && !!sizes && flags.some((f) => f === undefined) && sizes.claims.every((n, k) => flags[k] !== undefined || !n),
            change: change?.kind,
            changedFiles: change?.kind === 'stale' ? change.files : undefined,
            plan: against && {
              added: against.added.has(s.id),
              notBuilt: notBuilt.includes(s.id),
              // What the step said when the plan was approved, as a diff with what it says now
              changed: against.changed.has(s.id)
                ? (() => {
                    const { removed, added } = textDiff(stepText(against.changed.get(s.id)!), stepText(approvedStep(s)));
                    return { removed: removed.slice(0, MINI_DIFF), added: added.slice(0, MINI_DIFF), more: Math.max(removed.length - MINI_DIFF, 0) + Math.max(added.length - MINI_DIFF, 0) };
                  })()
                : undefined,
            },
            canOpen: stepFiles(s, files).length > 0,
            open: threads.filter((t) => !t.resolved).length,
            threads: threads.map((t) => {
              const k = list.findIndex((other) => other.answers === t.id);
              return {
                id: t.id,
                status: threadStatus(t),
                author: authorName(t.comments[0]?.author ?? ''),
                text: excerpt(t.comments[0]?.body ?? ''),
                answeredIn: k < 0 ? undefined : { id: list[k].id, number: k + 1 },
              };
            }),
            // The question the agent added or extended the step to answer
            answers: asked && { id: asked.id, text: excerpt(asked.comments[0]?.body ?? '') },
            code: s.code.map((c, k) => {
              const claims = sizes?.claims[k] ?? 0;
              return {
                key: keys[k],
                current: current?.key === keys[k],
                file: shownFile(c.file),
                line: c.startLine,
                lines: c.startLine === undefined ? undefined : c.startLine === c.endLine ? `${c.startLine}` : `${c.startLine}–${c.endLine}`,
                note: c.note,
                values: c.values,
                flag: draft
                  ? flags[k] === 'not found'
                    ? 'new file'
                    : flags[k] === 'generated'
                      ? 'generated'
                      : undefined
                  : (flags[k] ?? (c.lost ? 'all its lines changed' : sizes && !claims ? 'points at unchanged lines' : undefined)),
                claims: claims > 1 ? `${c.startLine === undefined ? 'all ' : ''}${claims} changes` : undefined,
              };
            }),
          };
        }),
      ),
      uncovered: uncovered.map(({ mentions, ...u }) => {
        const stops = rest?.stops.filter((s) => s.file === u.path) ?? [];
        return { ...u, key: stops[0]?.key, current: !!current && stops.includes(current) };
      }),
    };
  }

  private icon(attention: boolean): { light: vscode.Uri; dark: vscode.Uri } {
    const uri = (theme: string) => vscode.Uri.joinPath(this.extensionUri, 'media', `icon${attention ? '-attention' : ''}-${theme}.svg`);
    return { light: uri('light'), dark: uri('dark') };
  }

  private async highlight(file: string, snippet: string): Promise<string[]> {
    const ext = path.posix.extname(file).slice(1) || path.posix.basename(file);
    const ticks = fence(snippet);
    const html = await this.markdown(`${ticks}${ext.toLowerCase()}\n${snippet}\n${ticks}`);
    const code = /<code[^>]*>([\s\S]*?)<\/code>/.exec(html)?.[1];
    return code === undefined ? snippet.split('\n').map(escapeHtml) : splitLines(code.replace(/\n$/, ''));
  }

  private async markdown(text: string): Promise<string> {
    let html = this.rendered.get(text) ?? this.stale.get(text);
    if (html === undefined) {
      const rendered = await Promise.resolve(vscode.commands.executeCommand<string | undefined>('markdown.api.render', text)).catch(
        () => undefined,
      );
      html = rendered ?? `<p>${escapeHtml(text).replace(/\n/g, '<br>')}</p>`;
    }
    this.rendered.set(text, html);
    return html;
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);
}

function splitLines(html: string): string[] {
  const open: string[] = [];
  return html.split('\n').map((line) => {
    const prefix = open.join('');
    for (const [tag] of line.matchAll(/<\/?span[^>]*>/g)) {
      if (tag.startsWith('</')) open.pop();
      else open.push(tag);
    }
    return prefix + line + '</span>'.repeat(open.length);
  });
}

// The lines a suggestion in the thread would replace: where the thread is now, or the code it was left on
function replaced(review: Review, thread: Thread, pos: Position | undefined): string[] {
  const lines = pos && !pos.outdated ? review.source(thread)?.slice(pos.start - 1, pos.end) : undefined;
  return lines ?? thread.snippet?.split('\n') ?? [];
}

function stepLabel(review: Review, list: Step[], thread: Thread): ThreadView['step'] {
  // While the walkthrough can't be read, its steps aren't known to be gone
  if (thread.file || thread.step === undefined || review.data.walkthrough === 'unreadable') return undefined;
  const i = list.findIndex((s) => s.id === thread.step);
  if (i < 0) return { label: `About a removed step: ${review.handoff.stepTitle(thread.step) ?? thread.step}` };
  return { id: list[i].id, label: `Step ${i + 1} · ${list[i].title}` };
}

// Whether the review starts from the agent's plan, and where the plan stands: when the reviewer approved it in this
// window, if so, and what its steps say, for an approval to be of the plan on screen
function plan(review: Review): State['plan'] {
  const phase = review.plan.phase;
  if (!phase) return undefined;
  return { phase, approvedAt: review.plan.approval?.at, hash: planHash(steps(review.data)) };
}

// The code a step's pictures point at
function pictureCode(step: Step): CodeRef[] {
  const { flow, table, sequence } = step;
  return [
    ...(typeof flow === 'object' ? flow.nodes.flatMap((n) => n.code ?? []) : []),
    ...(typeof table === 'object' ? table.rows.flatMap((r) => [...r.cells.flatMap((c) => c.code ?? []), ...(r.test ? [r.test] : [])]) : []),
    ...(typeof sequence === 'object' ? [...sequence.participants, ...sequence.messages].flatMap((p) => p.code ?? []) : []),
  ];
}

// Whether two pieces of code in one file share a line, a whole file sharing all of them
function overlaps(a: Pick<CodeRef, 'startLine' | 'endLine'>, b: Pick<CodeRef, 'startLine' | 'endLine'>): boolean {
  if (a.startLine === undefined || b.startLine === undefined) return true;
  return a.startLine <= (b.endLine ?? b.startLine) && b.startLine <= (a.endLine ?? a.startLine);
}

// The start of a comment, on one line
function excerpt(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

function where(thread: Thread, pos: Position | undefined): string {
  if (!thread.file) return '';
  const side = thread.side === 'base' ? 'old version, ' : '';
  if (!pos) return `${side}whole file`;
  return pos.start === pos.end ? `${side}line ${pos.start}` : `${side}lines ${pos.start}–${pos.end}`;
}
