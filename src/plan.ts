import { createHash } from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { ChangedFile, Hunk } from './git';
import { Comment, PLAN_APPROVED, PLAN_REOPENED, PLAN_REQUEST, PlanPhase, REVIEWER, ReviewDocument, Step, Thread, describeFileError, lineMap, newComment } from './model';
import { Review } from './review';
import { planKey } from './state';
import { changedFileOf, steps } from './walkthrough';

// What Prereview keeps of a review's plan, apart from the file, where the agent could change it: the general thread the
// plan was asked for in, and what the reviewer approved
export interface PlanRecord {
  thread?: string;
  approval?: PlanApproval;
}

// What the reviewer approved of the plan: when, what each step said, in order, the version of each changed file then,
// which tells what changed since, the files among them the reviewer had viewed, which the approval covers, and the id of
// the comment that approved it, which ties it to the file
export interface PlanApproval {
  at: string;
  steps: ApprovedStep[];
  blobs: Record<string, string>;
  viewed: string[];
  comment: string;
}

// What a step said when the plan was approved; a title Prereview filled in is kept empty, as it changes with the step's place
export interface ApprovedStep {
  id: string;
  title: string;
  body?: string;
  attention?: string;
}

export function approvedStep(step: Step): ApprovedStep {
  return { id: step.id, title: step.untitled ? '' : step.title, body: step.body, attention: step.attention };
}

// What the steps say that an approval keeps, to tell that the plan approved is the one the reviewer read
export function planHash(steps: Step[]): string {
  return createHash('sha1')
    .update(JSON.stringify(steps.map((s) => Object.values(approvedStep(s)))))
    .digest('hex');
}

// How the steps differ from the approved plan: those whose text changed since, by id, with what they said then; those
// it didn't have; and those it had that are gone, with their place in it
export interface PlanChanges {
  changed: Map<string, ApprovedStep>;
  added: Set<string>;
  dropped: { number: number; step: ApprovedStep }[];
}

export function planChanges(steps: Step[], approval: PlanApproval): PlanChanges {
  const approved = new Map(approval.steps.map((s) => [s.id, s]));
  const ids = new Set(steps.map((s) => s.id));
  const changed = new Map<string, ApprovedStep>();
  const added = new Set<string>();
  for (const step of steps) {
    const then = approved.get(step.id);
    if (!then) added.add(step.id);
    else if (JSON.stringify(approvedStep(step)) !== JSON.stringify(then)) changed.set(step.id, then);
  }
  const dropped = approval.steps.flatMap((step, i) => (ids.has(step.id) ? [] : [{ number: i + 1, step }]));
  return { changed, added, dropped };
}

// A step's text as lines, to show how it changed: its title, its body, and what it asks to look at closely
export function stepText(step: Pick<ApprovedStep, 'title' | 'body' | 'attention'>): string[] {
  return [step.title, ...(step.body ? ['', ...step.body.split(/\r?\n/)] : []), ...(step.attention ? ['', `Look closely: ${step.attention}`] : [])];
}

// The lines of `before` that `after` doesn't have, and the lines `after` has that `before` didn't, in order
export function textDiff(before: string[], after: string[]): { removed: string[]; added: string[] } {
  const map = lineMap(before, after);
  const kept = new Set<number>();
  for (const j of map) if (j >= 0) kept.add(j);
  return { removed: before.filter((_, i) => map[i] < 0), added: after.filter((_, j) => !kept.has(j)) };
}

// The request that asks the agent about the approved steps with no change under them
export function notBuiltRequest(ids: string[]): string | undefined {
  if (!ids.length) return undefined;
  const quoted = ids.map((id) => `\`${id}\``);
  const list = quoted.length === 1 ? quoted[0] : `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`;
  return ids.length === 1
    ? `Step ${list} of the approved plan has no change under it. Please build it, or say in the step why not.`
    : `Steps ${list} of the approved plan have no change under them. Please build them, or say in each step why not.`;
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

// The id of the reviewer's latest comment approving the plan. The one with the id `own` may have been edited since.
function latestApproval(threads: Thread[], own: string): string | undefined {
  let latest: Comment | undefined;
  for (const t of threads) {
    for (const c of t.comments) {
      const approves = c.author === REVIEWER && (c.id === own || c.body === PLAN_APPROVED);
      if (approves && (!latest || (c.createdAt ?? '') >= (latest.createdAt ?? ''))) latest = c;
    }
  }
  return latest?.id;
}

// The plan a review starts from, if it does: its approval by the reviewer, and how the agent built it since
export class Plan {
  private record?: PlanRecord;

  constructor(private readonly review: Review) {
    this.record = review.state.get(planKey(review.filePath));
  }

  // What the views show of it, to tell whether that changed
  get shown(): unknown {
    return this.record;
  }

  // Whether the review starts from the agent's plan, and whether it is approved, as the file says. Without the key, which
  // only Prereview writes, the phase Prereview kept stands until the next hand-off writes it back.
  get phase(): PlanPhase | undefined {
    return this.review.data.plan ?? (this.record && (this.record.approval ? 'approved' : 'draft'));
  }

  // What the reviewer approved in this window, while the plan is approved by the comment that approved it here. Without
  // it, the plan was approved in another window, or again there since, or the file was changed by the agent, and there is
  // nothing to compare the code with.
  get approval(): PlanApproval | undefined {
    const approval = this.record?.approval;
    return this.phase === 'approved' && approval && approval.comment === latestApproval(this.review.data.threads, approval.comment) ? approval : undefined;
  }

  // Writes the review file before the agent plans the change in it: as a draft plan, with an empty walkthrough to write
  // it in, the instructions on how, and a comment asking for it, which the agent's reply to ends the round
  ask(): Promise<void> {
    return this.update((doc, record) => {
      doc.addPlan();
      const asked = record?.thread;
      return asked && doc.data.threads.some((t) => t.id === asked && !t.resolved) ? record : { ...record, thread: doc.addThread({}, newComment(PLAN_REQUEST)) };
    });
  }

  // Approves the plan as it is in the file, if it is the one the reviewer read (`shown`, the planHash of the plan on
  // screen, or else the plan Prereview last read), and isn't approved yet: keeps what each step says, the version of each
  // changed file and which of them the reviewer viewed, to show later how the agent built it, and asks the agent to build
  // it, in the thread the plan was asked for in while it is open
  async approve(shown?: string): Promise<void> {
    const { review } = this;
    const read = shown ?? planHash(steps(review.data));
    await review.catchUp();
    if (review.fileError) throw new Error(`${path.basename(review.filePath)} ${describeFileError(review.fileError)}. Fix it before you approve the plan.`);
    if (!steps(review.data).length) throw new Error('The plan has no steps to approve yet.');
    const { files } = review;
    const viewed = files.filter((f) => review.viewState(f) === 'viewed').map((f) => f.path);
    const blobs = Object.fromEntries(await review.noteVersions(files));
    const at = new Date().toISOString();
    await this.update((doc, record) => {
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
  reopen(): Promise<void> {
    return this.update((doc, record) => {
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

  // How the steps hold to the plan approved in this window: how they changed since, and which of the approved ones have
  // no change under them since, once that is known. Nothing while the steps can't be read, and no step dropped while
  // some can't, which aren't known to be gone.
  async facts(): Promise<{ changes: PlanChanges; notBuilt?: string[] } | undefined> {
    const { approval } = this;
    const w = this.review.data.walkthrough;
    if (!approval || w === 'unreadable') return undefined;
    const list = this.review.progress.placedSteps();
    const changes = planChanges(list, approval);
    if (w?.unreadable) changes.dropped = [];
    const built = await this.builtSinceApproval();
    return { changes, notBuilt: built && list.filter((s) => !changes.added.has(s.id) && !built.has(s.id)).map((s) => s.id) };
  }

  // The approved steps with a change under them since the approval: a hunk they claim with lines that changed since,
  // or in a file that had no changes then. Tests asked for first and changes made before the plan don't build a step.
  // Undefined until the plan is approved here and the hunks are known.
  private async builtSinceApproval(): Promise<Set<string> | undefined> {
    const { review, approval } = this;
    const covered = review.progress.coverage();
    if (!approval || !covered) return undefined;
    const list = review.progress.placedSteps();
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
      const generated = step.code.map((c) => changedFileOf(c.file, review.files)).filter((f) => f?.generated);
      if (generated.some((f) => review.blobs.get(f!.path) !== approval.blobs[f!.path])) built.add(step.id);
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

  // Whether every line of a file is new since a version of it, as when it had none, or none is, or which lines are new
  // and where lines of that version were removed
  private async newSince(blob: string | undefined, file: string): Promise<Since | boolean> {
    if (blob === undefined) return true;
    if (blob === this.review.blobs.get(file)) return false;
    const versions = await this.review.compared(blob, file);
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
  changedFiles(): ChangedFile[] {
    const { review, approval } = this;
    if (!approval) return [];
    return approval.viewed.flatMap((p): ChangedFile[] => {
      const file = review.files.find((f) => f.path === p);
      if (!file) return [{ path: p, oldPath: p, status: 'M' }];
      return review.blobs.get(p) !== approval.blobs[p] ? [file] : [];
    });
  }

  // A file as it was when the reviewer approved the plan, next to the current one
  uris(file: ChangedFile): [vscode.Uri, vscode.Uri] {
    return this.review.sinceUris(file.path, this.approval?.blobs[file.path]);
  }

  // Edits the review file and what Prereview keeps of the plan together, so the views never show one without the other.
  // The edit gets the record as it is when the file is read, after any edit queued before it.
  private async update(edit: (doc: ReviewDocument, record: PlanRecord | undefined) => PlanRecord | undefined): Promise<void> {
    const { review } = this;
    let before: { record?: PlanRecord } | undefined;
    try {
      await review.update((doc) => {
        const { record } = this;
        this.record = edit(doc, record);
        before = { record };
      });
    } catch (e) {
      // The file may not have been written
      if (before) this.record = before.record;
      throw e;
    }
    void review.state.update(planKey(review.filePath), this.record);
  }
}
