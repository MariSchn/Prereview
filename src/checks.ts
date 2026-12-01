import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { changedFiles, checkDefinitions, gitDirOptions, hasAttrSource, hashObjects, manifestChanges, mergeBase, revParse, worktrees } from './git';
import { Check, ReviewData, checkKey } from './model';
import { Review, checkReportsKey } from './review';
import { ReviewEntry } from './reviewsView';

// The stamp of a report that was already there when Prereview started, so it may be about code that changed since
const BEFORE_START = 'before start';

// The code a review's checks run on, as one id: the merge-base, and the path, mode and content of every changed file
// on disk, with the base paths that are gone. Taken without a `Review`, so reports in any review can be stamped. In a
// checkout, git reads attributes from the base and its git dir from the repository's record, so whoever writes to the
// checkout can't make these calls run a program.
export async function codeVersion(root: string, data: Pick<ReviewData, 'base' | 'target'>, git: number[]): Promise<string> {
  const { base, target } = data;
  const sha = target ? await revParse(root, target) : undefined;
  const found = target ? (await worktrees(root)).get(target) : root;
  // A branch checked out in the repository's own checkout is reviewed as its commits, as a `Review` does
  const dir = target && found !== undefined && !path.relative(found, root) ? undefined : found;
  const merged = await mergeBase(root, base, sha ?? 'HEAD');
  const global = [...(hasAttrSource(git) ? [`--attr-source=${merged}`] : []), ...(dir ? await gitDirOptions(root, dir) : [])];
  const files = await changedFiles(root, merged, { ref: dir ? undefined : sha, dir }, global);
  const present = files.filter((f) => f.status !== 'D');
  const ids = dir ? await hashObjects(dir, present.map((f) => f.path), false, global) : present.map((f) => f.blob);
  // Not git's rename pairing, which changes when a file is staged
  const gone = files.flatMap((f) => (f.status === 'D' ? [f.path] : f.status === 'R' ? [f.oldPath] : []));
  const entries = present.map((f, i) => [f.path, f.mode ?? '', ids[i] ?? '']).sort((a, b) => a[0].localeCompare(b[0]));
  return createHash('sha1').update(JSON.stringify([merged, entries, gone.sort()])).digest('hex');
}

export type CheckTone = 'failing' | 'reported' | 'notRun' | 'outdated' | 'pending';

export interface CheckRow {
  key: string;
  name: string;
  command?: string;
  tone: CheckTone;
  status: string;
  note?: string;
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
  if (stamp === BEFORE_START) return row('outdated', 'Reported before Prereview started');
  if (stamp === undefined || current === undefined) return row('pending', 'Pending');
  if (stamp !== current) return row('outdated', `Out of date · reported ${check.result} by the agent`);
  return row(check.result === 'failed' ? 'failing' : 'reported', `Reported ${check.result} by the agent`);
}

const SUMMARY: [CheckTone, string][] = [
  ['failing', 'failing'],
  ['reported', 'reported'],
  ['notRun', 'not run'],
  ['outdated', 'out of date'],
  ['pending', 'other'],
];

// The counts in the Checks card's header and the walkthrough's Verification row. Entries that can't be read count as other.
export function checksSummary(tones: CheckTone[], unreadable: number): string {
  if (!tones.length && !unreadable) return 'Nothing reported yet';
  const count = (tone: CheckTone) => tones.filter((t) => t === tone).length + (tone === 'pending' ? unreadable : 0);
  return SUMMARY.flatMap(([tone, label]) => (count(tone) ? [`${count(tone)} ${label}`] : [])).join(' · ');
}

const ESCAPES: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

// Text the agent or its checkout controls, with control and format characters and line and paragraph separators
// shown as escapes, so it can't break lines, reorder itself or hide characters, and what is read is what runs
export function agentText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => {
    const code = c.codePointAt(0)!.toString(16).toUpperCase();
    return ESCAPES[c] ?? (code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, '0')}`);
  });
}

// A check's name on one line: whitespace runs as one space, at most 100 characters
function shortName(text: string): string {
  const chars = [...text.replace(/[\s\p{Zs}]+/gu, ' ').trim()];
  return chars.length > 100 ? `${chars.slice(0, 99).join('')}…` : chars.join('');
}

// The changed files that define how checks run, the ones that decide what runs first, with the keys that changed in
// a package.json or composer.json
async function checkEdits(review: Review): Promise<{ file: string; label: string; detail?: string }[]> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  // git gives the root with symlinks resolved, and the folder may have been opened through one
  const real = folder && (await fs.realpath(folder.uri.fsPath).catch(() => folder.uri.fsPath));
  const settings = path.posix.join(real ? path.relative(review.root, real).split(path.sep).join('/') : '', '.vscode/settings.json');
  const commands = (review.data.checks ?? []).flatMap((c) => (c.command === undefined ? [] : [c.command]));
  const edits: { file: string; runs: boolean; detail?: string }[] = [];
  for (const { file, kind } of checkDefinitions(review.files, commands, settings)) {
    if (kind !== 'manifest') {
      edits.push({ file: file.path, runs: kind === 'runs' });
      continue;
    }
    const before = file.status === 'A' ? '' : ((await review.text(file.path, 'base')) ?? '');
    const after = file.status === 'D' ? '' : ((await review.text(file.path)) ?? '');
    const changes = manifestChanges(file.path, before, after);
    if (changes) edits.push({ file: file.path, runs: changes.runs, detail: changes.keys.join(', ') || undefined });
  }
  return edits
    .sort((a, b) => Number(b.runs) - Number(a.runs))
    .map(({ file, detail }) => ({ file, label: agentText(file), detail: detail && agentText(detail) }));
}

// The checks agents report in review files, each stamped with the code version Prereview first saw it on, and the open
// review's version now, which tells which reports are about the code on screen
export class Checks implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private queue: Promise<unknown> = Promise.resolve();
  private started = false;
  // The open review's version, or why it couldn't be taken
  private current?: { filePath: string; version?: string; error?: string };

  constructor(
    private readonly state: vscode.Memento,
    private readonly git: Promise<number[]>,
  ) {}

  // Stamps the reports in the review files just read with the version of the code on disk now. With git before 2.41,
  // which can't keep a checkout from picking filters for it to run, only the open review's are. Reports already there
  // at the first read may be about older code, so they are stamped as from before Prereview started.
  read(root: string | undefined, entries: ReviewEntry[], open: Review | undefined): Promise<void> {
    return this.enqueue(async () => {
      const first = !this.started;
      this.started = true;
      const git = await this.git;
      let changed = false;
      for (const entry of entries) {
        const unstamped = this.unstamped(entry.filePath, entry.data.checks);
        if (!unstamped.length || !root) continue;
        let stamp: string | undefined = BEFORE_START;
        if (!first) {
          if (entry.filePath === open?.filePath || !hasAttrSource(git)) continue;
          stamp = await codeVersion(entry.submodule ? path.join(root, entry.submodule) : root, entry.data, git).catch(() => undefined);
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
    return this.enqueue(async () => {
      if (await this.take(review)) this.changed.fire();
    });
  }

  async view(review: Review) {
    const current = this.current?.filePath === review.filePath ? this.current : undefined;
    const stamps = this.stamps(review.filePath);
    const rows = (review.data.checks ?? []).map((c) => checkRow(c, stamps[stampKey(c)], current?.version));
    return {
      summary: checksSummary(rows.map((r) => r.tone), review.data.unreadableChecks ?? 0),
      rows,
      unreadable: review.data.unreadableChecks,
      error: current?.error && agentText(current.error),
      edits: await checkEdits(review),
    };
  }

  dispose(): void {
    this.changed.dispose();
  }

  // Takes the open review's version and stamps its new reports with it, unless they may be from before Prereview
  // started, which the first read decides. Returns whether anything the card shows changed.
  private async take(review: Review | undefined, checks = review?.data.checks ?? []): Promise<boolean> {
    const before = JSON.stringify(this.current);
    let stamped = false;
    // The card shows the old version until the new one is known
    if (!review || !checks.some((c) => c.result !== 'not run')) this.current = undefined;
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
    await this.state.update(checkReportsKey(filePath), { ...this.stamps(filePath), ...Object.fromEntries(checks.map((c) => [stampKey(c), stamp])) });
    return true;
  }

  private stamps(filePath: string): Record<string, string> {
    return this.state.get<Record<string, string>>(checkReportsKey(filePath)) ?? {};
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const next = this.queue.then(fn);
    this.queue = next.catch(() => undefined);
    return next;
  }
}

// A report is stamped by its content, `ranAt` included, so a check run again gets a new stamp and one copied unchanged
// keeps its old one
function stampKey(check: Check): string {
  return JSON.stringify([check.name, check.command ?? null, check.result, check.note ?? null, check.ranAt ?? null]);
}
