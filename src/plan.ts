import { createHash } from 'crypto';
import { Step } from './model';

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
