import { createHash } from 'crypto';
import { Step, lineMap } from './model';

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
