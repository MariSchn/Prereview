import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import { existsSync } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ChangedFile, changedFiles, checkDefinitions, git as runGit, gitDirOptions, hasAttrSource, hashObjects, manifestChanges, mergeBase, revParse, show, worktrees } from './git';
import { Check, CheckResult, ReviewData, checkKey, codeSpan, tildify } from './model';
import { Review, checkApprovalsKey, checkReportsKey, checkRunsKey } from './review';
import { ReviewEntry } from './reviewsView';

// The stamp of a report that was already there when Prereview started, so it may be about code that changed since
const BEFORE_START = 'before start';
const TASK_TYPE = 'prereview';
const MAX_COMMAND = 500;
// Agent text other than commands, in the approval dialog
const MAX_TEXT = 200;
// How much agent text the approval dialog shows, so that it fits a laptop screen and Run, its default button, is
// never pressed on text that is off screen
const DIALOG_BUDGET = 1200;
const DIALOG_COMMANDS = 10;
const DIALOG_CONFIG_FILES = 10;
const DELETED = 'deleted';

type Pair = Pick<ReviewData, 'base' | 'target'>;

// The code a review's checks run on: the merge-base, and the path, mode and content of every changed file on disk,
// with the base paths that are gone, as one version, and the checkout it is in, if any
export interface CodeState {
  version: string;
  merged: string;
  dir?: string;
  files: ChangedFile[];
  // The blob id of each changed file, or 'deleted'
  ids: Map<string, string>;
}

// Taken without a `Review`, so reports in any review can be stamped. In a checkout, git reads attributes from the base
// and its git dir from the repository's record, so whoever writes to the checkout can't make these calls run a program.
export async function codeState(root: string, data: Pair, git: number[]): Promise<CodeState> {
  const { base, target } = data;
  const sha = target ? await revParse(root, target) : undefined;
  const found = target ? (await worktrees(root)).get(target) : root;
  // A branch checked out in the repository's own checkout is reviewed as its commits, as a `Review` does
  const dir = target && found !== undefined && !path.relative(found, root) ? undefined : found;
  const merged = await mergeBase(root, base, sha ?? 'HEAD');
  const global = [...(hasAttrSource(git) ? [`--attr-source=${merged}`] : []), ...(dir ? await gitDirOptions(root, dir) : [])];
  const files = await changedFiles(root, merged, { ref: dir ? undefined : sha, dir }, global);
  const present = files.filter((f) => f.status !== 'D');
  const hashed = dir ? await hashObjects(dir, present.map((f) => f.path), false, global) : present.map((f) => f.blob);
  const ids = new Map(files.map((f): [string, string] => [f.path, DELETED]));
  present.forEach((f, i) => ids.set(f.path, hashed[i] ?? ''));
  // Not git's rename pairing, which changes when a file is staged
  const gone = files.flatMap((f) => (f.status === 'D' ? [f.path] : f.status === 'R' ? [f.oldPath] : []));
  const entries = present.map((f) => [f.path, f.mode ?? '', ids.get(f.path)!]).sort((a, b) => a[0].localeCompare(b[0]));
  const version = createHash('sha1').update(JSON.stringify([merged, entries, gone.sort()])).digest('hex');
  return { version, merged, dir, files, ids };
}

export async function codeVersion(root: string, data: Pair, git: number[]): Promise<string> {
  return (await codeState(root, data, git)).version;
}

export type CheckTone = 'failing' | 'passed' | 'reported' | 'notRun' | 'outdated' | 'pending';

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

// A reported check as the Checks card shows it, given the version of the code it was first seen on and the version now.
// Only a run of Prereview's own counts as passed, so a reported pass counts as reported.
export function checkRow(check: Check, stamp: string | undefined, current: string | undefined): CheckRow {
  const row = (tone: CheckTone, status: string): CheckRow => ({
    key: checkKey(check),
    name: shortName(agentText(check.name)),
    command: check.command === undefined ? undefined : agentText(check.command),
    tone,
    status: check.command === undefined && tone !== 'notRun' ? `By hand · ${status[0].toLowerCase()}${status.slice(1)}` : status,
    note: check.note === undefined ? undefined : agentText(check.note),
  });
  // A check nobody ran claims nothing about the code, so it is never out of date
  if (check.result === 'not run') return row('notRun', check.command === undefined ? 'Not tried' : 'Not run here');
  if (stamp === BEFORE_START) return row('outdated', `Reported ${check.result} before Prereview started`);
  if (stamp === undefined || current === undefined) return row('pending', `Pending · reported ${check.result} by the agent`);
  if (stamp !== current) return row('outdated', `Out of date · reported ${check.result} by the agent`);
  return row(check.result === 'failed' ? 'failing' : 'reported', `Reported ${check.result} by the agent`);
}

// A command you ran that the agent no longer reports, so a failing check can't vanish by being dropped
export function unreportedRow(command: string): CheckRow {
  return { key: `command:${command}`, name: shortName(agentText(command)), command: agentText(command), tone: 'pending', status: 'Not reported by the agent' };
}

export type RunOutcome = 'passed' | 'failed' | 'couldntRun' | 'noResult' | 'changed';

// A run of a check by the reviewer, as kept per review
export interface Run {
  outcome: RunOutcome | 'running';
  start: number;
  duration?: number;
  exitCode?: number;
  // Why a run has no result or couldn't run
  detail?: string;
  // The code version before and after it
  before?: string;
  after?: string;
  changed?: string[];
  // The process id of the shell, which finds its terminal, and the window session it is from, as the OS reuses ids
  pid?: number;
  session?: string;
  // Whether the checkout had unsaved edits, which the run didn't include
  unsaved?: boolean;
  // While it runs, the run before it, which counts until it ends
  previous?: Run;
}

// What is happening to a check now: waiting in the queue or running, stopped because its approval no longer held, or
// running in VS Code without Prereview having started it
export type Activity = 'queued' | 'running' | 'approval' | 'elsewhere';

// The run a row counts: the latest, or while one goes on, the one before it
export function countedRun(run: Run | undefined, activity?: Activity): Run | undefined {
  return run?.outcome === 'running' && (activity === 'running' || activity === 'elsewhere') ? run.previous : run;
}

// A row with the reviewer's latest run of its command. The header counts your run if it passed or failed on this code,
// else the agent's report, else a result on older code as out of date. A run in progress changes nothing until it ends.
export function withRun(row: CheckRow, reported: CheckResult | undefined, run: Run | undefined, current: string | undefined, activity?: Activity): CheckRow {
  const out: CheckRow = { ...row };
  // A stopped run's terminal is closed
  if (run) out.output = run.pid !== undefined && run.detail !== 'stopped';
  const last = countedRun(run, activity);
  if (last) {
    const fresh = current !== undefined && (last.after ?? last.before) === current;
    if (last.outcome === 'passed' || last.outcome === 'failed') {
      const differs = reported && reported !== 'not run' && reported !== last.outcome ? ` · agent reported ${reported}` : '';
      if (fresh) {
        out.tone = last.outcome === 'passed' ? 'passed' : 'failing';
        const exit = last.outcome === 'failed' ? ` · exit ${last.exitCode}` : '';
        out.status = `${last.outcome === 'passed' ? 'Your run · on this code' : 'Your run failed on this code'}${exit}${duration(last.duration)}${differs}${unsaved(last)}`;
      } else if (current !== undefined && (row.tone === 'outdated' || row.tone === 'pending')) {
        out.tone = 'outdated';
        out.status = `Out of date · your run ${last.outcome}`;
      }
    } else if (last.outcome === 'running') {
      out.look = 'neutral';
      out.status = 'No result · the window reloaded during the run';
    } else if (fresh) {
      out.look = 'neutral';
      out.status = runStatus(last);
      if (last.outcome === 'changed') out.changed = last.changed?.map((file) => ({ file, label: agentText(file) }));
    }
  }
  if (activity === 'queued' || activity === 'running') {
    out.look = 'running';
    out.status = activity === 'queued' ? 'Queued' : 'Running';
    out.started = activity === 'running' && run?.outcome === 'running' ? run.start : undefined;
    out.stop = true;
  } else if (activity === 'elsewhere') {
    out.look = 'running';
    out.status = 'Already running in VS Code';
  } else if (activity === 'approval') {
    out.look = 'neutral';
    out.status = 'Needs approval again';
  }
  if (row.command !== undefined && activity !== 'queued' && activity !== 'running' && activity !== 'elsewhere') out.run = run ? 'Run again' : 'Run';
  return out;
}

function runStatus(run: Run): string {
  if (run.outcome === 'couldntRun') return `Couldn't run · exit ${run.exitCode}: ${run.detail}`;
  if (run.outcome === 'changed') return `Files changed during the run${unsaved(run)}`;
  return `No result · ${run.detail}`;
}

function unsaved(run: Run): string {
  return run.unsaved ? " · unsaved edits weren't included" : '';
}

function duration(ms: number | undefined): string {
  if (ms === undefined) return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? ` · ${s} s` : ` · ${Math.floor(s / 60)} min ${s % 60} s`;
}

const SUMMARY: [CheckTone, string][] = [
  ['failing', 'failing'],
  ['passed', 'passed'],
  ['reported', 'reported'],
  ['notRun', 'not run'],
  ['outdated', 'out of date'],
  ['pending', 'other'],
];

// The counts in the Checks card's header and the walkthrough's Verification row. Entries that can't be read count as other.
export function checksSummary(tones: CheckTone[], unreadable: number): string {
  if (!tones.length && !unreadable) return 'Nothing reported yet';
  if (!unreadable && tones.every((t) => t === 'passed')) return 'All passed';
  const count = (tone: CheckTone) => tones.filter((t) => t === tone).length + (tone === 'pending' ? unreadable : 0);
  return SUMMARY.flatMap(([tone, label]) => (count(tone) ? [`${count(tone)} ${label}`] : [])).join(' · ');
}

// How many checks fail, for the status bar and the Finish Review dialog
export function failingLabel(count: number): string {
  return count === 1 ? '1 check fails' : `${count} checks fail`;
}

const ESCAPES: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

// Text the agent or its checkout controls, with control and format characters and line and paragraph separators
// shown as escapes, so it can't break lines, reorder itself or hide characters, and what is read is what runs
export function agentText(text: string): string {
  return text.replace(new RegExp(HIDDEN.source, 'gu'), (c) => {
    const code = c.codePointAt(0)!.toString(16).toUpperCase();
    return ESCAPES[c] ?? (code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, '0')}`);
  });
}

// Agent text on one line, whitespace runs as one space, so padding can't make part of it look like a line of its own
function oneLine(text: string): string {
  return agentText(text).replace(/[\s\p{Zs}]+/gu, ' ').trim();
}

function cut(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

// A check's name on one line, at most 100 characters
function shortName(text: string): string {
  return cut(text.replace(/[\s\p{Zs}]+/gu, ' ').trim(), 100);
}

// The name VS Code shows for a check's task, in its terminal tab and notifications, which turn [label](command:…) into
// a link
export function taskLabel(name: string, index: number): string {
  return cut(oneLine(name).replace(/[[\]]/g, '').replace(/ +/g, ' ').trim(), 100) || `Check ${index + 1}`;
}

// Why Prereview won't run a reported command in a checkout, if it won't: what would run differently from how it reads,
// what VS Code would substitute, and what would make the exit code something other than the check's result
export function refusal(check: Check, windows: boolean): string | undefined {
  const command = check.command ?? '';
  if (HIDDEN.test(command)) return 'It has a line break or hidden character, so it would run differently from how it reads';
  // A non-breaking or other wide space reads like a space but isn't one to the shell
  if (/(?! )\p{Zs}/u.test(command)) return 'It has a space that is not a plain space, so it would run differently from how it reads';
  if (command.includes('${')) return 'It has ${, which VS Code would replace before running it';
  if ([...command].length > MAX_COMMAND) return `It is longer than ${MAX_COMMAND} characters`;
  const found = scan(command, windows);
  if (found === 'separator') return "It uses |, ;, || or a single &, so its exit code isn't the check's result";
  if (found === 'exec') return "It starts with exec, so a run that is interrupted would look like one that passed";
  if (check.unapplied) {
    const cwd = check.unapplied.some((key) => ['cwd', 'workdir', 'dir'].includes(key));
    return `It sets cwd, env or shell, which Prereview doesn't apply${cwd ? '; the agent should use cd <folder> &&' : ''}`;
  }
  return undefined;
}

// Why Prereview won't run checks in a checkout: a path VS Code would substitute in, or write into the terminal with
// characters that act on it, or one cmd.exe can't start in
export function pathRefusal(dir: string, windows: boolean): string | undefined {
  if (HIDDEN.test(dir) || dir.includes('${')) return "The checkout's path has a hidden character or ${, so checks can't run in it";
  if (windows && /^[\\/]{2}/.test(dir)) return "The checkout is in a network folder (\\\\server\\share), where cmd.exe can't run";
  return undefined;
}

// Finds an unquoted |, ;, || or single & (but not && or a redirection such as 2>&1), or an exec command word, with
// sh's quoting, or on Windows double quotes only. It catches honest mistakes, such as a pipe to tail, not a command
// written to hide a failure.
function scan(command: string, windows: boolean): 'separator' | 'exec' | undefined {
  let quote = '';
  let word = true;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && !windows) i++;
      continue;
    }
    if (word && /\S/.test(c)) {
      word = false;
      if (/^exec(\s|$)/.test(command.slice(i))) return 'exec';
    }
    if (c === '"' || (c === "'" && !windows)) quote = c;
    else if (c === '\\' && !windows) i++;
    else if (c === '|' || c === ';') return 'separator';
    else if (c === '&') {
      if (command[i + 1] === '&') {
        i++;
        word = true;
      } else if (!/[<>]/.test(command[i - 1] ?? '')) return 'separator';
    }
  }
  return undefined;
}

// The shell checks run in, the same on every machine: bash (sh without it) with a wrapper whose traps turn a Ctrl+C,
// Ctrl+\ or SIGTERM into an exit code, as VS Code reads death by a signal as exit 0, or on Windows cmd.exe by its full
// path, which won't look for programs in the checkout first. The environment makes tools act as in CI and npx refuse
// to install what is missing.
export function checkShell(windows: boolean, systemRoot: string | undefined, exists: (file: string) => boolean): { executable: string; shellArgs: string[]; env: Record<string, string> } {
  const env = { CI: 'true', npm_config_yes: 'false' };
  if (windows) {
    return { executable: path.win32.join(systemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'), shellArgs: ['/d', '/c'], env: { ...env, NoDefaultCurrentDirectoryInExePath: '1' } };
  }
  const executable = exists('/bin/bash') ? '/bin/bash' : '/bin/sh';
  return { executable, shellArgs: ['-c', 'trap "exit 130" INT; trap "exit 143" TERM; trap "exit 131" QUIT; eval "$1"; exit', 'prereview'], env };
}

// The task a check runs as, in a terminal of its own that its next run reuses, shown only when it fails
export function checkTask(filePath: string, command: string, dir: string, label: string, root = dir): vscode.Task {
  const windows = process.platform === 'win32';
  const shell = checkShell(windows, process.env.SystemRoot, existsSync);
  const task = new vscode.Task(
    { type: TASK_TYPE, review: filePath, command },
    checkWorkspaceFolder(root, dir) ?? vscode.TaskScope.Workspace,
    label,
    'Prereview',
    new vscode.ShellExecution(command, { cwd: dir, executable: shell.executable, shellArgs: shell.shellArgs, env: shell.env }),
  );
  task.presentationOptions = { panel: vscode.TaskPanelKind.Dedicated, clear: true, reveal: vscode.TaskRevealKind.Silent, echo: true, focus: false, showReuseMessage: false };
  return task;
}

// What an exit code says about a check, from bash or sh, or on Windows from cmd.exe
export function exitOutcome(code: number | undefined, windows: boolean): { outcome: RunOutcome; detail?: string } {
  if (code === undefined) return { outcome: 'noResult', detail: 'it ended without an exit code' };
  if (code === 0) return { outcome: 'passed' };
  if (code === (windows ? 9009 : 127)) return { outcome: 'couldntRun', detail: "A command wasn't found: a missing dependency, or syntax this shell lacks" };
  if (code === 126 && !windows) return { outcome: 'couldntRun', detail: "A command isn't executable" };
  const interrupted = windows ? [0xc000013a, 0xc000013a - 2 ** 32] : [130, 131, 143];
  if (interrupted.includes(code)) return { outcome: 'noResult', detail: 'interrupted' };
  return { outcome: 'failed' };
}

// A blocking comment for the agent about your run that failed on the current code
export function failureDraft(command: string, dir: string, exitCode: number | undefined): string {
  return `blocking: ${codeSpan(command)} fails on the current code. I ran it with CI=true in the root of ${codeSpan(tildify(dir))}, and it exited with code ${exitCode}. Run it, fix the failure and report the result in \`checks\`.`;
}

// A changed file that defines how checks run, those that decide what a command runs first, with the keys of a
// package.json or composer.json that changed, and the old and new value of each that decides what runs
export interface DefinitionEdit {
  file: string;
  runs: boolean;
  detail?: string;
  values?: [string, string, string][];
}

export async function definitionEdits(
  files: ChangedFile[],
  commands: string[],
  settings: string,
  text: (file: ChangedFile, side: 'base' | 'head') => Promise<string | undefined>,
): Promise<DefinitionEdit[]> {
  const edits: DefinitionEdit[] = [];
  for (const { file, kind } of checkDefinitions(files, commands, settings)) {
    if (kind !== 'manifest') {
      edits.push({ file: file.path, runs: kind === 'runs' });
      continue;
    }
    const before = file.status === 'A' ? '' : ((await text(file, 'base')) ?? '');
    const after = file.status === 'D' ? '' : ((await text(file, 'head')) ?? '');
    const changes = manifestChanges(file.path, before, after);
    if (changes) edits.push({ file: file.path, runs: changes.runs, detail: changes.keys.join(', ') || undefined, values: changes.values });
  }
  return edits.sort((a, b) => Number(b.runs) - Number(a.runs));
}

function checkWorkspaceFolder(root: string, dir: string): vscode.WorkspaceFolder | undefined {
  const folders = vscode.workspace.workspaceFolders;
  return vscode.workspace.getWorkspaceFolder(vscode.Uri.file(dir)) ??
    vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root)) ??
    (folders?.length === 1 ? folders[0] : undefined);
}

// The path of the workspace's .vscode/settings.json in a repository, whose terminal environment tasks take
async function settingsPath(root: string, dir = root): Promise<string> {
  const folder = checkWorkspaceFolder(root, dir);
  // git gives the root with symlinks resolved, and the folder may have been opened through one
  const real = folder && (await fs.realpath(folder.uri.fsPath).catch(() => folder.uri.fsPath));
  const checkout = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(dir)) ? dir : root;
  return path.posix.join(real ? path.relative(checkout, real).split(path.sep).join('/') : '', '.vscode/settings.json');
}

// The modal that approves commands to run, built from what is approved: a warning, how long the approval lasts, the
// changes to how checks run and the commands. Agent text shares one budget, in which files that decide what a command
// runs come first, keeping room for one command; at most 10 commands are asked, and the next Run checks asks the rest.
export function approvalDialog(
  asks: { command: string; reason?: string; unreported?: boolean }[],
  dir: string,
  edits: DefinitionEdit[],
  workingTree: boolean,
): { message: string; detail: string; commands: string[] } {
  const text = (s: string) => cut(oneLine(s), MAX_TEXT);
  const lines = (a: { command: string; reason?: string }) => [`  ${oneLine(a.command)}`, ...(a.reason === undefined ? [] : [`    Not run here: ${text(a.reason)}`])];
  const size = (list: string[]) => list.reduce((n, l) => n + l.length, 0);
  let used = 0;
  const room = DIALOG_BUDGET - size(lines(asks[0]));
  const editLines: string[] = [];
  const runs = edits.filter((e) => e.runs);
  const config = edits.filter((e) => !e.runs);
  let shown = 0;
  for (const e of runs) {
    const entry = [`  ${text(e.file)}`, ...(e.values ?? []).map(([key, before, after]) => `    ${text(key)}: ${valueChange(before, after)}`)];
    if (used + size(entry) > room) break;
    editLines.push(...entry);
    used += size(entry);
    shown++;
  }
  const full = shown < runs.length;
  if (full) editLines.push(`  and ${runs.length - shown} more changed scripts and files, listed in the Checks card`);
  shown = 0;
  for (const e of config) {
    const entry = `  ${text(e.file)}${e.detail ? ` (${text(e.detail)})` : ''}`;
    if (full || shown === DIALOG_CONFIG_FILES || used + entry.length > room) break;
    editLines.push(entry);
    used += entry.length;
    shown++;
  }
  if (shown < config.length) editLines.push(`  and ${config.length - shown} more config files, listed in the Checks card`);
  const commands: string[] = [];
  const commandLines: string[] = [];
  for (const a of asks) {
    const entry = lines(a);
    if (commands.length === DIALOG_COMMANDS || (commands.length && used + size(entry) > DIALOG_BUDGET)) break;
    commands.push(a.command);
    commandLines.push(...entry);
    used += size(entry);
  }
  const rest = asks.length - commands.length;
  const detail = [
    'Checks run the change\'s code, which you may not have read yet, with your permissions and your terminals\' environment, including what extensions add for the opened folder (such as its venv), and can write to this checkout. That code may never have run on this machine, for example if a sandboxed or cloud agent wrote it. They run in a terminal, with CI=true.',
    `This approval lasts for the review: after the agent's next changes, these commands run on one click. Prereview asks again only for a new command, a different base, target or checkout, when the files below or other files that define how checks run change${workingTree ? ', or when another branch is checked out here' : ''}.`,
    ...(editLines.length ? [['This change edits how checks run:', ...editLines].join('\n')] : []),
    ['Commands:', ...commandLines, ...(rest ? [`  The next Run checks asks for ${rest} more.`] : [])].join('\n'),
  ].join('\n\n');
  const n = commands.length;
  const reported = asks.slice(0, n).every((a) => !a.unreported) ? ' the agent reported,' : '';
  return { message: `Run ${n === 1 ? '1 check' : `${n} checks`}${reported} in ${text(tildify(dir))}?`, detail, commands };
}

// A changed value, old → new, whole when both fit, else only the span that differs, with the length of the common start
// and end, so an edit late in a long script still shows
function valueChange(before: string, after: string): string {
  const [a, b] = [oneLine(before), oneLine(after)];
  if (a.length <= MAX_TEXT && b.length <= MAX_TEXT) return `${a} → ${b}`;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const left = (n: number) => (n ? `…${n} character${n === 1 ? '' : 's'}…` : '');
  const span = (s: string) => `${left(start)}${cut(s.slice(start, s.length - end), MAX_TEXT)}${left(end)}`;
  return `${span(a)} → ${span(b)}`;
}

// What an approval is for, apart from its commands: a new command, another base, target or checkout, a changed list of
// files that define how checks run, or in a working-tree review another branch or commit, needs approval again
interface ApprovalScope {
  base: string;
  target: string | null;
  dir: string;
  head?: string;
  edits: Record<string, string>;
}

interface Approval extends ApprovalScope {
  commands: string[];
}

// A run Prereview queued or started
interface Job {
  filePath: string;
  root: string;
  data: Pair;
  command: string;
  label: string;
  dir: string;
  state: 'queued' | 'starting' | 'running' | 'ending';
  execution?: vscode.TaskExecution;
  // Whether its process started after Prereview asked VS Code to run it, so its end is this run's
  started?: boolean;
  stopped?: boolean;
  before?: CodeState;
  run?: Run;
}

// The commands the reviewer pinned in a repository, which every review of it shows and Run checks runs
function checkPinsKey(root: string): string {
  return `prereview.checkPins:${root}`;
}

function isInside(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

// The checks agents report in review files, each stamped with the code version Prereview first saw it on, the open
// review's version now, which tells which reports are about the code on screen, and the reviewer's runs of them, as
// VS Code tasks queued one at a time per checkout. Runs outlive a switch to another review.
export class Checks implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private queue: Promise<unknown> = Promise.resolve();
  // Run requests, one at a time, so two quick clicks neither queue a check twice nor ask twice
  private asks: Promise<void> = Promise.resolve();
  // Runs being started, which ask git for the code's version before VS Code has the task
  private readonly starting = new Set<Promise<void>>();
  private started = false;
  // The open review's version, or why it couldn't be taken
  private current?: { filePath: string; version?: string; error?: string };
  // The review whose version was last taken, which is the open one
  private taken?: string;
  private jobs: Job[] = [];
  // Commands whose queue stopped because their approval no longer held, per review
  private unapproved = new Map<string, Set<string>>();
  // Why a review's checks couldn't be started
  private errors = new Map<string, string>();
  // Each review's base and target as last read, which a queued run is checked against
  private pairs = new Map<string, Pair>();
  // The terminals a review's checks ran in during this session, also those you started, with their commands, latest last
  private terminals = new Map<string, Map<vscode.Terminal, string>>();
  // The process id of each check's task running now, whoever started it
  private live = new Map<vscode.TaskExecution, number>();
  private readonly listeners: vscode.Disposable[];
  private readonly windows = process.platform === 'win32';

  constructor(
    private readonly state: vscode.Memento,
    private readonly git: Promise<number[]>,
  ) {
    this.listeners = [
      vscode.tasks.onDidStartTaskProcess((e) => this.onStart(e.execution, e.processId)),
      vscode.tasks.onDidEndTaskProcess((e) => this.onEnd(e.execution, e.exitCode)),
    ];
  }

  // Stamps the reports in the review files just read with the version of the code on disk now. With git before 2.41,
  // which can't keep a checkout from picking filters for it to run, only the open review's are. Reports already there
  // at the first read may be about older code, so they are stamped as from before Prereview started. Approvals of
  // review files gone from disk are deleted, so a new review at the same path doesn't inherit them.
  read(entries: ReviewEntry[], open: Review | undefined): Promise<void> {
    return this.enqueue(async () => {
      const first = !this.started;
      this.started = true;
      const git = await this.git;
      let changed = false;
      const prefix = checkApprovalsKey('');
      for (const key of this.state.keys()) {
        const filePath = key.slice(prefix.length);
        if (!key.startsWith(prefix) || existsSync(filePath)) continue;
        void this.state.update(key, undefined);
        this.forget(filePath);
      }
      for (const entry of entries) {
        if (!entry.error) this.pairs.set(entry.filePath, entry.data);
        const unstamped = this.unstamped(entry.filePath, entry.data.checks);
        if (!unstamped.length) continue;
        let stamp: string | undefined = BEFORE_START;
        if (!first) {
          if (entry.filePath === open?.filePath || !hasAttrSource(git)) continue;
          stamp = await codeVersion(entry.root, entry.data, git).catch(() => undefined);
        }
        if (stamp) changed = (await this.stamp(entry.filePath, unstamped, stamp)) || changed;
      }
      // The file just read can be newer than the open review's own copy
      if (open) changed = (await this.take(open, entries.find((e) => e.filePath === open.filePath)?.data.checks)) || changed;
      if (changed) this.changed.fire();
    });
  }

  // Takes the open review's version again, after a refresh or when another review is opened
  update(review: Review | undefined): Promise<void> {
    if (review) this.pairs.set(review.filePath, review.data);
    return this.enqueue(async () => {
      if (await this.take(review)) this.changed.fire();
    });
  }

  async view(review: Review) {
    const current = this.current?.filePath === review.filePath ? this.current : undefined;
    const hint = this.hint(review);
    const pins = this.pins(review.root);
    const rows = this.rows(review.filePath, review.root, review.data.checks ?? [], current?.version).map(({ check, row, run }) => {
      const command = check.command;
      if (command === undefined) return row;
      // A pin runs as you pinned it, whatever the agent attached to its report of the same command
      row.refusal = refusal(pins.includes(command) ? commandCheck(command) : check, this.windows);
      if (row.refusal) row.run = undefined;
      if (run?.outcome === 'failed' && current?.version !== undefined && run.after === current.version && review.targetDir) row.draft = failureDraft(command, review.targetDir, run.exitCode);
      return row;
    });
    const runnable = !hint && this.selected(review).length > 0;
    return {
      summary: checksSummary(rows.map((r) => r.tone), review.data.unreadableChecks ?? 0),
      rows,
      unreadable: review.data.unreadableChecks,
      error: current?.error && agentText(current.error),
      runError: this.errors.get(review.filePath) && agentText(this.errors.get(review.filePath)!),
      edits: (await this.edits(review)).map(({ file, detail }) => ({ file, label: agentText(file), detail: detail && agentText(detail) })),
      hint: rows.some((r) => r.command !== undefined) ? hint : undefined,
      runnable,
      running: this.jobs.some((j) => j.filePath === review.filePath && !j.stopped),
    };
  }

  // The card's header counts and rows of a review, open or not, for Copy as Markdown and Finish Review. A review that
  // isn't open has its version taken here, as for stamping only with git 2.41 or later.
  async report(root: string | undefined, filePath: string, data: ReviewData): Promise<{ summary: string; rows: CheckRow[] }> {
    const checks = data.checks ?? [];
    let version = this.current?.filePath === filePath ? this.current.version : undefined;
    const git = await this.git;
    if (this.current?.filePath !== filePath && root && (checks.length || this.unreported(filePath, root, checks).length) && hasAttrSource(git)) {
      version = await codeVersion(root, data, git).catch(() => undefined);
    }
    const rows = this.rows(filePath, root, checks, version).map((r) => r.row);
    return { summary: checksSummary(rows.map((r) => r.tone), data.unreadableChecks ?? 0), rows };
  }

  // How many of the open review's checks fail on the code now
  failing(review: Review): number {
    const version = this.current?.filePath === review.filePath ? this.current.version : undefined;
    return this.rows(review.filePath, review.root, review.data.checks ?? [], version).filter((r) => r.row.tone === 'failing').length;
  }

  // Runs the checks of these rows, or with none given, of every row whose command hasn't passed on this code, apart from
  // checks the agent couldn't run here that you didn't pin. Commands not yet approved for this review are asked about
  // first.
  run(review: Review, keys?: string[]): Promise<void> {
    return (this.asks = this.asks.then(() => this.queueRuns(review, keys)));
  }

  private async queueRuns(review: Review, keys?: string[]): Promise<void> {
    this.errors.delete(review.filePath);
    try {
      if (this.hint(review)) return;
      const commands = keys ? this.commands(review).filter((c) => keys.includes(`command:${c.command}`) && !this.busy(review.filePath, c.command)) : this.selected(review);
      if (!commands.length) return;
      const approval = this.approval(review.filePath);
      const scope = await this.scope(review.root, review.data, [...(approval?.commands ?? []), ...commands.map((c) => c.command)]);
      const dir = scope([]).scope.dir;
      let approved = approval && sameScope(approval, scope(approval.commands).scope) ? approval.commands : [];
      const asks = commands.filter((c) => !approved.includes(c.command));
      if (asks.length) {
        const { edits } = scope([...approved, ...asks.map((c) => c.command)]);
        const reported = review.data.checks ?? [];
        const dialog = approvalDialog(asks.map((c) => ({ command: c.command, reason: c.result === 'not run' ? c.note : undefined, unreported: !reported.some((r) => r.command === c.command) })), dir, edits, !review.data.target);
        if ((await vscode.window.showWarningMessage(dialog.message, { modal: true, detail: dialog.detail }, 'Run')) !== 'Run') return;
        approved = [...approved, ...dialog.commands];
        // As the code was when the dialog was built, so the check before the first run catches an edit made meanwhile
        void this.state.update(checkApprovalsKey(review.filePath), { ...scope(approved).scope, commands: approved });
      }
      const unapproved = this.unapproved.get(review.filePath);
      const rows = this.commands(review);
      for (const c of commands.filter((c) => approved.includes(c.command))) {
        unapproved?.delete(c.command);
        const label = taskLabel(c.name, rows.findIndex((r) => r.command === c.command));
        this.jobs.push({ filePath: review.filePath, root: review.root, data: { base: review.data.base, target: review.data.target }, command: c.command, label, dir, state: 'queued' });
      }
      this.changed.fire();
      this.next(dir);
    } catch (e) {
      this.errors.set(review.filePath, (e as Error).message);
      this.changed.fire();
    }
  }

  // Stops a review's running check, which closes its terminal, and drops its queued ones. A check whose process ended
  // keeps its result.
  async stop(filePath: string): Promise<void> {
    // A Run click still being worked out would otherwise queue its checks after this
    await this.asks.catch(() => {});
    const runs = this.runs(filePath);
    for (const job of this.jobs.filter((j) => j.filePath === filePath && !j.stopped && j.state !== 'ending')) {
      if (job.state === 'queued') this.jobs.splice(this.jobs.indexOf(job), 1);
      else {
        // Kept until its process starts, which VS Code may only report after the terminate below did nothing
        job.stopped = true;
        job.execution?.terminate();
        if (job.run) runs[job.command] = { ...job.run, previous: undefined, outcome: 'noResult', detail: 'stopped', duration: Date.now() - job.run.start };
        this.next(job.dir);
      }
    }
    void this.state.update(checkRunsKey(filePath), runs);
    this.changed.fire();
  }

  // Stops a review's checks as it goes back to the agent that made the change, which would collide with them, and
  // closes the terminals of its finished runs, whose Rerun Task would run a check without asking. A rerun you started
  // from such a terminal keeps it open.
  async handOff(filePath: string): Promise<void> {
    await this.stop(filePath);
    const live = new Set(this.live.values());
    for (const terminal of await this.checkTerminals(filePath)) {
      const pid = await processId(terminal);
      if (pid === undefined || !live.has(pid)) terminal.dispose();
    }
  }

  // Stops a review's checks and closes all their terminals, when the review is finished
  async finish(filePath: string): Promise<void> {
    await this.stop(filePath);
    for (const terminal of await this.checkTerminals(filePath)) terminal.dispose();
    this.forget(filePath);
  }

  async showOutput(filePath: string, key: string): Promise<void> {
    const command = key.slice('command:'.length);
    const terminal = (await this.checkTerminals(filePath, [command]))[0];
    if (terminal) return terminal.show(true);
    void vscode.window.showInformationMessage("The check's terminal is closed.");
  }

  // Pins the command of a row, or with none given one you type, in the review's repository. A typed command is refused
  // as a reported one would be, and a pin is run only with the review's approval, as the agent's commands are.
  async pin(review: Review, key?: string): Promise<void> {
    const prompt = 'A command to run as a check, from the root of the checkout, in every review of this repository';
    const validateInput = (value: string) => refusal(commandCheck(value.trim()), this.windows);
    const command = key === undefined ? (await vscode.window.showInputBox({ prompt, placeHolder: 'npm test', validateInput }))?.trim() : this.commands(review).find((c) => checkKey(c) === key)?.command;
    if (!command || refusal(commandCheck(command), this.windows)) return;
    const pins = this.pins(review.root);
    if (!pins.includes(command)) void this.state.update(checkPinsKey(review.root), [...pins, command]);
    // A review without reports has no version until it has a command to run; only the open review's is taken
    if (this.taken === review.filePath) await this.update(review);
    this.changed.fire();
  }

  async unpin(review: Review, key: string): Promise<void> {
    void this.state.update(checkPinsKey(review.root), this.pins(review.root).filter((command) => checkKey(commandCheck(command)) !== key));
    this.changed.fire();
  }

  // Whether a terminal is a check's, which isn't where an agent runs
  async isCheckTerminal(terminal: vscode.Terminal): Promise<boolean> {
    if ([...this.terminals.values()].some((map) => map.has(terminal))) return true;
    const prefix = checkRunsKey('');
    const pids = this.state.keys().flatMap((key) => (key.startsWith(prefix) ? Object.values(this.state.get<Record<string, Run>>(key) ?? {}).map(ownPid) : []));
    if (!pids.some((pid) => pid !== undefined)) return false;
    const pid = await processId(terminal);
    return pid !== undefined && pids.includes(pid);
  }

  dispose(): void {
    for (const job of this.jobs) job.execution?.terminate();
    for (const map of this.terminals.values()) for (const terminal of map.keys()) terminal.dispose();
    for (const listener of this.listeners) listener.dispose();
    this.changed.dispose();
  }

  // Why no check of the review can run: it has no checkout, or one whose path Prereview won't run in
  private hint(review: Review): string | undefined {
    if (!review.targetDir) {
      const branch = agentText(review.data.target ?? '');
      return review.checkedOutHere
        ? `${branch} is checked out here. Checks run in a working-tree review, where the agent reports them anew`
        : `Check out ${branch} in a worktree to run its checks`;
    }
    return pathRefusal(review.targetDir, this.windows);
  }

  // A review's rows on the code of this version: the reported entries, then commands pinned in the repository or run by
  // you that the agent doesn't report, each with the run it counts
  private rows(filePath: string, root: string | undefined, checks: Check[], version: string | undefined): { check: Check; row: CheckRow; run?: Run }[] {
    const stamps = this.stamps(filePath);
    const runs = this.runs(filePath);
    const pins = root ? this.pins(root) : [];
    return [
      ...checks.map((check) => ({ check, row: checkRow(check, stamps[stampKey(check)], version) })),
      ...this.unreported(filePath, root, checks).map((command) => ({ check: commandCheck(command), row: unreportedRow(command) })),
    ].map(({ check, row }) => {
      const command = check.command;
      if (command === undefined) return { check, row };
      const activity = this.activity(filePath, command);
      const out = withRun(row, checks.includes(check) ? check.result : undefined, runs[command], version, activity);
      if (pins.includes(command)) out.pinned = true;
      return { check, row: out, run: countedRun(runs[command], activity) };
    });
  }

  // The commands pinned in the repository, then those you ran, that the agent doesn't report
  private unreported(filePath: string, root: string | undefined, checks: Check[]): string[] {
    const commands = new Set([...(root ? this.pins(root) : []), ...Object.keys(this.runs(filePath))]);
    return [...commands].filter((command) => !checks.some((c) => c.command === command));
  }

  // The review's commands, reported, pinned or only run by you, that Prereview would run
  private commands(review: Review): (Check & { command: string })[] {
    const checks = review.data.checks ?? [];
    const pins = this.pins(review.root);
    const reported = checks
      .filter((c): c is Check & { command: string } => c.command !== undefined)
      .map((c) => (pins.includes(c.command) ? { ...c, unapplied: undefined } : c));
    const extra = this.unreported(review.filePath, review.root, checks).map((command) => commandCheck(command));
    return [...reported, ...extra].filter((c) => !refusal(c, this.windows));
  }

  // What Run checks runs: every command that hasn't passed on this code and isn't running, apart from those the agent
  // couldn't run here that you didn't pin
  private selected(review: Review): (Check & { command: string })[] {
    const runs = this.runs(review.filePath);
    const pins = this.pins(review.root);
    const current = this.current?.filePath === review.filePath ? this.current.version : undefined;
    return this.commands(review).filter((c) => {
      const run = runs[c.command];
      const passed = run?.outcome === 'passed' && current !== undefined && run.after === current;
      return (c.result !== 'not run' || pins.includes(c.command)) && !passed && !this.busy(review.filePath, c.command);
    });
  }

  private busy(filePath: string, command: string): boolean {
    const activity = this.activity(filePath, command);
    return activity === 'queued' || activity === 'running' || activity === 'elsewhere';
  }

  private activity(filePath: string, command: string): Activity | undefined {
    const job = this.jobs.find((j) => j.filePath === filePath && j.command === command && !j.stopped);
    if (job) return job.state === 'queued' ? 'queued' : 'running';
    if (vscode.tasks.taskExecutions.some((e) => isDefinition(e.task.definition, filePath, command) && !this.jobs.some((j) => j.execution === e))) return 'elsewhere';
    return this.unapproved.get(filePath)?.has(command) ? 'approval' : undefined;
  }

  // What an approval of some of these commands would be for now, from one look at the code, and the changes to how
  // checks run that it covers
  private async scope(root: string, data: Pair, all: string[]): Promise<(commands: string[]) => { scope: ApprovalScope; edits: DefinitionEdit[] }> {
    const state = await codeState(root, data, await this.git);
    const dir = state.dir;
    if (!dir) throw new Error(`${data.target} isn't checked out in a worktree.`);
    // The path as it is now, which may have moved since the last refresh
    const refused = pathRefusal(dir, this.windows);
    if (refused) throw new Error(refused);
    const settings = await settingsPath(root, dir);
    const edits = await definitionEdits(state.files, all, settings, async (file, side) => {
      try {
        return side === 'base' ? await show(root, state.merged, file.oldPath) : await fs.readFile(path.join(dir, file.path), 'utf8');
      } catch {
        return undefined;
      }
    });
    // A working-tree review's diff follows the branch checked out
    const head = data.target ? undefined : (await runGit(root, ['symbolic-ref', '-q', 'HEAD']).catch(() => '')).trim() || (await revParse(root, 'HEAD'));
    return (commands) => {
      const files = new Set(checkDefinitions(state.files, commands, settings).map((d) => d.file.path));
      const kept = edits.filter((e) => files.has(e.file));
      const ids = Object.fromEntries(kept.map((e) => [e.file, state.ids.get(e.file) ?? DELETED]));
      return { scope: { base: data.base, target: data.target, dir, head, edits: ids }, edits: kept };
    };
  }

  // Starts the next run queued in a checkout, unless one is running there
  private next(dir: string): void {
    if (this.jobs.some((j) => j.dir === dir && j.state !== 'queued' && !j.stopped)) return;
    const job = this.jobs.find((j) => j.dir === dir && j.state === 'queued');
    if (!job) return;
    const started = this.start(job);
    this.starting.add(started);
    void started.finally(() => this.starting.delete(started));
  }

  // Saves the checkout's files as task.saveBeforeRun says, takes the version of the code, checks the approval again,
  // since the agent may have changed a script meanwhile, and asks VS Code to run the task. The approval is checked
  // after the version is taken, so an edit before it asks again and one after it shows as a change during the run.
  private async start(job: Job): Promise<void> {
    job.state = 'starting';
    this.changed.fire();
    try {
      const data = this.pairs.get(job.filePath) ?? job.data;
      if (vscode.tasks.taskExecutions.some((e) => isDefinition(e.task.definition, job.filePath, job.command))) return this.remove(job);
      if (!existsSync(job.dir)) {
        this.errors.set(job.filePath, `The checkout ${tildify(job.dir)} is gone.`);
        return this.remove(job);
      }
      const unsaved = await this.save(job.dir);
      if (job.stopped) return;
      // git failing here, like the approval's own check failing, asks again
      const before = await codeState(job.root, data, await this.git).catch(() => undefined);
      if (job.stopped) return;
      const approval = this.approval(job.filePath);
      const scope = approval && (await this.scope(job.root, data, approval.commands).then((of) => of(approval.commands).scope, () => undefined));
      if (job.stopped) return;
      if (!before || !approval || !scope || !sameScope(approval, scope) || !approval.commands.includes(job.command) || scope.dir !== job.dir) {
        const left = this.jobs.filter((j) => j.filePath === job.filePath && j.state !== 'running');
        const set = this.unapproved.get(job.filePath) ?? new Set();
        for (const j of left) set.add(j.command);
        this.unapproved.set(job.filePath, set);
        this.jobs = this.jobs.filter((j) => !left.includes(j));
        this.changed.fire();
        return;
      }
      job.before = before;
      const prior = this.runs(job.filePath)[job.command];
      job.run = { outcome: 'running', start: Date.now(), before: job.before.version, unsaved: unsaved || undefined, previous: prior?.outcome === 'running' ? undefined : prior };
      await this.store(job.filePath, job.command, job.run);
      job.state = 'running';
      this.changed.fire();
      const execution = await vscode.tasks.executeTask(checkTask(job.filePath, job.command, job.dir, job.label, job.root));
      job.execution ??= execution;
      if (job.stopped) execution.terminate();
    } catch (e) {
      if (!job.stopped) {
        this.errors.set(job.filePath, (e as Error).message);
        // A run VS Code never started leaves the result the row had before
        if (job.run && !job.execution) {
          const { [job.command]: _, ...others } = this.runs(job.filePath);
          void this.state.update(checkRunsKey(job.filePath), job.run.previous ? { ...others, [job.command]: job.run.previous } : others);
        }
        this.remove(job);
      }
    } finally {
      // A run stopped before VS Code had it gives no event to wait for
      if (job.stopped && !job.execution) this.jobs = this.jobs.filter((j) => j !== job);
      if (job.state === 'starting' || job.stopped) this.next(job.dir);
    }
  }

  // Saves the checkout's unsaved files, as VS Code does before every task with task.saveBeforeRun, but before the
  // version is taken, where a save would look like a change during the run. Returns whether unsaved edits are left out.
  private async save(dir: string): Promise<boolean> {
    const dirty = vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === 'file' && isInside(d.uri.fsPath, dir));
    if (!dirty.length) return false;
    const setting = vscode.workspace.getConfiguration('task').get<string>('saveBeforeRun') ?? 'always';
    if (setting === 'never') return true;
    if (setting === 'prompt' && (await vscode.window.showWarningMessage('Save the unsaved files in the checkout before running the check?', { modal: true }, 'Save')) !== 'Save') return true;
    await Promise.all(dirty.map((d) => d.save()));
    return dirty.some((d) => d.isDirty);
  }

  private jobOf(execution: vscode.TaskExecution): Job | undefined {
    // The start can come before executeTask returns the execution
    return this.jobs.find((j) => j.execution === execution) ?? this.jobs.find((j) => !j.execution && j.state === 'running' && isDefinition(execution.task.definition, j.filePath, j.command));
  }

  private onStart(execution: vscode.TaskExecution, pid: number): void {
    const { definition } = execution.task;
    if (definition.type !== TASK_TYPE) return;
    this.live.set(execution, pid);
    // Also a rerun you started, whose terminal may be a new one
    void this.remember(definition.review, definition.command, pid);
    const job = this.jobOf(execution);
    if (!job) return this.changed.fire();
    job.execution ??= execution;
    // A stop before VS Code had the terminal did nothing
    if (job.stopped) return execution.terminate();
    job.started = true;
    job.run = { ...job.run!, pid, session: vscode.env.sessionId };
    void this.store(job.filePath, job.command, job.run);
  }

  private onEnd(execution: vscode.TaskExecution, exitCode: number | undefined): void {
    this.live.delete(execution);
    const job = this.jobOf(execution);
    if (job?.stopped) this.jobs.splice(this.jobs.indexOf(job), 1);
    // Only an end after its own start is this run's, not one of a run from before, except an end without an exit code
    // of the execution VS Code gave back, which is how a task it couldn't launch ends (its checkout gone, say)
    const unlaunched = !!job && !job.started && job.execution === execution && exitCode === undefined;
    if ((!job?.started && !unlaunched) || !job || job.stopped) {
      if (execution.task.definition.type === TASK_TYPE) this.changed.fire();
      return;
    }
    job.state = 'ending';
    void this.ended(job, exitCode);
  }

  private async ended(job: Job, exitCode: number | undefined): Promise<void> {
    const data = this.pairs.get(job.filePath) ?? job.data;
    const after = await codeState(job.root, data, await this.git).catch(() => undefined);
    const { outcome, detail } = exitOutcome(exitCode, this.windows);
    const run: Run = { ...job.run!, previous: undefined, outcome, detail, exitCode, duration: Date.now() - job.run!.start, after: after?.version };
    // A result counts only on code known not to have changed during the run
    if ((outcome === 'passed' || outcome === 'failed') && !after) Object.assign(run, { outcome: 'noResult', detail: "Prereview couldn't read the code after the run" });
    else if ((outcome === 'passed' || outcome === 'failed') && after && after.version !== job.before!.version) {
      const ids = job.before!.ids;
      run.outcome = 'changed';
      run.changed = [...new Set([...ids.keys(), ...after.ids.keys()])].filter((f) => ids.get(f) !== after.ids.get(f)).sort();
    }
    await this.store(job.filePath, job.command, run);
    this.remove(job);
  }

  private remove(job: Job): void {
    this.jobs = this.jobs.filter((j) => j !== job);
    this.changed.fire();
    this.next(job.dir);
  }

  // Keeps the terminal a run's process is in, found by its process id, since no API links a task to its terminal
  private async remember(filePath: string, command: string, pid: number): Promise<void> {
    for (const terminal of vscode.window.terminals) {
      if ((await processId(terminal)) !== pid) continue;
      const map = this.terminals.get(filePath) ?? new Map<vscode.Terminal, string>();
      map.delete(terminal);
      this.terminals.set(filePath, map.set(terminal, command));
    }
  }

  // The open terminals of a review's checks, or of some of its commands, latest first: those they ran in during this
  // session, and those whose process a run stored in this window session started, before an extension host restart
  private async checkTerminals(filePath: string, commands?: string[]): Promise<vscode.Terminal[]> {
    const wanted = (command: string) => !commands || commands.includes(command);
    const known = [...(this.terminals.get(filePath) ?? [])].flatMap(([terminal, command]) => (wanted(command) ? [terminal] : [])).reverse();
    const pids = Object.entries(this.runs(filePath)).flatMap(([command, run]) => (wanted(command) ? [ownPid(run)] : []));
    const found = known.filter((terminal) => vscode.window.terminals.includes(terminal));
    if (!pids.some((pid) => pid !== undefined)) return found;
    for (const terminal of vscode.window.terminals) {
      const pid = await processId(terminal);
      if (!found.includes(terminal) && pid !== undefined && pids.includes(pid)) found.push(terminal);
    }
    return found;
  }

  // Drops what this session keeps about a review that is finished or gone
  private forget(filePath: string): void {
    this.terminals.delete(filePath);
    this.unapproved.delete(filePath);
    this.errors.delete(filePath);
  }

  private approval(filePath: string): Approval | undefined {
    return this.state.get<Approval>(checkApprovalsKey(filePath));
  }

  private pins(root: string): string[] {
    return this.state.get<string[]>(checkPinsKey(root)) ?? [];
  }

  private runs(filePath: string): Record<string, Run> {
    return this.state.get<Record<string, Run>>(checkRunsKey(filePath)) ?? {};
  }

  private async store(filePath: string, command: string, run: Run): Promise<void> {
    void this.state.update(checkRunsKey(filePath), { ...this.runs(filePath), [command]: run });
    this.changed.fire();
  }

  private async edits(review: Review): Promise<DefinitionEdit[]> {
    const commands = [...(review.data.checks ?? []).flatMap((c) => (c.command === undefined ? [] : [c.command])), ...this.pins(review.root)];
    return definitionEdits(review.files, commands, await settingsPath(review.root, review.targetDir), (file, side) => review.text(file.path, side === 'base' ? 'base' : undefined));
  }

  // Takes the open review's version and stamps its new reports with it, unless they may be from before Prereview
  // started, which the first read decides. Returns whether anything the card shows changed.
  private async take(review: Review | undefined, checks = review?.data.checks ?? []): Promise<boolean> {
    const before = JSON.stringify(this.current);
    this.taken = review?.filePath;
    let stamped = false;
    // The card shows the old version until the new one is known
    // A check reported as not run needs a version once you run it
    if (!review || (!checks.some((c) => c.result !== 'not run' || c.command !== undefined) && !this.unreported(review.filePath, review.root, checks).length)) this.current = undefined;
    else {
      try {
        const version = await codeVersion(review.root, review.data, await this.git);
        this.current = { filePath: review.filePath, version };
        if (this.started) stamped = await this.stamp(review.filePath, this.unstamped(review.filePath, checks), version);
      } catch (e) {
        this.current = { filePath: review.filePath, error: (e as Error).message };
      }
    }
    return stamped || JSON.stringify(this.current) !== before;
  }

  private unstamped(filePath: string, checks: Check[] = []): Check[] {
    const stamps = this.stamps(filePath);
    return checks.filter((c) => c.result !== 'not run' && !(stampKey(c) in stamps));
  }

  private async stamp(filePath: string, checks: Check[], stamp: string): Promise<boolean> {
    if (!checks.length) return false;
    void this.state.update(checkReportsKey(filePath), { ...this.stamps(filePath), ...Object.fromEntries(checks.map((c) => [stampKey(c), stamp])) });
    return true;
  }

  private stamps(filePath: string): Record<string, string> {
    return this.state.get<Record<string, string>>(checkReportsKey(filePath)) ?? {};
  }

  // Resolves once the work queued so far, such as stamping, the run requests and the runs being started are done
  async idle(): Promise<void> {
    await this.asks.catch(() => {});
    await this.queue;
    while (this.starting.size) await Promise.all(this.starting);
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const next = this.queue.then(fn);
    this.queue = next.catch(() => undefined);
    return next;
  }
}

// A terminal's process id, which never comes for one whose process failed to launch
function processId(terminal: vscode.Terminal): Promise<number | undefined> {
  return Promise.race([terminal.processId, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 500))]);
}

// The process id a run started in this window session, which no other process can have taken since
function ownPid(run: Run): number | undefined {
  return run.session === vscode.env.sessionId ? run.pid : undefined;
}

function sameScope(a: ApprovalScope, b: ApprovalScope): boolean {
  const key = (s: ApprovalScope) => JSON.stringify([s.base, s.target, s.dir, s.head ?? null, Object.entries(s.edits).sort()]);
  return key(a) === key(b);
}

// VS Code tells tasks apart by the properties their type declares, so each review's command is a task of its own
function isDefinition(definition: vscode.TaskDefinition, filePath: string, command: string): boolean {
  return definition.type === TASK_TYPE && definition.review === filePath && definition.command === command;
}

// A command pinned or run by you, as a check the agent doesn't report
function commandCheck(command: string): Check & { command: string } {
  return { name: command, command, result: 'passed' };
}

// A report is stamped by its content, `ranAt` included, so a check run again gets a new stamp and one copied unchanged
// keeps its old one
function stampKey(check: Check): string {
  return JSON.stringify([check.name, check.command ?? null, check.result, check.note ?? null, check.ranAt ?? null]);
}
