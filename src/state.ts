import * as vscode from 'vscode';

// What VS Code keeps for Prereview about a review, by the path of its file

export function viewedKey(filePath: string): string {
  return `prereview.viewed:${filePath}`;
}

export function anchorsKey(filePath: string): string {
  return `prereview.anchors:${filePath}`;
}

export function lastReadKey(filePath: string): string {
  return `prereview.lastRead:${filePath}`;
}

export function seenKey(filePath: string): string {
  return `prereview.seen:${filePath}`;
}

export function readKey(filePath: string): string {
  return `prereview.read:${filePath}`;
}

export function commentedKey(filePath: string): string {
  return `prereview.commented:${filePath}`;
}

export function handoffKey(filePath: string): string {
  return `prereview.handoff:${filePath}`;
}

// The steps the reviewer marked reviewed
export function stepsKey(filePath: string): string {
  return `prereview.steps:${filePath}`;
}

// Where the walkthrough tour is
export function tourKey(filePath: string): string {
  return `prereview.tour:${filePath}`;
}

// The code version each reported check was first seen on
export function checkReportsKey(filePath: string): string {
  return `prereview.checkReports:${filePath}`;
}

// The reviewer's runs of checks
export function checkRunsKey(filePath: string): string {
  return `prereview.checkRuns:${filePath}`;
}

// The commands the reviewer approved to run, and what they were approved for
export function checkApprovalsKey(filePath: string): string {
  return `prereview.checkApprovals:${filePath}`;
}

// The commands the reviewer pinned in a repository, which every review of it shows and Run checks runs
export function checkPinsKey(root: string): string {
  return `prereview.checkPins:${root}`;
}

// What Prereview keeps of the agent's plan
export function planKey(filePath: string): string {
  return `prereview.plan:${filePath}`;
}

export function clearState(filePath: string, state: vscode.Memento): void {
  const keys = [viewedKey, anchorsKey, lastReadKey, seenKey, readKey, commentedKey, handoffKey, stepsKey, tourKey, checkReportsKey, checkRunsKey, checkApprovalsKey, planKey].map((key) => key(filePath));
  for (const key of keys) void state.update(key, undefined);
}
