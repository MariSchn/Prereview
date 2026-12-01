import { randomBytes } from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { Checks } from './checks';
import {
  CommentKind,
  REVIEWER,
  Step,
  Thread,
  ThreadStatus,
  Walkthrough,
  authorName,
  commentKind,
  checkPastable,
  countStatuses,
  describeFileError,
  suggestions,
  threadStatus,
  unlinked,
  withoutSuggestion,
} from './model';
import { Position, Review } from './review';
import { entryFlag, notInWalkthrough, steps, walkthroughState } from './walkthrough';

interface CommentView {
  id: string;
  author: string;
  mine: boolean;
  time?: string;
  isNew: boolean;
  kind?: CommentKind;
  html: string;
  body?: string;
  // A suggested change: the lines it replaces and the lines it puts there
  suggestion?: { removed: string[]; added: string[] };
}

interface ThreadView {
  id: string;
  status: ThreadStatus;
  file?: string;
  where: string;
  outdated: boolean;
  base: boolean;
  snippet?: { start: number; focus: [number, number]; lines: string[] };
  comments: CommentView[];
  unreadable?: number;
  kind?: CommentKind;
  unread: number;
  canApply: boolean;
  sinceComment: boolean;
  // The step a thread without a file is about
  step?: { id: string; label: string };
}

export const VIEW_TYPE = 'prereview.overview';
const COMMANDS = ['openAllChanges', 'openAllSinceViewed', 'openSinceHandoff', 'openUnviewedChanges', 'finishReview', 'refresh', 'sendWalkthroughPromptToTerminal'];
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

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly openThread: (thread: Thread) => Thenable<unknown>,
    private readonly checks: Checks,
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
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    this.adopt(
      vscode.window.createWebviewPanel(VIEW_TYPE, 'Review', vscode.ViewColumn.Active, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [media],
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
    this.panel = panel;
    panel.iconPath = this.icon(false);
    const webview = panel.webview;
    webview.options = { enableScripts: true, localResourceRoots: [media] };
    const nonce = randomBytes(16).toString('hex');
    const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, name));
    webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${asset('overview.css')}">
<title>Review</title>
</head>
<body>
<main id="app"></main>
<script nonce="${nonce}" src="${asset('overview.js')}"></script>
</body>
</html>`;
    webview.onDidReceiveMessage((message) =>
      this.handle(message).catch((e) => vscode.window.showErrorMessage(`Prereview: ${unlinked((e as Error).message)}`)),
    );
    panel.onDidChangeViewState(() => {
      if (panel.visible) void webview.postMessage({ type: 'shown' });
    });
    this.panel.onDidDispose(() => {
      this.panel = undefined;
      this.posted = undefined;
    });
  }

  async update(): Promise<void> {
    const version = ++this.version;
    if (!this.panel || !this.review) return;
    const state = await this.state(this.review);
    if (version !== this.version || !this.panel) return;
    this.panel.title = `Review: ${state.title}`;
    this.panel.iconPath = this.icon(state.counts.awaitingYou > 0);
    const posted = JSON.stringify(state);
    if (posted === this.posted) return;
    this.posted = posted;
    await this.panel.webview.postMessage({ type: 'state', state });
  }

  dispose(): void {
    this.panel?.dispose();
  }

  private async handle(message: any): Promise<void> {
    const review = this.review;
    if (!review || typeof message?.type !== 'string') return;
    // Sent from the page while it still showed another review
    if (message.type !== 'ready' && message.reviewId !== review.filePath) return;
    const body = typeof message.body === 'string' ? message.body.trim() : '';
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
      case 'copyPrompt': {
        const text = review.prompt();
        await review.handOff();
        return vscode.env.clipboard.writeText(text);
      }
      case 'sendToTerminal':
        return vscode.commands.executeCommand('prereview.sendToTerminal');
      case 'copyReviewAgentPrompt': {
        const text = review.reviewAgentPrompt();
        await review.handOffToReviewAgent();
        return vscode.env.clipboard.writeText(text);
      }
      case 'sendToReviewAgentTerminal':
        return vscode.commands.executeCommand('prereview.sendToReviewAgentTerminal');
      case 'copyWalkthroughPrompt': {
        const text = review.walkthroughPrompt();
        await review.handOffForWalkthrough();
        return vscode.env.clipboard.writeText(text);
      }
      case 'applySuggestion':
        return review.applySuggestion(message.id, message.commentId);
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
        if (body) await review.reply(message.id, body, message.resolve === true);
        return;
      case 'resolve':
        return review.setResolved(message.id, message.resolved === true);
      case 'undo':
        return review.undo();
      case 'comment':
        if (body) await review.addThread({}, body);
        return;
      case 'edit':
        if (body) await review.editComment(message.id, message.commentId, body);
        return;
      case 'delete':
        if (await confirmDelete()) await review.deleteComment(message.id, message.commentId);
        return;
      case 'command':
        if (COMMANDS.includes(message.name)) await vscode.commands.executeCommand(`prereview.${message.name}`);
        return;
      case 'copyPath':
        checkPastable(review.filePath);
        await review.handOff();
        return vscode.env.clipboard.writeText(review.filePath);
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
      case 'viewed': {
        const file = review.files.find((f) => f.path === message.path);
        if (file) await review.setViewed([file], message.viewed === true);
        return;
      }
    }
  }

  private async state(review: Review) {
    const counts = countStatuses(review.data.threads);
    const threads: ThreadView[] = [];
    this.stale = this.rendered;
    this.rendered = new Map();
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
              kind: commentKind(c.body),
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
        step: stepLabel(stepList, t),
      });
    }
    const { data } = review;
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
      })),
      added: review.files.reduce((n, f) => n + (f.added ?? 0), 0),
      deleted: review.files.reduce((n, f) => n + (f.deleted ?? 0), 0),
      counts,
      changesError: review.changesError,
      fileError: review.fileError && `${path.basename(review.filePath)} ${describeFileError(review.fileError)}.`,
      unreadable: data.unreadable,
      description: data.description ? await this.markdown(data.description) : undefined,
      walkthrough: await this.walkthrough(review),
      checks: await this.checks.view(review),
      handoff: review.handedOff && { at: review.handedOff, changed: review.changedSinceHandoff().length },
      threads,
    };
  }

  private async walkthrough(review: Review) {
    const state = walkthroughState(review.data);
    const list = steps(review.data);
    if (state !== 'steps') return { state, asked: !!review.data.walkthrough };
    const { files } = review;
    const present = await review.filesAt(list.flatMap((s) => s.code.map((c) => c.file)).filter((file) => !files.some((f) => f.path === file)));
    return {
      state,
      unreadable: (review.data.walkthrough as Walkthrough).unreadable,
      steps: await Promise.all(
        list.map(async (s, i) => ({
          id: s.id,
          number: i + 1,
          title: s.title,
          body: s.body ? await this.markdown(s.body) : undefined,
          attention: s.attention ? await this.markdown(s.attention) : undefined,
          mechanical: !!s.mechanical,
          files: new Set(s.code.map((c) => c.file)).size,
          unreadable: s.unreadable,
          code: s.code.map((c) => ({
            // A renamed file named by its old path shows and opens at its new one
            file: files.find((f) => f.oldPath === c.file && f.path !== c.file && !files.some((g) => g.path === c.file))?.path ?? c.file,
            line: c.startLine,
            lines: c.startLine === undefined ? undefined : c.startLine === c.endLine ? `${c.startLine}` : `${c.startLine}–${c.endLine}`,
            note: c.note,
            flag: entryFlag(c, files, present),
          })),
        })),
      ),
      uncovered: review.ordered(notInWalkthrough(list, files)).map((f) => ({ path: f.path, added: f.added, deleted: f.deleted })),
    };
  }

  private icon(attention: boolean): { light: vscode.Uri; dark: vscode.Uri } {
    const uri = (theme: string) => vscode.Uri.joinPath(this.extensionUri, 'media', `icon${attention ? '-attention' : ''}-${theme}.svg`);
    return { light: uri('light'), dark: uri('dark') };
  }

  private async highlight(file: string, snippet: string): Promise<string[]> {
    const ext = path.posix.extname(file).slice(1) || path.posix.basename(file);
    const fence = '`'.repeat(Math.max(3, ...(snippet.match(/`+/g) ?? []).map((run) => run.length + 1)));
    const html = await this.markdown(`${fence}${ext.toLowerCase()}\n${snippet}\n${fence}`);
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

function stepLabel(list: Step[], thread: Thread): ThreadView['step'] {
  const i = thread.file ? -1 : list.findIndex((s) => s.id === thread.step);
  return i < 0 ? undefined : { id: list[i].id, label: `Step ${i + 1} · ${list[i].title}` };
}

function where(thread: Thread, pos: Position | undefined): string {
  if (!thread.file) return '';
  const side = thread.side === 'base' ? 'old version, ' : '';
  if (!pos) return `${side}whole file`;
  return pos.start === pos.end ? `${side}line ${pos.start}` : `${side}lines ${pos.start}–${pos.end}`;
}
