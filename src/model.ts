import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';

export const REVIEWER = 'reviewer';

export function authorName(author: string): string {
  if (author === REVIEWER) return 'You';
  const name = author || 'agent';
  return name[0].toUpperCase() + name.slice(1);
}

export interface Comment {
  id: string;
  author: string;
  body: string;
  createdAt?: string;
}

export interface Thread {
  id: string;
  file?: string;
  side?: 'base';
  startLine?: number;
  endLine?: number;
  snippet?: string;
  resolved: boolean;
  comments: Comment[];
  // Comments in the file that could not be read, for example without a `body`
  unreadable?: number;
  // The walkthrough step the thread is about
  step?: string;
  // Whether it asks the agent to answer in the walkthrough, with a step
  explain?: boolean;
  // The decision of the walkthrough whose option the reviewer chose in it
  decision?: string;
}

// Code a walkthrough step explains: a whole file's changes, or lines of the file as it is now
export interface CodeRef {
  file: string;
  startLine?: number;
  endLine?: number;
  note?: string;
  // What a test run held at an entry's code, by name
  values?: Record<string, string>;
  // Set where Prereview followed the entry's code to the lines it is on now: the lines the agent wrote, and whether
  // all of them changed since
  written?: Span;
  lost?: boolean;
}

export interface Step {
  id: string;
  title: string;
  // Whether Prereview filled in the title, which then depends on the step's place
  untitled?: boolean;
  body?: string;
  attention?: string;
  mechanical?: boolean;
  // Identifiers a mechanical step renames, old name to new
  renames?: Record<string, string>;
  code: CodeRef[];
  // Entries in `code` that could not be read
  unreadable?: number;
  // The test whose run recorded the values of its entries
  recorded?: CodeRef;
  // The thread whose question the agent added or extended the step to answer
  answers?: string;
  // Pictures of the step the agent drew, or 'unreadable' for one that can't be read
  flow?: Flow | 'unreadable';
  table?: Table | 'unreadable';
  sequence?: Sequence | 'unreadable';
}

// Boxes and arrows that show how calls, data or events move through the code
export interface Flow {
  nodes: FlowNode[];
  edges: FlowEdge[];
  // The boxes each case goes through, in order
  cases?: { label: string; nodes: string[] }[];
  // Boxes, arrows and cases that could not be read, and boxes whose code could not be read
  unreadable?: number;
}

// What happens in which order between parts of the code, such as at startup
export interface Sequence {
  participants: FlowNode[];
  messages: SequenceMessage[];
  // The messages each case goes through, by their number from 1
  cases?: { label: string; messages: number[] }[];
  // Participants, messages and cases that could not be read, and those whose code could not be read
  unreadable?: number;
}

// A message from one participant of a sequence to another, by their ids, with the code that sends it. An event is one
// the receiver listens for, rather than a call.
export interface SequenceMessage {
  from: string;
  to: string;
  label?: string;
  code?: CodeRef;
  event?: boolean;
}

// A box of a flow, with the code it stands for unless it is something else, such as the user. A box the change removes
// stands for code before it.
export interface FlowNode {
  id: string;
  label: string;
  code?: CodeRef;
  change?: FlowChange;
}

// An arrow from one box of a flow to another, by their ids
export interface FlowEdge {
  from: string;
  to: string;
  label?: string;
  change?: FlowChange;
}

// A box or arrow of a flow only the code after the change has, or only the code before it
export type FlowChange = 'added' | 'removed';

// Cases side by side
export interface Table {
  columns: string[];
  rows: TableRow[];
  // Rows, cells, verdicts and tests that could not be read
  unreadable?: number;
}

// A row of a table and, for a case whose behavior the agent judged, what the change does to it, the test that pins it
// and a note on it
export interface TableRow {
  cells: TableCell[];
  verdict?: Verdict;
  test?: CodeRef;
  note?: string;
}

export type Verdict = 'better' | 'same' | 'worse';

// A cell of a table, with the code it links to when it is only a reference to lines
export interface TableCell {
  text: string;
  code?: CodeRef;
}

export interface Walkthrough {
  steps: Step[];
  // Steps that could not be read
  unreadable?: number;
  // Choices the agent leaves to the reviewer, and how many could not be read
  decisions?: Decision[];
  unreadableDecisions?: number;
}

// A choice the agent leaves to the reviewer: a question about code, and the options to answer it with
export interface Decision {
  id: string;
  title: string;
  body?: string;
  code?: CodeRef;
  options: string[];
}

export type CheckResult = 'passed' | 'failed' | 'not run';

// How the agent verified the change: a check it ran, with its command, or something it tried by hand
export interface Check {
  name: string;
  command?: string;
  result: CheckResult;
  note?: string;
  ranAt?: string;
  // Keys the agent set that Prereview doesn't apply when it runs the command, such as `cwd`
  unapplied?: string[];
  // The lcov file the command writes line coverage to, from the repository root
  coverage?: string;
}

// Whether the review starts from the agent's plan, and whether the reviewer approved it, as the file says
export type PlanPhase = 'draft' | 'approved';

export interface ReviewData {
  // Tells this review from an earlier one at the same path; older files have none
  id?: string;
  title: string;
  description: string;
  base: string;
  target: string | null;
  plan?: PlanPhase;
  threads: Thread[];
  // Entries in `threads` that could not be read
  unreadable?: number;
  // The file's `walkthrough`, or 'unreadable' when it has one that can't be read
  walkthrough?: Walkthrough | 'unreadable';
  checks?: Check[];
  // Entries in `checks` that could not be read
  unreadableChecks?: number;
  // Prereview's next write changes what the agent reads: instructions from another version, or step ids it filled in
  rewrite?: boolean;
}

export type ThreadStatus = 'awaitingYou' | 'awaitingAgent' | 'resolved';

export const STATUS_LABELS: Record<ThreadStatus, string> = {
  awaitingYou: 'Awaiting you',
  awaitingAgent: 'Awaiting agent',
  resolved: 'Resolved',
};

// The instructions are lists of lines, as some agents' tools cut lines of a file off at 2,000 characters
const ABOUT = [
  'This file is a local code review left with Prereview, the local equivalent of a GitHub pull request.',
  '`base` is the branch the changes are compared against; `target` is the branch under review, or null for the uncommitted working tree.',
  'If `title` or `description` is empty, fill it in like a pull request: a short title and a markdown description of what changed and why.',
];
const THREADS = [
  'Each entry in `threads` is a conversation. A thread with `file` (relative to the repository root, with forward slashes) and `startLine`/`endLine` (1-based) is about those lines and `snippet` is the code it was left on; ' +
    'without lines it is about the whole file, and without `file` it is about the change as a whole.',
  '`"side": "base"` means the lines are in the old version of the file.',
];
const REPLY = [
  'For every thread with `resolved: false` whose last comment is the reviewer\'s, address the feedback in the code (or decide not to), then append a reply to its `comments`: ' +
    '{"author": "agent", "body": "<what you changed, or why not>"}.',
  'If something is unclear, ask in a reply instead.',
];
const RULES = [
  'You may also open a thread to point the reviewer to something or ask a question by appending ' +
    '{"id": "<unique id>", "file": "<path>", "startLine": <n>, "endLine": <n>, "resolved": false, "comments": [{"author": "agent", "body": "..."}]} to `threads` ' +
    '(leave out the lines for a whole-file comment, or `file` for a general one).',
  'Prereview gives every comment an `id`; you can leave it out of the comments you add.',
  'A reviewer comment that starts with `nit:` is optional, one that starts with `question:` asks for an answer rather than a change, and one that starts with `blocking:` must be addressed.',
  'A ```suggestion block in a reviewer comment is the exact replacement for the thread\'s lines: apply it as written, or say in your reply why not.',
  'Do not resolve threads or edit or delete existing comments; the reviewer does that.',
  'Make your changes where `target` is checked out, or commit them to it.',
];
const REVIEW_AGENT = [
  'If you were asked to review the changes instead, review what `target` (or the working tree, if it is null) changes since it branched off `base`, uncommitted changes included.',
  'For each problem no thread mentions yet, open a thread as above with `"author": "review agent"`, starting a comment with `nit:`, `question:` or `blocking:` to say how much it matters.',
];
const END = [
  'The reviewer replies to the review agent\'s comments they want addressed; leave a thread whose last comment is the review agent\'s alone.',
  'Read this file again right before you edit it, since the reviewer may have added comments in the meantime, and keep it valid JSON; ' +
    'the reviewer\'s editor picks up changes automatically.',
];

// How to report the checks the agent ran and what it tried by hand, for every file
export const CHECKS_INSTRUCTIONS = [
  'Before you reply, if `checks` is empty or you changed the code, set `checks` to how you verified the change, replacing earlier entries: ' +
    '[{"name": "<short name>", "command": "<the exact command, run from the repository root>", "result": "passed" | "failed" | "not run", "note": "<one line>", "ranAt": "<the current time, ISO 8601>"}].',
  'Give each command on one line as CI runs it (bash on macOS and Linux, cmd on Windows), with cd <folder> && for a subfolder and without pipes, ;, ||, a single &, redirection or ${...}, so its exit code is the result.',
  'Unless the reviewer asked you not to, run in full each check that CI runs and that works on this machine, such as tests, type checks and linters (the CI configuration, contributing docs and package scripts list them), with commands that finish on their own.',
  'Where a test command can also write line coverage as lcov with what is already installed (such as node --test with --experimental-test-coverage and the lcov reporter, jest with --coverage, vitest with --coverage --coverage.reporter=lcov or pytest with --cov --cov-report=lcov), add that to it, keeping its usual output and writing to a file git ignores, and give its check "coverage": "<that file, from the repository root>".',
  'Run them where `target` is checked out (the working tree if it is null); if it is checked out nowhere, do not check it out, and report each check as "not run".',
  'Do not run checks that deploy, publish or use credentials, remote services or shared data; add them as "not run".',
  'Add each check you could not run as "not run", with what it needs (credentials, a service, another platform) in `note`.',
  'Without `command`, add what you verified by hand and what still needs trying by hand, such as using the feature in a browser.',
  'In `note`, say what failed, and whether it also fails without your change if you know; do not stash or switch branches to find out.',
  'Never skip, exclude or weaken a test or check to make it pass; if you think one is wrong, say so in a thread.',
  'The reviewer may run these commands to confirm your results.',
];

export const AGENT_INSTRUCTIONS = [
  ...ABOUT,
  ...THREADS,
  'Prereview keeps `startLine`/`endLine` up to date as the code moves.',
  ...REPLY,
  ...RULES,
  ...CHECKS_INSTRUCTIONS,
  ...REVIEW_AGENT,
  'As a review agent, change nothing else: not the code, `title`, `description`, `checks` or other threads.',
  ...END,
];

// How to write a walkthrough, for files that have one or were asked for one
export const WALKTHROUGH_INSTRUCTIONS = [
  'If `walkthrough.steps` is empty, write it: the steps to read the change in, one per part of it (grouped by purpose, each building on the ones before, with its tests, at most about 400 changed lines): ' +
    '{"id": "<short slug, such as cart-total>", "title", "body": "<markdown on how and why, not the description again>", "code": ["<path>:<start>-<end>", or "<path>" for all its changes, or {"file", "startLine", "endLine", "note": "<one line>"}]}.',
  'Take the line numbers from the + side of the `@@` lines, under the `diff --git` line naming each file, of `git --no-pager diff -U0 --inter-hunk-context=0 --no-color --no-ext-diff --no-textconv <commit>`, ' +
    'with `<commit>` from `git merge-base <base> HEAD`, both run where `target` is checked out (in the working tree if it is null; if it is checked out nowhere, use `<target>` for HEAD and append it, and neither check it out nor run checks).',
  'For lines you only removed, give the line above or below them; name deleted, binary, empty, untracked, mode-only and only renamed files by path.',
  'Every changed line belongs in a step, except in lock files and files .gitattributes marks linguist-generated; put other regenerated files in a mechanical step.',
  'Give a step that only renames, moves, reformats or regenerates code "mechanical": true, and "renames": {"<old name>": "<new name>"} for the identifiers it renames.',
  'Add "attention" only for what needs a careful look or what you are unsure of.',
  'Where a picture explains a step better than words, add one: "flow": {"nodes": [{"id", "label", "code": "<path>:<start>-<end>"}], "edges": [{"from": "<node id>", "to": "<node id>", "label"}]} to show how calls, data or events move through the code, in about 3 to 12 boxes, leaving out "code" for a box that is not code, such as the user, and where the change reshapes the flow, giving nodes and edges only the new code has "added": true and those only the old code had "removed": true, with the "code" of a removed node from the - side of the `@@` lines;',
  '"sequence": {"participants": [{"id", "label", "code"}], "messages": [{"from": "<participant id>", "to": "<participant id>", "label", "code": "<path>:<line>"}]} to show what happens in which order between a few parts, such as at startup, with "event": true on a message the receiver listens for rather than is called with;',
  'or "table": {"columns": [...], "rows": [[...]]} to compare cases side by side, such as what each did before and does after the change, where a cell that is only "<path>:<start>-<end>" links to that code.',
  'Where the change makes a case work better, the same or worse, write its row as {"cells": [...], "verdict": "better", "same" or "worse", "test": "<path>:<start>-<end>", "note"}, with the test that pins the case if one does, and a note on why.',
  'Where real data makes a step easier to follow, run a test that goes through its code, give its entries "values": {"<name>": "<value>"} with what that run held there, such as arguments and results, and give the step "recorded": "<test path>:<line>"; write only values you saw in the run, never ones you worked out, and remove any logging you added to see them.',
  'Give a flow "cases": [{"label", "nodes": ["<node id>", ...]}], or a sequence "cases": [{"label", "messages": [<message number from 1>, ...]}], for the path each case takes through it. Prereview lays the pictures out and marks which code changed.',
  'A thread with `step` is about that step.',
  'Put choices you leave to the reviewer, such as a trade-off you could not settle, in "decisions" next to "steps": [{"id", "title": "<the question>", "body": "<markdown on what each option means>", "code": "<path>:<start>-<end>", "options": ["<what you built>", "<the alternative>"]}].',
  'A thread with "decision": "<id>" holds the option the reviewer chose: carry it out, or say why not, and reply.',
  'A thread with "explain": true asks you to explain something in the walkthrough: answer it with a new step where it fits in the reading order, or by extending a step, give that step "answers": "<thread id>" and a picture where one helps, and reply in the thread saying which step answers it.',
];

// The instructions of a file with a walkthrough after ABOUT, which those of a file with a plan share
const WALKTHROUGH_REST = [
  ...WALKTHROUGH_INSTRUCTIONS,
  ...THREADS,
  'Prereview keeps the `startLine`/`endLine` of threads up to date as the code moves.',
  ...REPLY,
  'Whenever you change the code, update the walkthrough steps the change affects and put new changes in a step, before you reply, their line numbers included (Prereview updates them only when the review is handed to you), and keep their ids.',
  ...RULES,
  ...CHECKS_INSTRUCTIONS,
  ...REVIEW_AGENT,
  'As a review agent, change nothing else: not the code, `title`, `description`, `walkthrough`, `checks` or other threads.',
  'As a review agent, do not edit `walkthrough`; use it to find your way, but review every change, also in mechanical steps and in code no step covers, and where a step misdescribes the code, open a thread as above with "step": "<id>".',
  ...END,
];

export const WALKTHROUGH_AGENT_INSTRUCTIONS = [...ABOUT, ...WALKTHROUGH_REST];

// What to do with a review that starts from the agent's plan, in a draft and once the reviewer approved it, ahead of
// how to write and keep the walkthrough, which the plan is. In a draft it comes before what follows it, which is
// about code.
export const PLAN_INSTRUCTIONS = [
  '`plan` says this review starts from your plan; only the reviewer changes it.',
  'While it is "draft", this line overrides the rest of these instructions: change no code apart from what the reviewer asks you to write first, such as tests, and leave `checks` as it is; ' +
    'write `walkthrough.steps` as your plan for the change the reviewer asked for (in your conversation or in a general comment), one step per part of the change, in the order to read it, ' +
    'each with what you will change and why in `body`, in `code` the lines you will change as they are now ("<path>:<start>-<end>") and the files you will add ("<path>"), ' +
    'and in `attention` what you want the reviewer to weigh in on; address each thread in your plan rather than in the code, and reply to it.',
  'Once `plan` is "approved", build the plan, following the rest of these instructions: keep each step\'s `id`, keep the `title` and `body` of each step you build as planned, and point its `code` at your changes; ' +
    'where you build a step differently, change the step and say why in it; put work the plan did not have in new steps; ' +
    'and keep each step you did not build, saying why in its `body`.',
  'The reviewer sees how each step changed since they approved it.',
];

export const PLAN_AGENT_INSTRUCTIONS = [...ABOUT, ...PLAN_INSTRUCTIONS, ...WALKTHROUGH_REST];

export type CommentKind = 'nit' | 'question' | 'blocking';

// How much a comment asks for, from a `nit:`, `question:` or `blocking:` at its start
export function commentKind(body: string): CommentKind | undefined {
  return /^\s*(nit|question|blocking)\s*:/i.exec(body)?.[1].toLowerCase() as CommentKind | undefined;
}

export const KIND_LABELS: Record<CommentKind, string> = { nit: 'Nit', question: 'Question', blocking: 'Blocking' };

const SUGGESTION = /^(`{3,})suggestion[^\S\n]*\n([\s\S]*?)\n?^\1[^\S\n]*$/gm;

// The replacement code in a comment's ```suggestion blocks
export function suggestions(body: string): string[] {
  return [...body.replace(/\r\n/g, '\n').matchAll(SUGGESTION)].map((m) => m[2]);
}

// The comment without its first suggestion block, which is shown as a suggested change
export function withoutSuggestion(body: string): string {
  return body.replace(/\r\n/g, '\n').replace(new RegExp(SUGGESTION.source, 'm'), '').trim();
}

// What to send an agent so it picks up a review; `${path}` in the template is replaced with the review file's path
export const AGENT_PROMPT = 'Address the code review in ${path}. The file explains how to reply.';

// What to send an agent so it reviews the changes before the reviewer does
export const REVIEW_AGENT_PROMPT = 'Review the changes for the code review in ${path}, and leave your comments in that file. It explains how.';

// What to send the agent that made the change so it writes a walkthrough of it
export const WALKTHROUGH_PROMPT =
  'Write the walkthrough for the code review in ${path}, and fill in its title, description and checks if they are empty. The file explains how. Do not change the code. Leave the existing threads as they are.';

// The reviewer's comments that ask the agent for a plan and approve it, so that each round ends with the agent's reply
export const PLAN_REQUEST = 'Please plan this change before you make it, as this file explains, and reply here once the plan is ready.';
export const PLAN_APPROVED = 'I approve the plan. Please build it as this file explains, and reply here once it is built.';
export const PLAN_REOPENED = 'I reopened the plan, so it is a draft again. Please change no more code until I approve it again.';

// What to send the agent, with the task, so it plans the change in the review before it makes it. It says to stop once
// the plan is written, as an agent told to wait for the approval may watch the file for it instead of ending its turn.
export const PLAN_PROMPT =
  'Before you change any code, write your plan into the code review in ${path}, and fill in its title and description. The file explains how. Then stop: build the plan only once the reviewer approves it and hands the review back to you.';

export function agentPrompt(template: string, filePath: string): string {
  checkPastable(filePath);
  return template.includes('${path}') ? template.split('${path}').join(filePath) : `${template} ${filePath}`;
}

// The review file's path, refused if pasting it into a terminal could run a command
export function checkPastable(filePath: string): void {
  if (hasControlCharacter(filePath)) throw new Error("The review file's path contains a control character, which a terminal would act on. Rename the file or its folder.");
}

export function threadStatus(thread: Thread): ThreadStatus {
  if (thread.resolved) return 'resolved';
  return thread.comments[thread.comments.length - 1]?.author === REVIEWER ? 'awaitingAgent' : 'awaitingYou';
}

export function countStatuses(threads: Thread[]): Record<ThreadStatus, number> {
  const counts: Record<ThreadStatus, number> = { awaitingYou: 0, awaitingAgent: 0, resolved: 0 };
  for (const t of threads) counts[threadStatus(t)]++;
  return counts;
}

export function pairLabel(data: ReviewData): string {
  return `${data.base} ↔ ${data.target ?? 'working tree'}`;
}

// A review as Markdown, to keep after finishing it or paste into a pull request, with its checks as the Checks card
// shows them, their agent text already escaped there, and its walkthrough: the open review's steps where their code is
// now, with the changes no step claims, or else the steps as written
export function reviewMarkdown(
  data: ReviewData,
  lines: (thread: Thread) => Span | undefined,
  checks: { summary: string; rows: { name: string; command?: string; status: string; note?: string; changed?: { label: string }[] }[] },
  walkthrough?: Placed,
): string {
  const out = [`# ${data.title || pairLabel(data)}`, ''];
  if (data.title) out.push(pairLabel(data), '');
  if (data.description) out.push(data.description, '');
  out.push(...walkthroughMarkdown(data.walkthrough, walkthrough, data.plan));
  if (checks.rows.length || data.unreadableChecks) {
    out.push(`## Checks · ${checks.summary}`, '');
    for (const r of checks.rows) {
      // Agent text goes in code spans, the one place GitHub turns no @mention, #issue or address into a link
      out.push(`- **${codeSpan(r.name)}**${r.command === undefined ? '' : ` ${codeSpan(r.command)}`} · ${r.status}`);
      if (r.changed) out.push(`  ${r.changed.map((c) => codeSpan(c.label)).join(', ')}`);
      if (r.note !== undefined) out.push(`  ${codeSpan(r.note)}`);
    }
    if (data.unreadableChecks) out.push(`- ${data.unreadableChecks === 1 ? '1 check' : `${data.unreadableChecks} checks`} in the review file can't be read`);
    out.push('');
  }
  for (const t of data.threads) {
    const span = lines(t);
    const at = span && (span.start === span.end ? `:${span.start}` : `:${span.start}-${span.end}`);
    const where = t.file ? `\`${t.file}${at ?? ''}\`${t.side === 'base' ? ' (old version)' : ''}` : 'General comment';
    out.push(`## ${where} · ${STATUS_LABELS[threadStatus(t)]}`, '');
    if (t.snippet !== undefined && t.file) {
      const ticks = fence(t.snippet);
      out.push(`${ticks}${path.posix.extname(t.file).slice(1)}`, t.snippet, ticks, '');
    }
    for (const c of t.comments) out.push(`**${authorName(c.author)}:**`, '', c.body, '');
  }
  return out.join('\n').trimEnd() + '\n';
}

// The open review's walkthrough: its steps where their code is now, the changes no step claims, and how the steps hold
// to the plan approved in its window, by step id, with the titles of the approved steps that are gone
export interface Placed {
  steps: Step[];
  uncovered: { file: string; lines: Span[] }[];
  plan?: { notBuilt: string[]; changed: string[]; added: string[]; dropped: string[] };
}

// The walkthrough's section of the Markdown, its agent text in code spans and code blocks, like the checks'; for a
// plan, with its phase and how the steps hold to it
function walkthroughMarkdown(written: ReviewData['walkthrough'], placed?: Placed, phase?: PlanPhase): string[] {
  if (!written) return [];
  if (written === 'unreadable') return ['## Walkthrough', '', "The walkthrough in the review file can't be read.", ''];
  const list = placed?.steps ?? written.steps;
  if (!list.length && !written.unreadable) return [];
  const facts = placed?.plan;
  const flags = (id: string) =>
    [facts?.notBuilt.includes(id) && 'Not built', facts?.changed.includes(id) && 'Changed since approved', facts?.added.includes(id) && 'Not in the approved plan']
      .filter(Boolean)
      .map((flag) => ` · ${flag}`)
      .join('');
  const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const inline = (text: string) => codeSpan(text.replace(/\s+/g, ' ').trim());
  // Text that is only whitespace is left out, as an empty code span would show as two backticks
  const has = (text?: string): text is string => !!text?.trim();
  const at = (file: string, s?: Span) => inline(s ? `${file}:${s.start}${s.end === s.start ? '' : `-${s.end}`}` : file);
  const head = phase ? `Plan · ${count(list.length, 'step')} · ${phase === 'approved' ? 'Approved' : 'Draft'}` : `Walkthrough · ${count(list.length, 'step')}`;
  const out = [`## ${head}`, ''];
  list.forEach((step, i) => {
    out.push(`### ${i + 1}${step.untitled || !has(step.title) ? '' : ` · ${inline(step.title)}`}${step.mechanical ? ' · Mechanical' : ''}${flags(step.id)}`, '');
    if (has(step.body)) {
      const ticks = fence(step.body);
      out.push(`${ticks}markdown`, step.body, ticks, '');
    }
    if (has(step.attention)) out.push(`Look closely: ${inline(step.attention)}`, '');
    for (const c of step.code) {
      const lines = c.startLine === undefined ? undefined : { start: c.startLine, end: c.endLine ?? c.startLine };
      out.push(`- ${at(c.file, lines)}${has(c.note) ? ` · ${inline(c.note)}` : ''}`);
    }
    if (step.unreadable) out.push(`- ${step.unreadable === 1 ? '1 entry' : `${step.unreadable} entries`} can't be read`);
    if (step.code.length || step.unreadable) out.push('');
  });
  if (written.unreadable) out.push(`${count(written.unreadable, 'step')} in the review file can't be read`, '');
  if (facts?.dropped.length) {
    out.push('### Dropped from the plan', '');
    for (const title of facts.dropped) out.push(`- ${has(title) ? inline(title) : 'Untitled step'}`);
    out.push('');
  }
  if (placed?.uncovered.length) {
    out.push('### Not in the walkthrough', '');
    for (const u of placed.uncovered) out.push(`- ${u.lines.length ? u.lines.map((s) => at(u.file, s)).join(', ') : at(u.file)}`);
    out.push('');
  }
  return out;
}

// More backticks than a text holds in a row, so it can't end the code block they put it in
export function fence(text: string, shortest = 3): string {
  return '`'.repeat(Math.max(shortest, ...(text.match(/`+/g) ?? []).map((run) => run.length + 1)));
}

// Text in an inline code span
export function codeSpan(text: string): string {
  const ticks = fence(text, 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${text}${pad}${ticks}`;
}

// Whether text has a character a terminal can act on, such as a carriage return, which presses Enter
export function hasControlCharacter(text: string): boolean {
  return /[\u0000-\u001f\u007f-\u009f]/.test(text);
}

// Text Prereview didn't write, such as a file name or git's error, with VS Code's [label](command:...) link syntax
// broken, so a notification shows it as text instead of a link that runs a command
export function unlinked(text: string): string {
  return text.replace(/\]\(/g, ']\u200b(');
}

// A path with the home folder shortened to ~
export function tildify(dir: string): string {
  const home = os.homedir();
  // git gives paths with forward slashes on Windows too
  const native = path.normalize(dir);
  return native.startsWith(home + path.sep) ? `~${native.slice(home.length)}` : dir;
}

export function reviewFileName(base: string, target: string | null): string {
  const slug = (s: string) => s.replace(/[^\w.-]+/g, '-');
  return `${slug(base)}...${slug(target ?? 'worktree')}.json`;
}

export async function reviewFilePath(root: string, base: string, target: string | null): Promise<string> {
  const name = reviewFileName(base, target);
  const dir = path.join(root, '.prereview');
  for (let n = 1; ; n++) {
    const filePath = path.join(dir, n === 1 ? name : name.replace(/\.json$/, `-${n}.json`));
    let text: string;
    try {
      text = await fs.readFile(filePath, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      return filePath;
    }
    // A file that can't be read may be this review mid-edit; starting a second one next to it would split the comments.
    const pair = readPair(text);
    if (!pair) throw new Error(`${path.basename(filePath)} can't be read. Fix or delete it, then start the review again.`);
    if (pair.base === base && pair.target === target) return filePath;
  }
}

// The base and target a review file compares, even when the rest of it is not valid JSON.
export function readPair(text: string): { base: string; target: string | null } | undefined {
  try {
    const raw = JSON.parse(text.replace(/^\uFEFF/, ''));
    return typeof raw?.base === 'string' ? { base: raw.base, target: typeof raw.target === 'string' ? raw.target : null } : undefined;
  } catch {
    const base = /"base"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(text)?.[1];
    const target = /"target"\s*:\s*(null|"(?:[^"\\]|\\.)*")/.exec(text)?.[1];
    if (!base || !target) return undefined;
    try {
      return { base: JSON.parse(base), target: JSON.parse(target) };
    } catch {
      return undefined;
    }
  }
}

export interface FileError {
  message: string;
  line?: number;
  column?: number;
}

export function fileError(e: Error, text: string): FileError {
  if (!(e instanceof SyntaxError)) return { message: e.message };
  const lines = text.slice(0, syntaxErrorAt(text)).split('\n');
  return { message: e.message, line: lines.length, column: lines[lines.length - 1].length + 1 };
}

const LITERAL = /-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?|true|false|null/y;

// Where a text stops being valid JSON; JSON.parse doesn't always say
function syntaxErrorAt(text: string): number {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const space = () => {
    while (/\s/.test(text[i] ?? '')) i++;
  };
  const expect = (c: string) => {
    space();
    if (text[i] !== c) throw i;
    i++;
  };
  const string = () => {
    expect('"');
    for (; text[i] !== '"'; i++) {
      if (i >= text.length || text.charCodeAt(i) < 0x20) throw i;
      if (text[i] === '\\') i++;
    }
    i++;
  };
  const list = (close: string, item: () => void) => {
    space();
    if (text[i] === close) return void i++;
    for (;;) {
      item();
      space();
      if (text[i] === close) return void i++;
      expect(',');
    }
  };
  const value = (): void => {
    space();
    if (text[i] === '{') {
      i++;
      return list('}', () => {
        string();
        expect(':');
        value();
      });
    }
    if (text[i] === '[') {
      i++;
      return list(']', value);
    }
    if (text[i] === '"') return string();
    LITERAL.lastIndex = i;
    if (!LITERAL.exec(text)) throw i;
    i = LITERAL.lastIndex;
  };
  try {
    value();
    space();
    return i < text.length ? i : text.length;
  } catch (at) {
    return at as number;
  }
}

export function describeFileError(error: FileError): string {
  if (error.line === undefined) return `can't be read (${error.message.replace(/^missing/, 'it is missing')})`;
  return `isn't valid JSON (line ${error.line}, column ${error.column})`;
}

export function parseReview(text: string, options?: ReadOptions): ReviewData {
  return new ReviewDocument(text, options).data;
}

export interface ReadOptions {
  // Absolute paths inside these folders become repository-relative, tried in order
  roots?: string[];
}

// Agents don't always use the documented key for a comment's text.
const BODY_KEYS = ['body', 'text', 'message', 'content'];

// A review file as read from disk. Edits change only the entries they touch, and everything Prereview
// doesn't understand, such as unknown fields or comments it can't read, is written back as it was.
export class ReviewDocument {
  readonly data: ReviewData;
  private readonly raw: any;
  private readonly threads = new Map<string, any>();
  private readonly comments = new Map<string, any>();
  // The id and repository-relative path Prereview read from each entry, written back so they stay stable
  private readonly read = new Map<object, { id: string; file?: string }>();
  // Each step's `code`, by its id, with where in it each entry Prereview read is
  private readonly entries = new Map<string, { code: unknown[]; at: number[] }>();
  private filledIds = false;

  constructor(text: string, options: ReadOptions = {}) {
    const raw = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (typeof raw?.base !== 'string') throw new Error('missing "base"');
    this.raw = raw;
    const threads: Thread[] = [];
    let unreadable = 0;
    for (const t of Array.isArray(raw.threads) ? raw.threads : []) {
      const entries: any[] = Array.isArray(t?.comments) ? t.comments : [];
      const bodies = entries.map(commentBody);
      const first = bodies.find((body) => body !== undefined);
      if (first === undefined) {
        unreadable++;
        continue;
      }
      const file = typeof t.file === 'string' && t.file ? repoPath(t.file, options.roots) : undefined;
      const startLine = file ? lineNumber(t.startLine) : undefined;
      let id = typeof t.id === 'string' && t.id ? t.id : hashId(`${file}:${startLine}:${first}`);
      if (this.threads.has(id)) id = `${id}-${threads.length}`;
      this.threads.set(id, t);
      this.read.set(t, { id, file });
      const comments: Comment[] = [];
      entries.forEach((c, i) => {
        const body = bodies[i];
        if (body === undefined) return;
        let commentId = typeof c.id === 'string' && c.id ? c.id : hashId(`${id}:${i}:${body}`);
        if (this.comments.has(commentKey(id, commentId))) commentId = `${commentId}-${i}`;
        this.comments.set(commentKey(id, commentId), c);
        this.read.set(c, { id: commentId });
        comments.push({
          id: commentId,
          author: typeof c.author === 'string' ? c.author : 'agent',
          body,
          createdAt: typeof c.createdAt === 'string' ? c.createdAt : undefined,
        });
      });
      const step = typeof t.step === 'string' && t.step ? t.step : typeof t.step === 'number' ? String(t.step) : undefined;
      threads.push({
        id,
        file,
        side: file && t.side === 'base' ? 'base' : undefined,
        startLine,
        endLine: startLine === undefined ? undefined : Math.max(lineNumber(t.endLine) ?? startLine, startLine),
        snippet: startLine !== undefined && typeof t.snippet === 'string' ? t.snippet : undefined,
        resolved: t.resolved === true,
        comments,
        ...(comments.length < entries.length ? { unreadable: entries.length - comments.length } : {}),
        ...(step !== undefined ? { step } : {}),
        ...(t.explain === true ? { explain: true } : {}),
        ...(typeof t.decision === 'string' && t.decision ? { decision: t.decision } : {}),
      });
    }
    const walkthrough = 'walkthrough' in raw ? this.readWalkthrough(raw.walkthrough, options.roots) : undefined;
    const checks = raw.checks === undefined ? undefined : readChecks(raw.checks);
    const rewrite = this.filledIds || !isDeepStrictEqual(raw.agentInstructions, instructionsFor(raw));
    this.data = {
      title: typeof raw.title === 'string' ? raw.title : '',
      description: typeof raw.description === 'string' ? raw.description : '',
      ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
      base: raw.base,
      target: typeof raw.target === 'string' ? raw.target : null,
      ...('plan' in raw ? { plan: raw.plan === 'approved' ? 'approved' : 'draft' } : {}),
      threads,
      ...(unreadable ? { unreadable } : {}),
      ...(walkthrough ? { walkthrough } : {}),
      ...(checks?.checks.length ? { checks: checks.checks } : {}),
      ...(checks?.unreadable ? { unreadableChecks: checks.unreadable } : {}),
      ...(rewrite ? { rewrite } : {}),
    };
  }

  // Steps that aren't objects and entries in another form are skipped and counted, and a malformed field of a step is
  // dropped, all left in the file as they are
  private readWalkthrough(w: any, roots?: string[]): Walkthrough | 'unreadable' {
    if (!w || typeof w !== 'object' || Array.isArray(w) || (w.steps !== undefined && !Array.isArray(w.steps))) return 'unreadable';
    const steps: Step[] = [];
    const ids = new Set<string>();
    // Ids the agent wrote stay with their steps, so a suffix for a duplicate never takes one
    const given = new Set((w.steps ?? []).map((s: any) => (typeof s?.id === 'string' || typeof s?.id === 'number' ? String(s.id) : '')));
    let unreadable = 0;
    for (const s of w.steps ?? []) {
      if (!s || typeof s !== 'object' || Array.isArray(s)) {
        unreadable++;
        continue;
      }
      const title = typeof s.title === 'string' && s.title ? s.title : `Step ${steps.length + 1}`;
      let id = typeof s.id === 'string' && s.id ? s.id : typeof s.id === 'number' ? String(s.id) : hashId(title);
      if (ids.has(id)) {
        let n = steps.length;
        while (ids.has(`${id}-${n}`) || given.has(`${id}-${n}`)) n++;
        id = `${id}-${n}`;
      }
      if (id !== String(s.id)) this.filledIds = true;
      ids.add(id);
      this.read.set(s, { id });
      const entries: unknown[] = Array.isArray(s.code) ? s.code : [];
      const refs = entries.map((e) => codeRef(e, roots));
      const code = refs.filter((c): c is CodeRef => !!c);
      this.entries.set(id, { code: entries, at: refs.flatMap((c, i) => (c ? [i] : [])) });
      const recorded = s.recorded === undefined ? undefined : codeRef(s.recorded, roots);
      steps.push({
        id,
        title,
        ...(title === s.title ? {} : { untitled: true }),
        body: typeof s.body === 'string' ? s.body : undefined,
        attention: typeof s.attention === 'string' ? s.attention : undefined,
        mechanical: s.mechanical === true || undefined,
        renames: s.renames && typeof s.renames === 'object' && !Array.isArray(s.renames) && Object.values(s.renames).every((v) => typeof v === 'string') ? s.renames : undefined,
        code,
        ...(code.length < entries.length ? { unreadable: entries.length - code.length } : {}),
        ...(recorded ? { recorded } : {}),
        ...(typeof s.answers === 'string' && s.answers ? { answers: s.answers } : {}),
        ...(s.flow !== undefined && s.flow !== null ? { flow: readFlow(s.flow, roots) } : {}),
        ...(s.table !== undefined && s.table !== null ? { table: readTable(s.table, roots) } : {}),
        ...(s.sequence !== undefined && s.sequence !== null ? { sequence: readSequence(s.sequence, roots) } : {}),
      });
    }
    const decisions = readDecisions(w.decisions, roots);
    return {
      steps,
      ...(unreadable ? { unreadable } : {}),
      ...(decisions.list.length ? { decisions: decisions.list } : {}),
      ...(decisions.unreadable ? { unreadableDecisions: decisions.unreadable } : {}),
    };
  }

  // Adds the empty walkthrough the walkthrough prompt asks the agent to fill in, unless the file has one
  addWalkthrough(): void {
    if (!('walkthrough' in this.raw)) this.raw.walkthrough = { steps: [] };
  }

  // Makes the review start from the agent's plan, a draft unless the file says otherwise, with an empty walkthrough
  // for the agent to write it in
  addPlan(): void {
    if (!('plan' in this.raw)) this.raw.plan = 'draft';
    this.addWalkthrough();
  }

  setPlan(phase: PlanPhase): void {
    this.raw.plan = phase;
  }

  addThread(location: Pick<Thread, 'file' | 'side' | 'startLine' | 'endLine' | 'snippet' | 'step' | 'explain' | 'decision'>, comment: Comment): string {
    const { file, side, startLine, endLine, snippet, step, explain, decision } = location;
    const id = newId();
    if (!Array.isArray(this.raw.threads)) this.raw.threads = [];
    this.raw.threads.push({ id, file, side, startLine, endLine, snippet, step, explain, decision, resolved: false, comments: [comment] });
    return id;
  }

  addComment(threadId: string, comment: Comment): void {
    const t = this.thread(threadId);
    if (!Array.isArray(t.comments)) t.comments = [];
    t.comments.push(comment);
  }

  // Puts back the comments of the reviewer in `before` that the file lacks, as when an agent writes back a copy it read
  // before they were there, and returns how many. The ones the file says were deleted stay away, and so does the approval
  // of a plan that is a draft again. A file that lacks one and differs in nothing else is left alone too, as that is how
  // a window with Prereview 0.1.4 deletes a comment.
  restore(before: ReviewData): number {
    // Another window started a new review in its place
    if (this.data.id !== undefined && this.data.id !== before.id) return 0;
    const deleted = new Set(Array.isArray(this.raw.deleted) ? this.raw.deleted : []);
    const known = new Set(before.threads.flatMap((t) => t.comments.map((c) => c.id)));
    const now = this.data.threads.flatMap((t) => t.comments);
    // An agent may have given a comment a new id
    const gone = (c: Comment) => !deleted.has(c.id) && !now.some((n) => n.id === c.id || (n.body === c.body && !known.has(n.id))) && !(c.body === PLAN_APPROVED && this.data.plan !== 'approved');
    const lost = new Set(before.threads.flatMap((t) => t.comments).filter((c) => c.author === REVIEWER && gone(c)));
    // The lines of threads move with the code, whoever writes the file
    const rest = ({ rewrite, threads, ...data }: ReviewData) =>
      JSON.stringify([
        data,
        threads
          .map(({ startLine, endLine, snippet, ...t }) => ({ ...t, comments: t.comments.filter((c) => !lost.has(c)) }))
          .filter((t) => t.comments.length),
      ]);
    if (!lost.size || (lost.size === 1 && rest(before) === rest(this.data))) return 0;
    if (!Array.isArray(this.raw.threads)) this.raw.threads = [];
    for (const { unreadable, ...t } of before.threads) {
      const comments = t.comments.filter((c) => lost.has(c));
      if (!comments.length) continue;
      if (this.threads.has(t.id)) for (const c of comments) this.addComment(t.id, c);
      else this.raw.threads.push({ ...t, comments: t.comments.filter(gone) });
    }
    return lost.size;
  }

  setResolved(threadId: string, resolved: boolean): void {
    this.thread(threadId).resolved = resolved;
  }

  editComment(threadId: string, commentId: string, body: string): void {
    const c = this.comment(threadId, commentId);
    if (typeof c.body !== 'string') for (const key of BODY_KEYS) delete c[key];
    c.body = body;
  }

  deleteComment(threadId: string, commentId: string): void {
    const t = this.thread(threadId);
    t.comments.splice(t.comments.indexOf(this.comment(threadId, commentId)), 1);
    this.comments.delete(commentKey(threadId, commentId));
    // So another window doesn't take it for one an agent dropped
    this.raw.deleted = [...(Array.isArray(this.raw.deleted) ? this.raw.deleted : []), commentId];
    if (t.comments.length) return;
    this.raw.threads.splice(this.raw.threads.indexOf(t), 1);
    this.threads.delete(threadId);
  }

  setLines(threadId: string, startLine: number, endLine: number): void {
    const t = this.thread(threadId);
    t.startLine = startLine;
    t.endLine = endLine;
  }

  setSnippet(threadId: string, snippet: string): void {
    this.thread(threadId).snippet = snippet;
  }

  // Puts a walkthrough entry with lines on these, in the form the agent wrote it in
  setEntryLines(stepId: string, entry: number, lines: Span): void {
    const { code, at } = this.entries.get(stepId)!;
    const e: any = code[at[entry]];
    if (typeof e === 'string') {
      code[at[entry]] = e.replace(/:\d+(-\d+)?$/, (_, end) => (end || lines.end !== lines.start ? `:${lines.start}-${lines.end}` : `:${lines.start}`));
      return;
    }
    e.startLine = lines.start;
    if (e.endLine !== undefined || lines.end !== lines.start) e.endLine = lines.end;
  }

  toString(): string {
    const { agentInstructions, title, description, base, target, plan, threads, walkthrough, ...rest } = this.raw;
    const out = {
      agentInstructions: instructionsFor(this.raw),
      title: typeof title === 'string' ? title : '',
      description: typeof description === 'string' ? description : '',
      base,
      target: typeof target === 'string' ? target : null,
      ...('plan' in this.raw ? { plan } : {}),
      threads: Array.isArray(threads) ? threads.map((t: any) => this.written(t)) : (threads ?? []),
      ...('walkthrough' in this.raw ? { walkthrough: Array.isArray(walkthrough?.steps) ? { ...walkthrough, steps: walkthrough.steps.map((s: any) => this.writtenStep(s)) } : walkthrough } : {}),
      ...rest,
    };
    return JSON.stringify(out, null, 2) + '\n';
  }

  private writtenStep(s: any): any {
    const read = this.read.get(s);
    if (!read) return s;
    const { id, ...rest } = s;
    return { id: read.id, ...rest };
  }

  private written(t: any): any {
    const read = this.read.get(t);
    if (!read) return t;
    const { id, ...rest } = t;
    const out = { id: read.id, ...rest };
    if (read.file !== undefined) out.file = read.file;
    if (Array.isArray(t.comments)) out.comments = t.comments.map((c: any) => this.writtenComment(c));
    return out;
  }

  private writtenComment(c: any): any {
    const read = this.read.get(c);
    if (!read) return c;
    const { id, ...rest } = c;
    if (typeof rest.body !== 'string') {
      const key = BODY_KEYS.find((k) => typeof rest[k] === 'string')!;
      rest.body = rest[key];
      delete rest[key];
    }
    return { id: read.id, ...rest };
  }

  private thread(id: string): any {
    const t = this.threads.get(id);
    if (!t) throw new Error('This thread is no longer in the review file.');
    return t;
  }

  private comment(threadId: string, commentId: string): any {
    const c = this.comments.get(commentKey(threadId, commentId));
    if (!c) throw new Error('This comment is no longer in the review file.');
    return c;
  }
}

// Whether a file last read as `before` still holds that review, and not a new one another window started in its place
export function isSameReview(before: ReviewData, now: ReviewData): boolean {
  return !before.title || before.title === now.title || before.threads.some((t) => now.threads.some((n) => n.id === t.id));
}

export function commentKey(threadId: string, commentId: string): string {
  return `${threadId}\n${commentId}`;
}

// The instructions Prereview writes into a file: with a `walkthrough` key, also how to write and keep it, and with a
// `plan` key, also how to plan the change in it
function instructionsFor(raw: any): string[] {
  if ('plan' in raw) return PLAN_AGENT_INSTRUCTIONS;
  return 'walkthrough' in raw ? WALKTHROUGH_AGENT_INSTRUCTIONS : AGENT_INSTRUCTIONS;
}

const RESULTS = new Map<string, CheckResult>([
  ...['passed', 'pass', 'passing', 'success', 'ok'].map((r): [string, CheckResult] => [r, 'passed']),
  ...['failed', 'fail', 'failing', 'failure', 'error'].map((r): [string, CheckResult] => [r, 'failed']),
  ...['not run', 'not-run', 'not_run', 'skip', 'skipped'].map((r): [string, CheckResult] => [r, 'not run']),
]);

const UNAPPLIED = ['cwd', 'workdir', 'dir', 'env', 'shell'];

// The entries of `checks`, read under the names agents also use. An entry with neither command nor name, without a
// result Prereview knows, or repeating an earlier entry's command, or name without one, can't be read.
function readChecks(raw: unknown): { checks: Check[]; unreadable: number } {
  if (!Array.isArray(raw)) return { checks: [], unreadable: 1 };
  const checks: Check[] = [];
  const keys = new Set<string>();
  for (const c of raw) {
    const text = (...names: string[]) => names.map((n) => c?.[n]).find((v): v is string => typeof v === 'string' && v.trim() !== '');
    const command = text('command');
    const name = text('name', 'description') ?? command;
    const result = RESULTS.get(text('result', 'status')?.trim().toLowerCase() ?? '');
    // A command of another type isn't read as a manual check; null or a blank one means there is none
    if (!name || !result || (c?.command != null && typeof c.command !== 'string')) continue;
    const unapplied = UNAPPLIED.filter((key) => c[key] !== undefined);
    const lcov = text('coverage');
    const coverage = lcov && repoPath(lcov);
    const check: Check = { name, command, result, note: text('note', 'reason'), ranAt: text('ranAt'), ...(unapplied.length ? { unapplied } : {}), ...(coverage ? { coverage } : {}) };
    if (keys.has(checkKey(check))) continue;
    keys.add(checkKey(check));
    checks.push(check);
  }
  return { checks, unreadable: raw.length - checks.length };
}

// What identifies a reported check: its command, or the name of one without
export function checkKey(check: Check): string {
  return check.command !== undefined ? `command:${check.command}` : `name:${check.name}`;
}

// An entry of a step's `code`: "path", "path:n", "path:start-end" or {file, startLine?, endLine?, note?, values?}.
// Anything else can't be read, also an entry that would otherwise claim the whole file by accident, such as one with
// `lines`. A value that isn't text is kept as its JSON.
function codeRef(entry: unknown, roots?: string[]): CodeRef | undefined {
  let file: unknown;
  let start: unknown;
  let end: unknown;
  let note: unknown;
  let values: unknown;
  if (typeof entry === 'string') {
    const m = /^(.+?)(?::(\d+)(?:-(\d+))?)?$/.exec(entry);
    if (!m) return undefined;
    [file, start, end] = [m[1], m[2], m[3]];
  } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const e = entry as Record<string, unknown>;
    [file, start, end, note, values] = [e.file, e.startLine, e.endLine, e.note, e.values];
    if (start === undefined && Object.keys(e).some((k) => !['file', 'startLine', 'endLine', 'note', 'values'].includes(k))) return undefined;
  } else {
    return undefined;
  }
  // A colon left in the path, past a drive letter, is a line in another form, such as path:L12
  if (typeof file !== 'string' || !file || file.replace(/^[A-Za-z]:[\\/]/, '').includes(':')) return undefined;
  const rawStart = entryLine(start);
  const rawEnd = end === undefined ? rawStart : entryLine(end);
  if ((start !== undefined && rawStart === undefined) || (end !== undefined && (start === undefined || rawEnd === undefined))) return undefined;
  if (rawStart !== undefined && rawEnd! < rawStart) return undefined;
  // Line 0, copied from a hunk header like +0,0, is read as 1
  const startLine = rawStart === undefined ? undefined : Math.max(rawStart, 1);
  const endLine = rawEnd === undefined ? undefined : Math.max(rawEnd, 1);
  const repoFile = repoPath(file, roots);
  if (!repoFile) return undefined;
  const held = Object.entries(objectOf(values) ?? {}).map(([name, value]) => [name, typeof value === 'string' ? value : JSON.stringify(value)]);
  return { file: repoFile, startLine, endLine, note: typeof note === 'string' && note ? note : undefined, ...(held.length ? { values: Object.fromEntries(held) } : {}) };
}

// A step's flow: boxes and arrows `from` one box `to` another, either marked `"added": true` or `"removed": true` when
// only the code after or before the change has it, and the cases that go through it. An arrow in another form or to a
// box that isn't there is skipped and counted.
function readFlow(raw: unknown, roots?: string[]): Flow | 'unreadable' {
  const { nodes, edges, cases } = objectOf(raw) ?? {};
  if (!Array.isArray(nodes) || (edges !== undefined && !Array.isArray(edges))) return 'unreadable';
  const read = readBoxes(nodes, roots);
  const flow: Flow = { nodes: read.boxes, edges: [] };
  let unreadable = read.unreadable;
  for (const e of edges ?? []) {
    const edge = objectOf(e) ?? {};
    const [from, to] = [nameOf(edge.from), nameOf(edge.to)];
    if (![from, to].every((id) => flow.nodes.some((n) => n.id === id))) {
      unreadable++;
      continue;
    }
    const label = nameOf(edge.label);
    const change = flowChange(edge);
    flow.edges.push({ from: from!, to: to!, ...(label !== undefined ? { label } : {}), ...(change ? { change } : {}) });
  }
  const followed = readCases(cases, 'nodes', (value) => flow.nodes.find((n) => n.id === nameOf(value))?.id);
  unreadable += followed.unreadable;
  if (followed.cases.length) flow.cases = followed.cases.map(({ label, items }) => ({ label, nodes: items }));
  return unreadable ? { ...flow, unreadable } : flow;
}

// A step's sequence: participants in the form of a flow's boxes, and the messages between them in order, each `from`
// one participant `to` another with an optional `label`, `code` and `"event": true`, and the cases that go through
// it. A message in another form or with a participant that isn't there is skipped and counted, and one whose code
// can't be read is counted and kept without it.
function readSequence(raw: unknown, roots?: string[]): Sequence | 'unreadable' {
  const { participants, messages, cases } = objectOf(raw) ?? {};
  if (!Array.isArray(participants) || (messages !== undefined && !Array.isArray(messages))) return 'unreadable';
  const read = readBoxes(participants, roots);
  const sequence: Sequence = { participants: read.boxes, messages: [] };
  let unreadable = read.unreadable;
  // The number each message the agent wrote has among those kept, by its own number from 1
  const kept: (number | undefined)[] = [];
  for (const m of messages ?? []) {
    const message = objectOf(m) ?? {};
    const [from, to] = [nameOf(message.from), nameOf(message.to)];
    if (![from, to].every((id) => sequence.participants.some((p) => p.id === id))) {
      kept.push(undefined);
      unreadable++;
      continue;
    }
    const label = nameOf(message.label);
    const code = message.code === undefined ? undefined : codeRef(message.code, roots);
    if (message.code !== undefined && !code) unreadable++;
    sequence.messages.push({ from: from!, to: to!, ...(label !== undefined ? { label } : {}), ...(code ? { code } : {}), ...(message.event === true ? { event: true } : {}) });
    kept.push(sequence.messages.length);
  }
  const followed = readCases(cases, 'messages', (value) => {
    const n = entryLine(value);
    return n === undefined ? undefined : kept[n - 1];
  });
  unreadable += followed.unreadable;
  if (followed.cases.length) sequence.cases = followed.cases.map(({ label, items }) => ({ label, messages: items }));
  return unreadable ? { ...sequence, unreadable } : sequence;
}

// The boxes of a flow or the participants of a sequence: each with an `id` or a `label` and, unless it isn't code,
// `code` in an entry's form. One in another form or with an id another one has is skipped and counted, and one whose
// code can't be read is counted and kept without it.
function readBoxes(list: unknown[], roots?: string[]): { boxes: FlowNode[]; unreadable: number } {
  const boxes: FlowNode[] = [];
  let unreadable = 0;
  for (const b of list) {
    const box = objectOf(b) ?? {};
    const id = nameOf(box.id) ?? nameOf(box.label);
    if (id === undefined || boxes.some((other) => other.id === id)) {
      unreadable++;
      continue;
    }
    const code = box.code === undefined ? undefined : codeRef(box.code, roots);
    if (box.code !== undefined && !code) unreadable++;
    const change = flowChange(box);
    boxes.push({ id, label: nameOf(box.label) ?? id, ...(code ? { code } : {}), ...(change ? { change } : {}) });
  }
  return { boxes, unreadable };
}

// A box or arrow marked "added": true or "removed": true
function flowChange(raw: Record<string, unknown>): FlowChange | undefined {
  return raw.added === true ? 'added' : raw.removed === true ? 'removed' : undefined;
}

// The cases that go through a flow or sequence: each a `label` and, under `key`, the boxes or messages it goes through
// in order, which `item` finds. A case in another form is skipped and counted, and so is each box or message of a case
// that isn't there.
function readCases<T>(raw: unknown, key: string, item: (value: unknown) => T | undefined): { cases: { label: string; items: T[] }[]; unreadable: number } {
  if (raw === undefined || raw === null) return { cases: [], unreadable: 0 };
  if (!Array.isArray(raw)) return { cases: [], unreadable: 1 };
  const cases: { label: string; items: T[] }[] = [];
  let unreadable = 0;
  for (const c of raw) {
    const label = nameOf(objectOf(c)?.label);
    const list = objectOf(c)?.[key];
    if (label === undefined || !Array.isArray(list)) {
      unreadable++;
      continue;
    }
    const items = list.map(item);
    const found = items.filter((i): i is T => i !== undefined);
    unreadable += items.length - found.length;
    if (found.length) cases.push({ label, items: found });
  }
  return { cases, unreadable };
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

// The walkthrough's decisions: each with an `id` or a `title`, at least one option, and optional `body` and `code` in an
// entry's form. One in another form or with an id another one has is skipped and counted, and so is a whole list in
// another form; one whose code can't be read is kept without it.
function readDecisions(raw: unknown, roots?: string[]): { list: Decision[]; unreadable: number } {
  if (raw === undefined || raw === null) return { list: [], unreadable: 0 };
  if (!Array.isArray(raw)) return { list: [], unreadable: 1 };
  const list: Decision[] = [];
  for (const d of raw) {
    const { id, title, body, code, options } = objectOf(d) ?? {};
    const name = nameOf(id) ?? nameOf(title);
    const chosen = Array.isArray(options) ? options.filter((o): o is string => typeof o === 'string' && !!o.trim()) : [];
    if (name === undefined || !chosen.length || list.some((other) => other.id === name)) continue;
    const ref = code === undefined || code === null ? undefined : codeRef(code, roots);
    list.push({
      id: name,
      title: nameOf(title) ?? name,
      options: chosen,
      ...(typeof body === 'string' && body.trim() ? { body } : {}),
      ...(ref ? { code: ref } : {}),
    });
  }
  return { list, unreadable: raw.length - list.length };
}

const VERDICTS: Verdict[] = ['better', 'same', 'worse'];

// A step's table: `rows` under optional `columns`, each a list of cells or `cells` with a `verdict`, the `test` that
// pins the case and a `note`. A row in another form is skipped and counted, and so is a cell that isn't text or a
// number, which shows empty, and a verdict or test that can't be read. A cell that is only "path:n" or
// "path:start-end" links to it.
function readTable(raw: unknown, roots?: string[]): Table | 'unreadable' {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'unreadable';
  const { columns, rows } = raw as Record<string, unknown>;
  if (!Array.isArray(rows) || (columns !== undefined && !Array.isArray(columns))) return 'unreadable';
  let unreadable = 0;
  const textOf = (value: unknown) => {
    const text = cellText(value);
    if (text === undefined) unreadable++;
    return text ?? '';
  };
  const table: Table = { columns: (columns ?? []).map(textOf), rows: [] };
  for (const row of rows) {
    const { cells, verdict, test, note } = Array.isArray(row) ? { cells: row } : (objectOf(row) ?? {});
    if (!Array.isArray(cells)) {
      unreadable++;
      continue;
    }
    const judged = VERDICTS.find((v) => v === verdict);
    const pinned = test === undefined || test === null ? undefined : codeRef(test, roots);
    if (verdict !== undefined && verdict !== null && !judged) unreadable++;
    if (test !== undefined && test !== null && !pinned) unreadable++;
    table.rows.push({
      cells: cells.map((value) => {
        const text = textOf(value);
        const code = /^\S+:\d+(-\d+)?$/.test(text.trim()) ? codeRef(text.trim(), roots) : undefined;
        return code ? { text, code } : { text };
      }),
      ...(judged ? { verdict: judged } : {}),
      ...(pinned ? { test: pinned } : {}),
      ...(typeof note === 'string' && note.trim() ? { note } : {}),
    });
  }
  return unreadable ? { ...table, unreadable } : table;
}

// An id, label or name an agent wrote as text or a number
function nameOf(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim() ? value : undefined;
}

// A table cell's text: any text, a number or true or false, and nothing for null
function cellText(value: unknown): string | undefined {
  if (value === null) return '';
  return typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined;
}

// A line number as an agent writes it
function entryLine(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

function commentBody(c: any): string | undefined {
  if (!c || typeof c !== 'object') return undefined;
  const key = BODY_KEYS.find((k) => typeof c[k] === 'string');
  return key && c[key];
}

function lineNumber(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

// Whether a path is this folder or in it
export function isInside(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function repoPath(file: string, roots: string[] = []): string | undefined {
  if (path.isAbsolute(file) || path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) {
    for (const root of roots) {
      const rel = path.relative(root, file);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
    }
    return undefined;
  }
  const normal = path.posix.normalize(file.replace(/\\/g, '/'));
  if (/^\.\.?(\/|$)/.test(normal)) return undefined;
  return normal;
}

export function serializeReview(data: ReviewData): string {
  const { id, title, description, base, target } = data;
  const threads = data.threads.map(({ id, file, side, startLine, endLine, snippet, resolved, comments }) => ({
    id,
    file,
    side,
    startLine,
    endLine,
    snippet,
    resolved,
    comments: comments.map(({ id, author, body, createdAt }) => ({ id, author, body, createdAt })),
  }));
  return JSON.stringify({ agentInstructions: AGENT_INSTRUCTIONS, title, description, base, target, threads, id }, null, 2) + '\n';
}

export function newId(): string {
  return hashId(`${Date.now()}:${Math.random()}`);
}

// A comment of the reviewer's, written now
export function newComment(body: string) {
  return { id: newId(), author: REVIEWER, body, createdAt: new Date().toISOString() };
}

function hashId(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 8);
}

export interface Span {
  start: number;
  end: number;
}

// Lines around a thread used to tell identical copies of its code apart
const CONTEXT = 3;

export function matchesAt(lines: string[], start: number, text: string[]): boolean {
  return text.every((l, k) => lines[start - 1 + k]?.trimEnd() === l.trimEnd());
}

function occurrences(lines: string[], text: string[]): number[] {
  const starts: number[] = [];
  for (let s = 1; s + text.length - 1 <= lines.length; s++) if (matchesAt(lines, s, text)) starts.push(s);
  return starts;
}

// Finds a snippet when there is no earlier version of the file to follow it from: on its own line if it is still
// there, else the nearest copy. Several copies elsewhere make the result ambiguous.
export function locate(lines: string[], snippet: string, startLine: number): (Span & { ambiguous: boolean }) | undefined {
  const text = snippet.split('\n');
  const span = (s: number) => ({ start: s, end: s + text.length - 1 });
  if (matchesAt(lines, startLine, text)) return { ...span(startLine), ambiguous: false };
  const found = occurrences(lines, text);
  if (!found.length) return undefined;
  const nearest = found.reduce((best, s) => (Math.abs(s - startLine) < Math.abs(best - startLine) ? s : best));
  return { ...span(nearest), ambiguous: found.length > 1 };
}

// Beyond this many inserted and deleted lines between two versions, lines are no longer matched one by one
const DIFF_LIMIT = 1000;

// Which line of `after` each line of `before` is, for the lines that are unchanged, or -1. Lines are matched
// with Myers' diff on the part between the versions' common start and end; a part that changed too much to
// match within the limit counts as changed.
export function lineMap(before: string[], after: string[]): Int32Array {
  const n = before.length;
  const m = after.length;
  const map = new Int32Array(n).fill(-1);
  let top = 0;
  while (top < n && top < m && before[top] === after[top]) map[top] = top++;
  let bottom = 0;
  while (bottom < n - top && bottom < m - top && before[n - 1 - bottom] === after[m - 1 - bottom]) {
    map[n - 1 - bottom] = m - 1 - bottom;
    bottom++;
  }
  for (const [i, j] of diff(before.slice(top, n - bottom), after.slice(top, m - bottom)) ?? []) map[top + i] = top + j;
  return map;
}

// The pairs of equal lines in a shortest edit from `a` to `b`, or undefined past the limit
function diff(a: string[], b: string[]): [number, number][] | undefined {
  const n = a.length;
  const m = b.length;
  const offset = n + m + 1;
  const v = new Int32Array(2 * offset + 1);
  // v after each round d, for diagonals -d..d, to walk the edit back
  const trace: Int32Array[] = [];
  let rounds = -1;
  search: for (let d = 0; d <= Math.min(n + m, DIFF_LIMIT); d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        trace.push(v.slice(offset - d, offset + d + 1));
        rounds = d;
        break search;
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
  }
  if (rounds < 0) return undefined;
  const pairs: [number, number][] = [];
  let x = n;
  let y = m;
  for (let d = rounds; d > 0; d--) {
    const previous = (k: number) => trace[d - 1][k + d - 1];
    const k = x - y;
    const down = k === -d || (k !== d && previous(k - 1) < previous(k + 1));
    const from = down ? k + 1 : k - 1;
    const startX = down ? previous(from) : previous(from) + 1;
    while (x > startX && y > startX - k) pairs.push([--x, --y]);
    x = previous(from);
    y = x - from;
  }
  while (x > 0 && y > 0) pairs.push([--x, --y]);
  return pairs.reverse();
}

// Moves a span of lines from one version of a file to the next. Its lines, if unchanged, are found by diffing
// the two versions, so identical lines elsewhere can't be mistaken for them. If they changed, the span stays
// where its code was, after the last unchanged line above it, and is `lost`, unless the same lines were moved
// elsewhere: a copy among the new lines that is the only one, or the one whose neighbours match best.
export function follow(before: string[], after: string[], span: Span, snippet?: string[]): Span & { lost: boolean } {
  const map = lineMap(before, after);
  const first = span.start - 1;
  const last = Math.min(span.end, before.length) - 1;
  const lines = Array.from({ length: Math.max(last - first + 1, 0) }, (_, i) => map[first + i]);
  if (lines.length && lines.every((j, i) => j >= 0 && (i === 0 || j === lines[i - 1] + 1))) {
    return { start: lines[0] + 1, end: lines[lines.length - 1] + 1, lost: false };
  }
  const added = new Uint8Array(after.length).fill(1);
  for (const j of map) if (j >= 0) added[j] = 0;
  const above = before.slice(Math.max(0, first - CONTEXT), first);
  const below = before.slice(last + 1, last + 1 + CONTEXT);
  const neighbours = (start: number, length: number) =>
    above.filter((l, i) => after[start - 1 - above.length + i] === l).length +
    below.filter((l, i) => after[start - 1 + length + i] === l).length;
  const moved = (text: string[]) => {
    if (!text.length) return undefined;
    const scored = occurrences(after, text)
      .filter((start) => added.subarray(start - 1, start - 1 + text.length).every(Boolean))
      .map((start) => ({ start, score: neighbours(start, text.length) }))
      .sort((a, b) => b.score - a.score);
    const [best, next] = scored;
    if (!best || (next && (best.score < 2 || best.score === next.score))) return undefined;
    return { start: best.start, end: best.start + text.length - 1, lost: false };
  };
  const found = moved(before.slice(first, last + 1)) ?? (snippet ? moved(snippet) : undefined);
  if (found) return found;
  let prior = first - 1;
  while (prior >= 0 && map[prior] < 0) prior--;
  const start = Math.min(map[first] >= 0 ? map[first] : prior >= 0 ? map[prior] + 1 : 0, Math.max(after.length - 1, 0)) + 1;
  const end = last >= first && map[last] >= map[first] && map[first] >= 0 ? map[last] + 1 : start + span.end - span.start;
  return { start, end: Math.min(end, Math.max(after.length, 1)), lost: true };
}

// Carries a walkthrough entry's lines from one version of a file to the next: from the first to the last of its lines
// still there, with whatever was inserted between them, but not lines added just outside it. Lines it lost at its edges
// are taken in again, as many as there were. If none are left, it goes where they were and is `lost`. `changed` says
// whether the code under it changed.
export function stretch(before: string[], after: string[], span: Span, map = lineMap(before, after)): Span & { lost: boolean; changed: boolean } {
  const first = span.start - 1;
  // Lines past the end held no code, so none of it changed
  if (first >= before.length) return { ...span, lost: false, changed: false };
  const last = Math.min(span.end, before.length) - 1;
  let above = first - 1;
  while (above >= 0 && map[above] < 0) above--;
  let below = last + 1;
  while (below < before.length && map[below] < 0) below++;
  // The lines it can be on, between the nearest lines still there outside it
  const floor = above >= 0 ? map[above] + 1 : 0;
  const ceiling = below < before.length ? map[below] - 1 : after.length - 1;
  const kept: number[] = [];
  for (let i = first; i <= last; i++) if (map[i] >= 0) kept.push(i);
  if (kept.length) {
    const top = kept[0];
    const bottom = kept[kept.length - 1];
    const changed = kept.length !== last - first + 1 || kept.some((i, k) => k > 0 && map[i] !== map[kept[k - 1]] + 1);
    const start = Math.max(map[top] - (top - first), floor);
    const end = Math.min(map[bottom] + (last - bottom), ceiling);
    return { start: start + 1, end: end + 1, lost: false, changed };
  }
  const start = Math.min(floor + 1, Math.max(after.length, 1));
  // Up to the line above the first one still there below it, as long as the entry was
  const end = Math.min(start + span.end - span.start, ceiling + 1);
  return { start, end: Math.max(start, end), lost: true, changed: true };
}
