# Changelog

## 0.1.4

- Walkthroughs can explain a step with a flow, a sequence or a table of cases. Prereview marks what the change does to the code each box, message or cell points at, and a flow the change adds to or removes from can be shown as the code was, as it is, or both. Follow one case through a flow or sequence. A table row can judge its case better, the same or worse, name the test that pins it and explain it, and a test run can show the values it held at each stop. Ask the agent about a step, and the step it adds to answer comes back into the tour. The walkthrough maps every change to its step, lists the unchanged code that calls what changed, and, from a check's coverage, which changed lines the tests ran. Decisions the agent leaves to you are listed under **Decide**, and choosing one sends that choice as a comment on the code.
- The overview is split into **Conversation**, **Files**, **Walkthrough**, **Checks** and **Plan**. **Finish review** and **Send to agent terminal** are in the **⋯** menu. Closing a review tab puts focus back where it was.
- A workspace with several Git repositories can review each of them. **New Review** asks which one, and each review stays listed under its own checkout.

## 0.1.3

- A rewritten README, and a changelog that covers every release. The extension is the same as in 0.1.2.

## 0.1.2

- Prereview is now also on Open VSX, for Cursor, VSCodium and other editors that install extensions from there. The extension is the same as in 0.1.1.

## 0.1.1

- Walkthroughs: ask the agent to explain a large change in steps, then tour it stop by stop with the agent's notes next to the code. Prereview lists the changes no step covers, flags steps whose code changed since the agent described them, and hints which changes look like only renames, whitespace, identical edits or moved code. Steps follow their code across rounds, Changed Files can group the files by step, and Copy as Markdown includes the walkthrough.
- Checks: see how the agent says it verified the change, and which of its results are out of date. Run the commands yourself as VS Code tasks, after approving each one once per review, and pin commands to run in every review of a repository. Copy as Markdown lists the checks, and the Finish dialog and the status bar say when one fails.
- Plans: ask the agent for a plan before it writes code, comment on it and approve it, then see which steps the code doesn't build, which changed since you approved them, and which the plan didn't have.
- Undo a resolve, a viewed tick or a step marked reviewed with Cmd/Ctrl+Z.
- Review the changes in a checked-out submodule.
- Text an agent controls, such as a worktree path or a branch name in the review file, can no longer run a command through Send to Agent Terminal or a link in a notification, and files marked skip-worktree or assume-unchanged can no longer hide changes from the review.
- Comments, viewed ticks and clicks in Changed Files no longer wait for git, or for round trips over Remote-SSH.

## 0.1.0

First release.

- Review a branch or your working tree against a base branch, including an agent's worktree and its uncommitted changes. Branches checked out in other worktrees are offered as one-click reviews.
- Comment on lines, ranges, whole files, deleted lines, and the change as a whole. Threads stay attached as the code moves.
- Mark how much a comment matters with `nit:`, `question:` or `blocking:`, and propose code in a `suggestion` block.
- Send the review to any coding agent by copying a prompt or sending it to the agent's terminal, and see replies appear in the overview and in the diff.
- Let a review agent comment on the change first, and choose which of its comments the agent that made the change takes up.
- Track which files you have viewed, and open just the changes made since then, or since you handed the review to the agent.
- Keep several reviews at once. A badge counts the threads waiting on you.
- Copy a review as Markdown, for example for a pull request's description.
