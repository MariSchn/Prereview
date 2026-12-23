// What the extension and the overview's page send each other, as JSON

// Markdown rendered by VS Code, or highlighted code, which the page sanitizes
type Html = string;

export type ThreadStatus = 'awaitingYou' | 'awaitingAgent' | 'resolved';
export type PlanPhase = 'draft' | 'approved';

// The review the page shows
export interface State {
  // The review's file, which each of the page's messages names, as it can still show another review
  reviewId: string;
  title: string;
  titleFromAgent: boolean;
  base: string;
  target: string;
  worktree?: string;
  files: FileView[];
  added: number;
  deleted: number;
  counts: Record<ThreadStatus, number>;
  changesError?: string;
  fileError?: string;
  // Threads that can't be read
  unreadable?: number;
  description?: Html;
  // What the plan's steps say goes along as a hash, for an approval to be of the plan on screen
  plan?: { phase: PlanPhase; approvedAt?: string; hash: string };
  walkthrough: { state: 'none' | 'unsafeNames' | 'unreadable'; asked: boolean } | WalkthroughView;
  checks: ChecksView;
  // The files changed since you handed off, and the steps flagged for code in them
  handoff: { changed: number; steps: number };
  threads: ThreadView[];
  // The number of the page's last click that was handled, whether that worked or not
  clicked: number;
}

export interface FileView {
  path: string;
  oldPath: string;
  status: 'A' | 'M' | 'D' | 'R';
  added?: number;
  deleted?: number;
  viewed: 'unviewed' | 'viewed' | 'updated';
  // Its open threads
  open: number;
  // The numbers of the steps that name it
  steps?: number[];
}

export interface ThreadView {
  id: string;
  status: ThreadStatus;
  file?: string;
  where: string;
  outdated: boolean;
  base: boolean;
  snippet?: { start: number; focus: [number, number]; lines: Html[] };
  comments: CommentView[];
  unreadable?: number;
  kind?: 'nit' | 'question' | 'blocking';
  unread: number;
  canApply: boolean;
  sinceComment: boolean;
  // The step a thread without a file is about, with no id once the step is gone
  step?: { id?: string; label: string };
}

export interface CommentView {
  id: string;
  author: string;
  mine: boolean;
  time?: string;
  isNew: boolean;
  html: Html;
  // The text of one of your comments, to edit
  body?: string;
  // A suggested change: the lines it replaces and the lines it puts there
  suggestion?: { removed: string[]; added: string[] };
}

export type CheckTone = 'failing' | 'passed' | 'reported' | 'notRun' | 'outdated' | 'pending';

export interface ChecksView {
  summary: string;
  rows: CheckRow[];
  unreadable?: number;
  // Why Prereview can't tell which code the checks are about, and why it couldn't start them
  error?: string;
  runError?: string;
  // What the change edits of how the checks run
  edits: { file: string; label: string; detail?: string }[];
  // Why the checks can't be run
  hint?: string;
  runnable: boolean;
  running: boolean;
}

export interface CheckRow {
  key: string;
  name: string;
  command?: string;
  // What the header counts the row as
  tone: CheckTone;
  status: string;
  note?: string;
  // How the row looks when that isn't its tone: a run going on or waiting, or one without a result
  look?: 'running' | 'neutral';
  // Run's label, on a row whose command can be run
  run?: 'Run' | 'Run again';
  // Why Prereview won't run the command
  refusal?: string;
  // Whether the reviewer pinned the command in the repository
  pinned?: boolean;
  // When the run going on started, in ms since the epoch
  started?: number;
  // Whether Stop stops it
  stop?: boolean;
  output?: boolean;
  // The comment to send the agent about a run that failed
  draft?: string;
  // Files that changed during the run
  changed?: { file: string; label: string }[];
}

export interface WalkthroughView {
  state: 'steps';
  unreadable?: number;
  steps: StepView[];
  // The choices the agent leaves to you, with the option last chosen in a thread about each
  decisions?: { id: string; title: string; body?: Html; code?: CodeView; options: string[]; chosen?: number; thread?: string }[];
  unreadableDecisions?: number;
  // How much there is to read, or why Prereview can't tell
  budget?: string;
  progress: { reviewed: number; total: number };
  // Every change, by file in the reading order
  map?: { path: string; changes: ChangeView[] }[];
  // What the tests ran of the changed lines they measure, by the checks that measured it, on older code or not
  tests?: { names: string[]; older: boolean; ran: number; measured: number };
  // Code outside the change that calls a function it changed, and how many more there are
  callers?: { list: { from: string; to: string; file: string; line: number; steps: string[] }[]; more: number };
  // The changed lines no test ran, with the change they are in
  untested?: { path: string; key: string; line: number; lines: string; steps: string[] }[];
  tour: {
    // The step the tour is on, null for the changes no step claims
    step?: string | null;
    // The step it goes on to
    next?: string;
    started: boolean;
    // Whether comments are turned off, so that the agent's notes don't show in diffs
    notesOff: boolean;
  };
  // A comment that asks the agent to fix the walkthrough
  fix?: string;
  // How the code holds to the plan approved in this window
  plan?: { summary: string; dropped: { number: number; title: string }[]; files: string[] };
  // The changes in no step
  uncovered: { path: string; line?: number; lines?: string; added?: number; deleted?: number; key?: string; current: boolean }[];
}

export interface StepView {
  id: string;
  number: number;
  title: string;
  body?: Html;
  attention?: Html;
  flow?: FlowView | 'unreadable';
  table?: TableView | 'unreadable';
  sequence?: SequenceView | 'unreadable';
  mechanical: boolean;
  // What Prereview made of the changes only mechanical steps claim: how many look mechanical, the ones it lists as
  // diffs, and how many others it can't tell about
  checked?: { looks: number; total: number; others: number; shown: HunkView[] };
  // Its changes that make the same edit, shown once, and the first ones and the number of those that differ
  same?: { count: number; edit: HunkView; differ: HunkView[]; differing: number };
  // Its changes that look moved
  moved?: HunkLink[];
  // How many files it points at
  files: number;
  unreadable?: number;
  // The test whose run recorded the values of its entries
  recorded?: CodeView;
  state: 'reviewed' | 'changed' | 'unreviewed';
  // Whether files changed since the step was reviewed, not only its text
  since: boolean;
  // Whether it counts toward the progress
  counted: boolean;
  added?: number;
  deleted?: number;
  large: boolean;
  // Whether nothing changes any more in the code it points at
  nothing: boolean;
  // What became of the step since the agent described it: its code changed, or the agent rewrote it
  change?: 'stale' | 'rewritten';
  changedFiles?: string[];
  // How it holds to the plan approved in this window, with what it said then as a diff with what it says now
  plan?: { added: boolean; notBuilt: boolean; changed?: DiffLines };
  canOpen: boolean;
  // Its open threads
  open: number;
  threads: { id: string; status: ThreadStatus; author: string; text: string; answeredIn?: { id: string; number: number } }[];
  // The question the agent added or extended the step to answer
  answers?: { id: string; text: string };
  code: EntryView[];
}

// An entry of a step, with the stop of the tour it opens
export interface EntryView {
  key: string;
  file: string;
  line?: number;
  lines?: string;
  note?: string;
  // What a test run held at its code, by name
  values?: Record<string, string>;
  // Why it claims no change
  flag?: 'context' | 'generated' | 'not found' | 'points at unchanged lines' | 'all its lines changed' | 'new file';
  // How many of the changes in its file it covers, if more than one
  claims?: string;
  // Whether the tour is on it
  current: boolean;
}

// Code a picture or a decision points at, with what the change does to it. In a draft plan, a new file is one it adds.
export interface CodeView {
  key: string;
  file: string;
  line?: number;
  lines?: string;
  state?: 'new' | 'changed' | 'unchanged' | 'removed' | 'generated' | 'not found' | 'new file';
  current: boolean;
}

// The first lines a change removes and adds, and how many more there are
export interface DiffLines {
  removed: string[];
  added: string[];
  more: number;
}

// A change as a link to its stop, with its label, and also as a diff
export interface HunkLink {
  key: string;
  path: string;
  line?: number;
  lines?: string;
  text: string;
}
export type HunkView = HunkLink & DiffLines;

// A change on the map, with the steps that claim it, the stop it opens at, and what the tests ran of it
export interface ChangeView {
  steps: string[];
  key: string;
  line?: number;
  lines?: string;
  current: boolean;
  tests?: { tested: 'all' | 'some' | 'none' | 'unmeasured'; ran: number; measured: number; untested: string };
}

// A flow's boxes, in the rows to draw them in, and its arrows and cases, which name the boxes by their ids
export interface FlowView {
  layers: BoxView[][];
  edges: { from: string; to: string; label?: string; change?: 'added' | 'removed' }[];
  cases?: { label: string; nodes: string[] }[];
  unreadable?: number;
}

// A box of a flow or a participant of a sequence, with the code it stands for unless it is something else
export interface BoxView {
  id: string;
  label: string;
  code?: CodeView;
  change?: 'added' | 'removed';
}

export interface SequenceView {
  participants: BoxView[];
  messages: { from: string; to: string; label?: string; event?: boolean; code?: CodeView }[];
  // The messages each case goes through, by their number from 1
  cases?: { label: string; messages: number[] }[];
  unreadable?: number;
}

export interface TableView {
  columns: string[];
  rows: { cells: ({ code: CodeView } | { html: Html })[]; verdict?: 'better' | 'same' | 'worse'; test?: CodeView; note?: Html }[];
  unreadable?: number;
}

// The commands the page runs
export type Command =
  | 'openAllChanges'
  | 'openAllSinceViewed'
  | 'openSinceHandoff'
  | 'openSinceApproved'
  | 'finishReview'
  | 'refresh'
  | 'sendWalkthroughPromptToTerminal'
  | 'sendPlanPromptToTerminal'
  | 'runChecks'
  | 'stopChecks';

// A message with what is typed in a text box
export type TextMessage =
  | { type: 'comment'; step?: string; explain?: boolean }
  | { type: 'reply'; id: string; resolve: boolean }
  | { type: 'edit'; id: string; commentId: string };

// A click whose result the page shows before the extension has handled it
export type ClickMessage =
  | { type: 'resolve'; id: string; resolved: boolean }
  | { type: 'stepReviewed'; id: string; reviewed: boolean }
  | { type: 'viewed'; path: string; viewed: boolean };

// From the page. The box is the key of the text box, which keeps its text until the extension says that it is saved. A
// click has a number, higher than those before it.
export type PageMessage =
  | (TextMessage & { body: string; box: string })
  | (ClickMessage & { click: number })
  | { type: 'ready' | 'undo' | 'continueWalkthrough' | 'openReviewFile' | 'sendToTerminal' | 'sendToReviewAgentTerminal' | 'reopenPlan' }
  | { type: 'copyPrompt' | 'copyReviewAgentPrompt' | 'copyWalkthroughPrompt' | 'copyPlanPrompt' }
  | { type: 'command'; name: Command }
  | { type: 'open' | 'sinceComment' | 'openStep' | 'stepSinceHandoff' | 'stepSinceReviewed'; id: string }
  | { type: 'delete' | 'applySuggestion'; id: string; commentId: string }
  | { type: 'seen'; ids: string[] }
  | { type: 'decide'; id: string; option: string }
  | { type: 'approvePlan'; hash: string }
  // A stop of the tour by its key, opened at the line `at` if given, or the file and line if it isn't one
  | { type: 'openStop'; key?: string; path: string; line?: number; at?: number }
  | { type: 'openPath'; path: string; line?: number }
  | { type: 'openFile' | 'sinceViewed'; path: string }
  // Without a key, the reviewer types the command
  | { type: 'pinCheck'; key?: string }
  | { type: 'unpinCheck' | 'runCheck' | 'showCheckOutput'; key: string };

// From the extension: the review to show, whether a text box's text is saved, or that the panel is back in view
export type ExtensionMessage =
  | { type: 'state'; state: State }
  | { type: 'sent' | 'failed'; box: string; reviewId: string }
  | { type: 'shown' };
