import * as vscode from 'vscode';
import { ChangedFile } from './git';
import { AGENT_PROMPT, PLAN_PROMPT, PlanPhase, REVIEW_AGENT_PROMPT, Step, WALKTHROUGH_PROMPT, agentPrompt } from './model';
import { Review } from './review';
import { handoffKey } from './state';
import { SavedRecord, StepRecord, followedRecord, walkthroughState } from './walkthrough';

// What an agent is asked to do with the review: answer it, review the changes before the reviewer does, explain them in a
// walkthrough, or plan them before making them
export type Prompt = 'agent' | 'reviewAgent' | 'walkthrough' | 'plan';

// The version of each file when the review was handed to the agent, what each step said then, and the plan's phase
interface HandoffRecord {
  at: string;
  ids: Record<string, string>;
  steps?: Record<string, SavedRecord>;
  plan?: PlanPhase;
}

// The review going to an agent, and what the agent changed since
export class Handoff {
  private last?: HandoffRecord;

  constructor(private readonly review: Review) {
    this.last = review.state.get(handoffKey(review.filePath));
  }

  // When the review was last handed to the agent
  get at(): string | undefined {
    return this.last?.at;
  }

  // What to send the agent, or an error if that doesn't fit the review now
  prompt(kind: Prompt): string {
    const { data, filePath, plan } = this.review;
    const setting = (name: string) => vscode.workspace.getConfiguration('prereview').get<string>(name);
    const state = walkthroughState(data);
    switch (kind) {
      case 'agent':
        return agentPrompt(setting('agentPrompt') || AGENT_PROMPT, filePath);
      case 'reviewAgent':
        // It would flag every step of the plan, none of which is built yet
        if (plan.phase === 'draft') throw new Error('The plan is still a draft, with no code built from it to review.');
        return agentPrompt(setting('reviewAgentPrompt') || REVIEW_AGENT_PROMPT, filePath);
      case 'walkthrough':
        if (plan.phase) throw new Error("The review starts from the agent's plan, which is its walkthrough.");
        if (state === 'unsafeNames') throw new Error("Prereview doesn't offer the walkthrough prompt for branch names with characters a shell treats specially.");
        if (state !== 'none') throw new Error('The review already has a walkthrough.');
        return agentPrompt(WALKTHROUGH_PROMPT, filePath);
      case 'plan':
        if (state === 'unsafeNames') throw new Error("Prereview doesn't offer the plan prompt for branch names with characters a shell treats specially.");
        if (state !== 'none') throw new Error(data.plan ? 'The review already has a plan.' : 'The review already has a walkthrough.');
        return agentPrompt(PLAN_PROMPT, filePath);
    }
  }

  // Gets the review file ready for the agent this prompt is for. Only the agent that answers the review changes the code
  // next, so only for it the files are noted, to compare with later.
  async prepare(kind: Prompt): Promise<void> {
    const { review } = this;
    switch (kind) {
      case 'agent':
        return this.take();
      // With this version's instructions, which a file from an older one lacks, and the lines every thread and
      // walkthrough entry is on now
      case 'reviewAgent':
        if (!review.fileError) await review.progress.writeEntryLines();
        return;
      // With an empty walkthrough to fill in, and the instructions on how
      case 'walkthrough':
        return review.update((doc) => doc.addWalkthrough());
      case 'plan':
        return review.plan.ask();
    }
  }

  // Notes every file as it is now, when the review goes to the agent, to show later what the agent changed
  private async take(): Promise<void> {
    const { review } = this;
    const { plan, progress } = review;
    await review.catchUp();
    // A file the agent would read out-of-date instructions or missing step ids in is written again, as is one whose
    // `plan` the agent dropped
    const lost = !review.data.plan && plan.phase;
    await ((review.data.rewrite || lost) && !review.fileError ? review.update((doc) => lost && doc.setPlan(lost)) : review.syncLines());
    // The round that builds an approved plan, the first hand-off since the file says it is approved, changes the code
    // under every step, so its steps get no records to be flagged against
    const phase = plan.phase;
    const building = phase === 'approved' && this.last?.plan !== 'approved';
    const { files } = review;
    // Without knowing what changed so far, all of it would show as changed since
    if (review.changesError !== undefined && !files.length) return;
    const noted = await review.noteVersions(files);
    const ids = Object.fromEntries(files.map((f) => [f.path, noted.get(f.path) ?? review.blobs.get(f.path) ?? '']));
    const steps = await progress.records(ids);
    this.save({ at: new Date().toISOString(), ids, steps: building ? {} : steps, ...(phase ? { plan: phase } : {}) });
    await progress.followMarks();
  }

  // What a step said at the last hand-off, and where its entries were
  record(id: string): SavedRecord | undefined {
    return this.last?.steps?.[id];
  }

  // Notes that the entries of these steps are now written in the file as given, so they are followed from their records
  // as before
  rewritten(entries: Map<string, string>): void {
    const steps = { ...this.last!.steps };
    for (const [id, written] of entries) steps[id] = { ...(steps[id] as StepRecord), written };
    this.save({ ...this.last!, steps });
  }

  // The title a step had at the hand-off, for threads about a step that is gone since
  stepTitle(id: string): string | undefined {
    return this.record(id)?.title || this.review.plan.approval?.steps.find((s) => s.id === id)?.title || undefined;
  }

  // Files the agent changed since the review was last handed to it, also ones it changed back to their base
  // version, which have left the diff
  changedFiles(): ChangedFile[] {
    if (!this.last) return [];
    const { ids } = this.last;
    const { files, blobs } = this.review;
    const paths = new Set(files.map((f) => f.path));
    const gone = Object.keys(ids).filter((p) => !paths.has(p));
    return [...files.filter((f) => blobs.get(f.path) !== ids[f.path]), ...gone.map((p): ChangedFile => ({ path: p, oldPath: p, status: 'M' }))];
  }

  // A file as it was at the hand-off, next to the current one
  uris(file: ChangedFile): [vscode.Uri, vscode.Uri] | undefined {
    return this.last && this.review.sinceUris(file.path, this.last.ids[file.path]);
  }

  // A file as it was when the agent last described the step, next to the current one
  describedUris(step: Step, file: string): [vscode.Uri, vscode.Uri] {
    return this.review.sinceUris(file, followedRecord(this.record(step.id))?.described[file] ?? this.last?.ids[file]);
  }

  private save(last: HandoffRecord): void {
    this.last = last;
    void this.review.state.update(handoffKey(this.review.filePath), last);
  }
}
