import * as vscode from 'vscode';
import { CodeRef, Comment, KIND_LABELS, REVIEWER, STATUS_LABELS, Thread, authorName, codeSpan, commentKey, commentKind, suggestions, threadStatus } from './model';

// A fenced code block, left alone, or a file mention in inline code such as `src/a.ts:12`
const MENTION = /(^(`{3,})[^\n]*\n[\s\S]*?^\2[^\S\n]*$)|`([^`\s:]+)(?::(\d+)(?:-\d+)?)?`/gm;
import { Review, SCHEME } from './review';
import { Hint, Stop, TourStep, walkthroughHints } from './walkthrough';

export interface AuthorIcons {
  reviewer: vscode.Uri;
  agent: vscode.Uri;
  prereview: vscode.Uri;
}

function authorIcons(media: vscode.Uri): AuthorIcons {
  const kind = vscode.window.activeColorTheme.kind;
  const variant = kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight ? 'light' : 'dark';
  return {
    reviewer: vscode.Uri.joinPath(media, `reviewer-${variant}.svg`),
    agent: vscode.Uri.joinPath(media, `agent-${variant}.svg`),
    prereview: vscode.Uri.joinPath(media, `icon-${variant}.svg`),
  };
}

// Links `path:line` mentions of changed files, outside code blocks, to a command that opens them
function linkMentions(text: string, files: Set<string>, command: string): string {
  return text.replace(MENTION, (match, block, _fence, file, line) => {
    if (block || !files.has(file)) return match;
    return `[${match}](command:${command}?${encodeURIComponent(JSON.stringify([file, line ? Number(line) : undefined]))})`;
  });
}

export class ReviewComment implements vscode.Comment {
  body: string | vscode.MarkdownString;
  mode = vscode.CommentMode.Preview;
  readonly author: vscode.CommentAuthorInformation;
  readonly contextValue: string;
  readonly commentId: string;
  readonly timestamp?: Date;

  constructor(
    readonly source: Comment,
    readonly threadId: string,
    icons: AuthorIcons,
    // The text shown, with links added to the comment's own
    readonly text = source.body,
  ) {
    const mine = source.author === REVIEWER;
    this.commentId = source.id;
    this.body = new vscode.MarkdownString(text);
    this.body.isTrusted = { enabledCommands: ['prereview.openPath', 'prereview.applySuggestion'] };
    this.author = { name: authorName(source.author), iconPath: mine ? icons.reviewer : icons.agent };
    this.contextValue = mine ? 'reviewer' : 'agent';
    const time = Date.parse(source.createdAt ?? '');
    if (!isNaN(time)) this.timestamp = new Date(time);
  }
}

export class CommentsController implements vscode.Disposable {
  private readonly controller = vscode.comments.createCommentController('prereview', 'Prereview');
  private readonly threads = new Map<string, vscode.CommentThread>();
  // What each thread was last given, so a change elsewhere in the review leaves it alone: VS Code redraws a
  // thread whenever it is assigned to, and keeps every comment object it was ever given.
  private readonly shown = new Map<string, string>();
  private readonly comments = new Map<string, Map<string, ReviewComment>>();
  // Comments being edited, by thread and comment id
  private readonly editing = new Set<string>();
  private readonly selectionDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('prereview.commentRangeBackground'),
  });
  private readonly hintDecoration = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor('prereview.collapsedThreadForeground'), margin: '0 0 0 2em' },
  });
  private readonly stepDecoration = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor('prereview.walkthroughHintForeground'), margin: '0 0 0 2em' },
  });
  // The step whose notes the tour shows, null for the changes no step claims, and the hints at the other steps' code
  // Where the tour shows notes, so the code there gets no hints
  private noted = new Set<string>();
  private stepHints: Hint[] = [];
  private readonly listeners: vscode.Disposable[];
  private review?: Review;
  private icons: AuthorIcons;
  // The files of the review diff tabs on show when the commenting ranges were last set
  private diffsShown?: string;

  constructor(media: vscode.Uri) {
    this.icons = authorIcons(media);
    this.listeners = [
      vscode.window.onDidChangeActiveColorTheme(() => {
        this.icons = authorIcons(media);
        this.forget();
        this.render();
      }),
      vscode.window.onDidChangeVisibleTextEditors(() => {
        this.decorateThreads();
        this.decorateSteps();
      }),
      vscode.window.tabGroups.onDidChangeTabs(() => this.updateCommentingRanges()),
      vscode.window.tabGroups.onDidChangeTabGroups(() => this.updateCommentingRanges()),
      vscode.window.onDidChangeTextEditorSelection((e) => this.decorateSelection(e.textEditor)),
    ];
    this.updateCommentingRanges();
  }

  // Setting the provider again makes VS Code ask for the ranges anew, and rebuild every comment widget. Each widget's
  // text box counts as a visible editor, so this follows the review diff tabs on show, which the widgets don't change.
  // An editor that opens later is asked once VS Code has reported it.
  private updateCommentingRanges(): void {
    const shown = this.diffTabs();
    if (shown === this.diffsShown) return;
    this.diffsShown = shown;
    this.controller.commentingRangeProvider = {
      provideCommentingRanges: (doc) =>
        this.inReviewDiff(doc.uri)
          ? { enableFileComments: true, ranges: [new vscode.Range(0, 0, Math.max(doc.lineCount - 1, 0), 0)] }
          : undefined,
    };
  }

  // Offer comments on a changed file only while its review diff is visible, not when it is opened on its own.
  private inReviewDiff(uri: vscode.Uri): boolean {
    const location = this.review?.commentLocation(uri);
    if (!location || uri.scheme === SCHEME) return !!location;
    return vscode.window.visibleTextEditors.some(
      (e) => e.document.uri.scheme === SCHEME && this.review!.fileOf(e.document.uri)?.path === location.file,
    );
  }

  // The files of the review diffs in the tabs on show
  private diffTabs(): string {
    const files = vscode.window.tabGroups.all.map((group) => {
      const input = group.activeTab?.input;
      return input instanceof vscode.TabInputTextDiff && input.original.scheme === SCHEME ? (this.review?.fileOf(input.original)?.path ?? '') : '';
    });
    return files.filter(Boolean).sort().join('\n');
  }

  setReview(review: Review | undefined): void {
    for (const thread of this.threads.values()) thread.dispose();
    this.threads.clear();
    this.forget();
    this.editing.clear();
    this.review = review;
    this.diffsShown = undefined;
    this.updateCommentingRanges();
    this.render();
    if (!review) {
      this.decorateThreads();
      this.decorateSteps();
    }
    for (const editor of vscode.window.visibleTextEditors) this.decorateSelection(editor);
  }

  render(): void {
    const review = this.review;
    if (!review) return;
    const seen = new Set<string>();
    for (const t of review.data.threads) {
      const uri = review.threadUri(t);
      if (!uri) continue;
      seen.add(t.id);
      const pos = review.position(t);
      // To the end of the last line: VS Code highlights a thread's range exactly as given
      const range = pos && new vscode.Range(Math.max(pos.start - 1, 0), 0, Math.max(pos.end - 1, 0), Number.MAX_SAFE_INTEGER);
      const status = threadStatus(t);
      let thread = this.threads.get(t.id);
      if (thread && thread.uri.toString() !== uri.toString()) {
        thread.dispose();
        thread = undefined;
        this.shown.delete(t.id);
      }
      if (!thread) {
        // An undefined range makes a whole-file thread; it can only be set when the thread is created.
        thread = this.controller.createCommentThread(uri, range as vscode.Range, []);
        this.threads.set(t.id, thread);
      }
      const editing = t.comments.filter((c) => this.editing.has(commentKey(t.id, c.id))).map((c) => c.id);
      const texts = t.comments.map((c) => this.text(t, c));
      const unread = review.unread(t);
      const shown = JSON.stringify([pos, t.resolved, status, t.comments, texts, unread, editing]);
      if (this.shown.get(t.id) === shown) continue;
      this.shown.set(t.id, shown);
      if (range) thread.range = range;
      thread.comments = t.comments.map((c, i) => this.comment(t.id, c, texts[i]));
      const state = t.resolved ? vscode.CommentThreadState.Resolved : vscode.CommentThreadState.Unresolved;
      if (thread.state !== state) {
        thread.collapsibleState = t.resolved ? vscode.CommentThreadCollapsibleState.Collapsed : vscode.CommentThreadCollapsibleState.Expanded;
      }
      thread.state = state;
      thread.contextValue = t.resolved ? 'resolved' : 'unresolved';
      const kind = commentKind(t.comments[0]?.body ?? '');
      thread.label = [STATUS_LABELS[status], kind && KIND_LABELS[kind], unread ? 'New reply' : '', pos?.outdated ? 'Outdated' : ''].filter(Boolean).join(' · ');
    }
    for (const [id, thread] of this.threads) {
      if (!seen.has(id)) {
        thread.dispose();
        this.threads.delete(id);
        this.shown.delete(id);
        this.comments.delete(id);
      }
    }
    this.decorateThreads();
    this.stepHints = walkthroughHints(review.progress.placedSteps(), review.files, review.hunks, this.noted, review.progress.coverage());
    this.decorateSteps();
  }

  // The tour shows notes at these places, as hintPlace gives them, so the code there gets no hints
  showTourStops(places: Set<string>): void {
    if ([...places].join('\n') === [...this.noted].join('\n')) return;
    this.noted = places;
    this.render();
  }

  // The comment object last given to VS Code, while it still shows the same comment or is being edited
  private comment(threadId: string, c: Comment, text: string): ReviewComment {
    const known = this.comments.get(threadId) ?? new Map<string, ReviewComment>();
    this.comments.set(threadId, known);
    const last = known.get(c.id);
    const same = last && last.text === text && last.source.author === c.author && last.source.createdAt === c.createdAt;
    if (last && (same || this.editing.has(commentKey(threadId, c.id)))) return last;
    const comment = new ReviewComment(c, threadId, this.icons, text);
    known.set(c.id, comment);
    return comment;
  }

  // A comment with `path:line` mentions of changed files linked to their diffs, and an Apply link under a
  // suggestion that can be applied
  private text(t: Thread, c: Comment): string {
    const review = this.review!;
    let text = linkMentions(c.body, new Set(review.files.map((f) => f.path)), 'prereview.openPath');
    if (c.author === REVIEWER && suggestions(c.body).length && review.canApply(t)) {
      text += `\n\n[Apply suggestion](command:prereview.applySuggestion?${encodeURIComponent(JSON.stringify([t.id, c.id]))})`;
    }
    return text;
  }

  threadIdOf(thread: vscode.CommentThread): string | undefined {
    return this.idOf(thread);
  }

  private forget(): void {
    this.shown.clear();
    this.comments.clear();
  }

  expandThread(id: string): void {
    // A thread's collapsed state is not reported back, so recreate it to be sure it opens.
    this.threads.get(id)?.dispose();
    this.threads.delete(id);
    this.shown.delete(id);
    this.render();
    const thread = this.threads.get(id);
    if (thread) thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
  }

  // Resolved threads start collapsed to a small gutter icon, so mark their line in the code too.
  private decorateThreads(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      const uri = editor.document.uri.toString();
      const hints: vscode.DecorationOptions[] = [];
      for (const t of this.review?.data.threads ?? []) {
        const pos = t.resolved && this.review!.threadUri(t)?.toString() === uri ? this.review!.position(t) : undefined;
        if (!pos) continue;
        const hover = new vscode.MarkdownString(`[Show thread](command:prereview.expandThread?${encodeURIComponent(JSON.stringify([t.id]))})`);
        hover.isTrusted = { enabledCommands: ['prereview.expandThread'] };
        const line = Math.max(pos.start - 1, 0);
        hints.push({
          range: new vscode.Range(line, Number.MAX_SAFE_INTEGER, line, Number.MAX_SAFE_INTEGER),
          hoverMessage: hover,
          renderOptions: { after: { contentText: `Resolved thread · ${t.comments.length} comment${t.comments.length === 1 ? '' : 's'}` } },
        });
      }
      editor.setDecorations(this.hintDecoration, hints);
    }
  }

  // A hint after the first changed line of each walkthrough entry and each change no step claims, in review diffs
  private decorateSteps(): void {
    const review = this.review;
    for (const editor of vscode.window.visibleTextEditors) {
      const { uri } = editor.document;
      const file = review && this.inReviewDiff(uri) ? review.fileOf(uri) : undefined;
      // The new version of the file, or the old one of a deleted file, as the notes are
      const side = file && (file.status === 'D' ? review!.baseUri(file.path) : review!.diffUris(file)[1]);
      const hints = side?.toString() === uri.toString() ? this.stepHints.filter((h) => h.file === file!.path) : [];
      editor.setDecorations(
        this.stepDecoration,
        hints.map((h) => ({
          range: new vscode.Range(h.line - 1, Number.MAX_SAFE_INTEGER, h.line - 1, Number.MAX_SAFE_INTEGER),
          renderOptions: { after: { contentText: h.text } },
        })),
      );
    }
  }

  // Comments cover whole lines, and the selection fades once the comment box takes focus.
  private decorateSelection(editor: vscode.TextEditor): void {
    const { selection } = editor;
    const show = selection.start.line !== selection.end.line && this.inReviewDiff(editor.document.uri);
    editor.setDecorations(this.selectionDecoration, show ? [selection] : []);
  }

  async createThread(reply: vscode.CommentReply): Promise<void> {
    const draft = reply.thread;
    const location = this.review?.commentLocation(draft.uri);
    if (!this.review || !location) throw new Error("This file isn't in the review any more, so the comment can't be saved here.");
    if (!reply.text.trim()) {
      draft.dispose();
      return;
    }
    const range = draft.range;
    await this.review.addThread(
      {
        file: location.file,
        side: location.side === 'base' ? 'base' : undefined,
        startLine: range && range.start.line + 1,
        endLine: range && range.end.line + 1,
      },
      reply.text,
    );
    draft.dispose();
  }

  async reply(reply: vscode.CommentReply, resolve = false): Promise<void> {
    const id = this.idOf(reply.thread);
    if (!this.review || !id) throw new Error("This thread isn't in the review any more.");
    if (reply.text.trim()) await this.review.reply(id, reply.text, resolve);
  }

  async setResolved(thread: vscode.CommentThread, resolved: boolean): Promise<void> {
    const id = this.idOf(thread);
    if (id) await this.review?.setResolved(id, resolved);
  }

  editComment(comment: ReviewComment): void {
    const thread = this.threads.get(comment.threadId);
    if (!thread) return;
    this.editing.add(commentKey(comment.threadId, comment.commentId));
    this.shown.delete(comment.threadId);
    // VS Code fills the edit box from the body shown, which has links added to it
    comment.body = new vscode.MarkdownString(comment.source.body);
    comment.mode = vscode.CommentMode.Editing;
    thread.comments = [...thread.comments];
  }

  // A comment stays in edit mode, with what was typed, until it is saved
  async saveComment(comment: ReviewComment): Promise<void> {
    const body = typeof comment.body === 'string' ? comment.body : comment.body.value;
    try {
      await this.review?.editComment(comment.threadId, comment.commentId, body);
    } catch (e) {
      // VS Code closed the edit box as it was sent, and only opens another for a comment object it hasn't seen
      const again = new ReviewComment(comment.source, comment.threadId, this.icons, comment.text);
      again.body = new vscode.MarkdownString(body);
      again.mode = vscode.CommentMode.Editing;
      this.comments.get(comment.threadId)?.set(comment.commentId, again);
      this.shown.delete(comment.threadId);
      this.render();
      throw e;
    }
    // Saved unchanged, nothing new is rendered, so the edited comment is dropped to leave edit mode
    this.editing.delete(commentKey(comment.threadId, comment.commentId));
    this.comments.get(comment.threadId)?.delete(comment.commentId);
    this.shown.delete(comment.threadId);
    this.render();
  }

  cancelEdit(comment: ReviewComment): void {
    this.editing.delete(commentKey(comment.threadId, comment.commentId));
    this.comments.get(comment.threadId)?.delete(comment.commentId);
    this.render();
  }

  async deleteComment(comment: ReviewComment): Promise<void> {
    await this.review?.deleteComment(comment.threadId, comment.commentId);
  }

  dispose(): void {
    for (const listener of this.listeners) listener.dispose();
    this.selectionDecoration.dispose();
    this.hintDecoration.dispose();
    this.stepDecoration.dispose();
    this.controller.dispose();
  }

  private idOf(thread: vscode.CommentThread): string | undefined {
    return [...this.threads].find(([, t]) => t === thread)?.[0];
  }
}

// The walkthrough's notes at the code of the tour's current step, one per stop, with the current stop's open. They
// have no reply box: the reviewer comments in review threads.
export class WalkthroughNotes implements vscode.Disposable {
  private readonly controller = vscode.comments.createCommentController('prereview-walkthrough', 'Walkthrough');
  private threads: vscode.CommentThread[] = [];
  // What the notes on show were made from
  private shown?: string;

  constructor(private readonly media: vscode.Uri) {}

  // VS Code doesn't report a note opened or closed by hand, so the notes are made anew whenever the stop changes
  show(review: Review, step: TourStep, steps: number, current: string): void {
    const icons = authorIcons(this.media);
    const files = new Set(review.files.map((f) => f.path));
    const change = step.step && review.progress.stepChange(step.step);
    const notes = step.stops.map((stop, i) => {
      const file = review.files.find((f) => f.path === stop.file);
      const uri = !file ? review.headUri(stop.file) : file.status === 'D' ? review.baseUri(file.path) : review.diffUris(file)[1];
      const label = `${i + 1} of ${step.stops.length}`;
      const facts = [
        step.step ? '' : 'Not in the walkthrough: no step explains this change.',
        change?.kind === 'stale' && change.files.includes(stop.file) ? 'Changed since the agent described it.' : '',
        stop.since ? 'Changed since you reviewed this step.' : '',
        ...(stop.hints ?? []).map((hint) => `${hint}.`),
        stop.whitespace ? "Whitespace-only change: the diff doesn't mark it." : '',
      ].filter(Boolean);
      const comments = [
        step.step && { author: 'Agent', icon: icons.agent, label, body: agentNote(step, stop, i) },
        facts.length && { author: 'Prereview', icon: icons.prereview, label: step.step ? undefined : label, body: facts.join('\n\n') },
      ].filter((c) => !!c);
      return { uri, line: stop.note, open: stop.key === current, comments };
    });
    const key = JSON.stringify([notes, step.step?.title, steps]);
    if (key === this.shown) return;
    this.hide();
    this.shown = key;
    for (const note of notes) {
      const range = note.line ? new vscode.Range(note.line - 1, 0, note.line - 1, 0) : undefined;
      // An undefined range puts the note above the file's first line
      const thread = this.controller.createCommentThread(note.uri, range as vscode.Range, []);
      thread.canReply = false;
      // Next and Previous Stop move from the current stop, so only its note shows them
      thread.contextValue = note.open ? 'current' : undefined;
      thread.label = step.step ? `Step ${step.number} of ${steps} · ${step.step.title}` : 'Not in the walkthrough';
      thread.collapsibleState = note.open ? vscode.CommentThreadCollapsibleState.Expanded : vscode.CommentThreadCollapsibleState.Collapsed;
      thread.comments = note.comments.map((c) => {
        const body = new vscode.MarkdownString(linkMentions(c.body, files, 'prereview.openNoteLink'));
        body.isTrusted = { enabledCommands: ['prereview.openNoteLink'] };
        return { body, mode: vscode.CommentMode.Preview, author: { name: c.author, iconPath: c.icon }, label: c.label };
      });
      this.threads.push(thread);
    }
  }

  hide(): void {
    for (const thread of this.threads) thread.dispose();
    this.threads = [];
    this.shown = undefined;
  }

  dispose(): void {
    this.hide();
    this.controller.dispose();
  }
}

// The agent's words at a stop: the entry's note and the values a test run held there, after the step's explanation at
// its first stop, and what to look at closely
function agentNote(step: TourStep, stop: Stop, i: number): string {
  const { body, attention, code, recorded } = step.step!;
  const ref = code[stop.entry!];
  const at = (c: CodeRef) => (c.startLine === undefined ? `\`${c.file}\`` : `\`${c.file}:${c.startLine}${c.endLine !== c.startLine ? `-${c.endLine}` : ''}\``);
  const values = ref.values
    ? `${recorded ? `Recorded in a run of ${at(recorded)}` : 'Recorded in a test run'}:\n\n${Object.entries(ref.values)
        .map(([name, value]) => `- ${codeSpan(name)}: ${codeSpan(value)}`)
        .join('\n')}`
    : '';
  return [i === 0 ? body : '', `Here: ${ref.note ?? at(ref)}`, values, i === 0 && attention ? `Look closely: ${attention}` : ''].filter(Boolean).join('\n\n');
}
