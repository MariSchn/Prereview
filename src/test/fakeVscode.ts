// A stand-in for the parts of the `vscode` module that `Review` and `listReviews` use, so they run under node.
import * as fs from 'fs';
import * as path from 'path';

type Listener<T> = (e: T) => unknown;

export class EventEmitter<T> {
  private listeners: Listener<T>[] = [];
  readonly event = (listener: Listener<T>) => {
    this.listeners.push(listener);
    return { dispose: () => (this.listeners = this.listeners.filter((l) => l !== listener)) };
  };
  fire(e: T): void {
    for (const listener of [...this.listeners]) listener(e);
  }
  dispose(): void {
    this.listeners = [];
  }
}

export class Uri {
  private constructor(
    readonly scheme: string,
    readonly path: string,
    readonly query: string,
  ) {}
  static file(fsPath: string): Uri {
    return new Uri('file', fsPath.split(path.sep).join('/'), '');
  }
  static from(parts: { scheme: string; path?: string; query?: string }): Uri {
    return new Uri(parts.scheme, parts.path ?? '', parts.query ?? '');
  }
  static joinPath(base: Uri, ...parts: string[]): Uri {
    return new Uri(base.scheme, path.posix.join(base.path, ...parts), base.query);
  }
  // Like VS Code, with a Windows drive letter in lower case
  get fsPath(): string {
    const fsPath = this.path.split('/').join(path.sep);
    return /^[A-Za-z]:/.test(fsPath) ? fsPath[0].toLowerCase() + fsPath.slice(1) : fsPath;
  }
  toString(): string {
    return `${this.scheme}://${this.path}${this.query ? `?${encodeURIComponent(this.query)}` : ''}`;
  }
}

export class RelativePattern {
  constructor(
    readonly base: string,
    readonly pattern: string,
  ) {}
}

export class ThemeIcon {
  constructor(
    readonly id: string,
    readonly color?: ThemeColor,
  ) {}
}

export class ThemeColor {
  constructor(readonly id: string) {}
}

export class Position {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}
}

export class Range {
  readonly start: Position;
  readonly end: Position;
  constructor(start: number | Position, end: number | Position, endLine?: number, endCharacter?: number) {
    this.start = start instanceof Position ? start : new Position(start, end as number);
    this.end = end instanceof Position ? end : new Position(endLine!, endCharacter!);
  }
}

// Like VS Code's, it keeps its text out of JSON
export class MarkdownString {
  isTrusted?: unknown;
  #value: string;
  constructor(value = '') {
    this.#value = value;
  }
  get value(): string {
    return this.#value;
  }
  appendText(text: string): this {
    this.#value += text;
    return this;
  }
  appendMarkdown(text: string): this {
    this.#value += text;
    return this;
  }
}

export enum ColorThemeKind {
  Light = 1,
  Dark = 2,
  HighContrast = 3,
  HighContrastLight = 4,
}

export enum CommentMode {
  Editing = 0,
  Preview = 1,
}

export enum CommentThreadState {
  Unresolved = 0,
  Resolved = 1,
}

export enum CommentThreadCollapsibleState {
  Collapsed = 0,
  Expanded = 1,
}

// Counts how often the extension hands a thread its comments, which makes VS Code redraw it
export class FakeCommentThread {
  commentUpdates = 0;
  disposed = false;
  state?: CommentThreadState;
  collapsibleState?: CommentThreadCollapsibleState;
  contextValue?: string;
  label?: string;
  private current: unknown[];
  constructor(
    readonly uri: Uri,
    public range: Range | undefined,
    comments: unknown[],
  ) {
    this.current = comments;
  }
  get comments(): any[] {
    return this.current;
  }
  set comments(comments: any[]) {
    this.current = comments;
    this.commentUpdates++;
  }
  dispose(): void {
    this.disposed = true;
  }
}

export const commentThreads: FakeCommentThread[] = [];

// Counts how often the commenting ranges are set, which makes VS Code rebuild every comment widget
export class FakeCommentController {
  rangeUpdates = 0;
  private provider: any;
  get commentingRangeProvider(): any {
    return this.provider;
  }
  set commentingRangeProvider(provider: any) {
    this.provider = provider;
    this.rangeUpdates++;
  }
  createCommentThread(uri: Uri, range: Range | undefined, comments: unknown[]): FakeCommentThread {
    const thread = new FakeCommentThread(uri, range, comments);
    commentThreads.push(thread);
    return thread;
  }
  dispose(): void {}
}

export const commentControllers: FakeCommentController[] = [];

export const comments = {
  createCommentController: () => {
    const controller = new FakeCommentController();
    commentControllers.push(controller);
    return controller;
  },
};

export class TabInputTextDiff {
  constructor(
    readonly original: Uri,
    readonly modified: Uri,
  ) {}
}

export enum TreeItemCollapsibleState {
  None = 0,
  Collapsed = 1,
  Expanded = 2,
}

export enum TreeItemCheckboxState {
  Unchecked = 0,
  Checked = 1,
}

export class TreeItem {
  id?: string;
  description?: string;
  tooltip?: string;
  iconPath?: unknown;
  contextValue?: string;
  command?: unknown;
  constructor(readonly label: string) {}
}

export interface FakeDocument {
  uri: Uri;
  isDirty: boolean;
  getText(): string;
}

const changeDocument = new EventEmitter<{ document: FakeDocument; contentChanges: unknown[] }>();
const closeDocument = new EventEmitter<FakeDocument>();
const changeWindowState = new EventEmitter<{ focused: boolean }>();
const changeVisibleEditors = new EventEmitter<unknown[]>();
const changeTabs = new EventEmitter<unknown>();
const never = () => ({ dispose() {} });
const watchers = new Set<{ base: string; fire: (uri: Uri) => void }>();

// A document over a file on disk, enough to apply edits to it and save it
class TextDocument {
  isDirty = false;
  constructor(
    readonly uri: Uri,
    private text: string,
  ) {}
  get lineCount(): number {
    return this.text.split('\n').length;
  }
  lineAt(line: number) {
    const text = this.text.split('\n')[line];
    return { text, range: new Range(line, 0, line, text.length) };
  }
  getText(): string {
    return this.text;
  }
  replace(range: Range, text: string): void {
    const offset = (p: Position) => this.text.split('\n').slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
    this.text = this.text.slice(0, offset(range.start)) + text + this.text.slice(offset(range.end));
    this.isDirty = true;
  }
  async save(): Promise<boolean> {
    fs.writeFileSync(this.uri.fsPath, this.text);
    this.isDirty = false;
    return true;
  }
}

export class WorkspaceEdit {
  readonly edits: { uri: Uri; range: Range; text: string }[] = [];
  replace(uri: Uri, range: Range, text: string): void {
    this.edits.push({ uri, range, text });
  }
}

// Settings by section and name, such as settings.task.saveBeforeRun
export const settings: Record<string, Record<string, unknown>> = {};

export const workspace = {
  textDocuments: [] as FakeDocument[],
  workspaceFolders: undefined as { uri: Uri }[] | undefined,
  getWorkspaceFolder: (uri: Uri) => workspace.workspaceFolders?.find(({ uri: folder }) => {
    const relative = path.relative(folder.fsPath, uri.fsPath);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
  }),
  asRelativePath: (file: string) => file,
  getConfiguration: (section = '') => ({ get: (name: string) => settings[section]?.[name] }),
  registerTextDocumentContentProvider: () => ({ dispose() {} }),
  onDidChangeWorkspaceFolders: never,
  onDidChangeConfiguration: never,
  openTextDocument: async (uri: Uri) => {
    const open = workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    if (open) return open;
    const doc = new TextDocument(uri, fs.readFileSync(uri.fsPath, 'utf8'));
    workspace.textDocuments.push(doc);
    return doc;
  },
  applyEdit: async (edit: WorkspaceEdit) => {
    for (const { uri, range, text } of edit.edits) ((await workspace.openTextDocument(uri)) as TextDocument).replace(range, text);
    return true;
  },
  createFileSystemWatcher: (pattern: RelativePattern) => {
    const listeners: ((uri: Uri) => void)[] = [];
    const listen = (listener: (uri: Uri) => void) => listeners.push(listener);
    const watcher = { base: pattern.base, fire: (uri: Uri) => listeners.forEach((l) => l(uri)) };
    watchers.add(watcher);
    return { onDidChange: listen, onDidCreate: listen, onDidDelete: listen, dispose: () => watchers.delete(watcher) };
  },
  onDidChangeTextDocument: changeDocument.event,
  onDidCloseTextDocument: closeDocument.event,
};

export const extensions = {
  getExtension: (id: string) => id === 'vscode.git' ? {
    activate: async () => ({
      enabled: true,
      onDidChangeEnablement: never,
      getAPI: () => ({
        state: 'initialized',
        repositories: workspace.workspaceFolders?.map(({ uri }) => ({ rootUri: uri })) ?? [],
        onDidChangeState: never,
        onDidOpenRepository: never,
        onDidCloseRepository: never,
      }),
    }),
  } : undefined,
};

export const warnings: string[] = [];
// What the next warnings with buttons answer, or a function that acts while the dialog is open and answers, and the
// modal dialogs shown
export const answers: (string | undefined | (() => Promise<string | undefined>))[] = [];
export const dialogs: { message: string; detail?: string }[] = [];
// What the next input boxes are answered with, and what their validation said about each, as VS Code won't take a value
// it refuses
export const inputs: (string | undefined)[] = [];
export const inputErrors: (string | undefined)[] = [];

export class Terminal {
  disposed = false;
  shown = 0;
  constructor(
    readonly name: string,
    public processId: Promise<number | undefined>,
  ) {}
  show(): void {
    this.shown++;
  }
  sendText(_text: string, _execute?: boolean): void {}
  dispose(): void {
    this.disposed = true;
    window.terminals.splice(window.terminals.indexOf(this), 1);
  }
}

// A webview panel, whose page a test can open in jsdom with Page
interface PanelSerializer {
  deserializeWebviewPanel(panel: WebviewPanel): Promise<void>;
}
// What brings back the panels a window had before it was loaded again, the last registered at the end
export const serializers: PanelSerializer[] = [];

export class WebviewPanel {
  title = '';
  iconPath?: unknown;
  visible = true;
  readonly received = new EventEmitter<any>();
  readonly posted = new EventEmitter<any>();
  private readonly disposed = new EventEmitter<void>();
  readonly onDidDispose = this.disposed.event;
  readonly onDidChangeViewState = never;
  readonly webview = {
    html: '',
    options: {},
    cspSource: 'https://webview.test',
    asWebviewUri: (uri: Uri) => uri.fsPath,
    onDidReceiveMessage: this.received.event,
    postMessage: async (message: unknown) => this.posted.fire(message),
  };
  reveal(): void {}
  dispose(): void {
    this.disposed.fire();
  }
}

export const window = {
  terminals: [] as Terminal[],
  // Every webview panel opened, the last one at the end
  panels: [] as WebviewPanel[],
  createWebviewPanel: () => {
    const panel = new WebviewPanel();
    window.panels.push(panel);
    return panel;
  },
  createTreeView: () => ({ dispose() {}, reveal: async () => {}, visible: false, selection: [], onDidChangeCheckboxState: never }),
  createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
  registerFileDecorationProvider: () => ({ dispose() {} }),
  registerWebviewPanelSerializer: (_type: string, serializer: PanelSerializer) => {
    serializers.push(serializer);
    return { dispose() {} };
  },
  onDidChangeActiveTextEditor: never,
  showInformationMessage: async () => undefined,
  showErrorMessage: (message: string) => {
    warnings.push(message);
    return Promise.resolve(undefined);
  },
  state: { focused: true },
  onDidChangeWindowState: changeWindowState.event,
  activeColorTheme: { kind: ColorThemeKind.Dark },
  onDidChangeActiveColorTheme: never,
  onDidChangeVisibleTextEditors: changeVisibleEditors.event,
  onDidChangeTextEditorSelection: never,
  visibleTextEditors: [] as unknown[],
  tabGroups: { all: [] as { activeTab?: { input: unknown } }[], onDidChangeTabs: changeTabs.event, onDidChangeTabGroups: never },
  createTextEditorDecorationType: (options: unknown) => ({ options, dispose() {} }),
  showInputBox: async (options?: { validateInput?: (value: string) => string | undefined }) => {
    const value = inputs.shift();
    const error = value === undefined ? undefined : options?.validateInput?.(value);
    inputErrors.push(error);
    return error ? undefined : value;
  },
  showWarningMessage: (message: string, options?: { modal?: boolean; detail?: string }, ...buttons: string[]) => {
    warnings.push(message);
    if (options?.modal) dialogs.push({ message, detail: options.detail });
    const answer = buttons.length ? answers.shift() : undefined;
    return typeof answer === 'function' ? answer() : Promise.resolve(answer);
  },
};

export enum StatusBarAlignment {
  Left = 1,
  Right = 2,
}

export enum ViewColumn {
  Active = -1,
  Beside = -2,
}

const registered = new Map<string, (...args: any[]) => unknown>();

export const commands = {
  registerCommand: (id: string, fn: (...args: any[]) => unknown) => {
    registered.set(id, fn);
    return { dispose: () => registered.delete(id) };
  },
  executeCommand: async (id: string, ...args: unknown[]) => registered.get(id)?.(...args),
};

export const env = { sessionId: 'session', clipboard: { text: '', writeText: async (text: string) => void (env.clipboard.text = text) } };

export enum TaskPanelKind {
  Shared = 1,
  Dedicated = 2,
  New = 3,
}

export enum TaskScope {
  Workspace = 2,
}

export enum TaskRevealKind {
  Always = 1,
  Silent = 2,
  Never = 3,
}

export class ShellExecution {
  constructor(
    readonly commandLine: string,
    readonly options: { cwd?: string; executable?: string; shellArgs?: string[]; env?: Record<string, string> },
  ) {}
}

export class Task {
  presentationOptions?: unknown;
  constructor(
    readonly definition: { type: string; [key: string]: any },
    readonly scope: unknown,
    readonly name: string,
    readonly source: string,
    readonly execution: ShellExecution,
  ) {}
}

// A task VS Code runs, which the test starts and ends
export class TaskExecution {
  terminated = 0;
  constructor(readonly task: Task) {}
  terminate(): void {
    this.terminated++;
  }
}

const taskStarts = new EventEmitter<{ execution: TaskExecution; processId: number }>();
const taskEnds = new EventEmitter<{ execution: TaskExecution; exitCode: number | undefined }>();

export const tasks = {
  taskExecutions: [] as TaskExecution[],
  // Every task asked to run, the last one at the end
  executed: [] as TaskExecution[],
  executeTask: async (task: Task) => {
    const execution = new TaskExecution(task);
    tasks.taskExecutions.push(execution);
    tasks.executed.push(execution);
    return execution;
  },
  onDidStartTaskProcess: taskStarts.event,
  onDidEndTaskProcess: taskEnds.event,
};

// Starts a task's process, in a terminal of its own, or in the one given, as a rerun reuses its terminal
export function startTask(execution: TaskExecution, processId: number, reused?: Terminal): Terminal {
  const terminal = reused ?? new Terminal(execution.task.name, Promise.resolve(processId));
  terminal.processId = Promise.resolve(processId);
  if (!reused) window.terminals.push(terminal);
  taskStarts.fire({ execution, processId });
  return terminal;
}

export function endTask(execution: TaskExecution, exitCode: number | undefined): void {
  tasks.taskExecutions.splice(tasks.taskExecutions.indexOf(execution), 1);
  taskEnds.fire({ execution, exitCode });
}

// Test helpers
export function editDocument(document: FakeDocument): void {
  changeDocument.fire({ document, contentChanges: [{}] });
}

// Reports a change to a file to every watcher whose folder holds it
export function touch(fsPath: string): void {
  for (const watcher of watchers) {
    if (!path.relative(watcher.base, fsPath).startsWith('..')) watcher.fire(Uri.file(fsPath));
  }
}

// Shows a tab in each of as many groups as there are inputs
export function showTabs(...inputs: unknown[]): void {
  window.tabGroups.all = inputs.map((input) => ({ activeTab: { input } }));
  changeTabs.fire({});
}

// Shows editors on these documents. VS Code reports the text box of each comment widget as an editor too.
export function showEditors(...uris: Uri[]): void {
  window.visibleTextEditors = uris.map((uri) => {
    const decorations = new Map<unknown, unknown[]>();
    return { document: { uri }, selection: new Range(0, 0, 0, 0), decorations, setDecorations: (type: unknown, options: unknown[]) => decorations.set(type, options) };
  });
  changeVisibleEditors.fire(window.visibleTextEditors);
}

export function setFocused(focused: boolean): void {
  window.state = { focused };
  changeWindowState.fire({ focused });
}

export class Memento {
  private readonly values = new Map<string, unknown>();
  keys(): readonly string[] {
    return [...this.values.keys()];
  }
  get<T>(key: string): T | undefined {
    return this.values.get(key) as T | undefined;
  }
  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.values.delete(key);
    else this.values.set(key, structuredClone(value));
  }
}

// Like VS Code over a stalled remote connection, where storing a value takes until the connection is back
export class StalledMemento extends Memento {
  override update(key: string, value: unknown): Promise<void> {
    void super.update(key, value);
    return new Promise(() => {});
  }
}
