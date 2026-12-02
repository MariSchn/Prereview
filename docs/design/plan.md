# Plan review

## In short

- **What.** Before it changes the code, the agent writes its plan into the review file as the walkthrough's steps. You comment on steps and on the plan as a whole, the agent revises it in rounds as it addresses threads today, and you approve it. Approval keeps what each step says and the version of each file you had viewed, such as tests you asked for first. The agent then builds the plan and points each step at its code, so the plan becomes the change's walkthrough, and Prereview holds the code to it: steps with no change under them since the approval (**Not built**), steps whose text changed since you approved them (**Changed since approved**, with what changed), steps added after approval, steps dropped, changes no step covers (**Not in the walkthrough**, as today) and approved files that changed since.
- **Why.** An agent's costliest failure is the wrong approach or scope, which a line-by-line review finds last. Agents plan already, but their plans are reviewed in a chat box, and nothing checks the code against them afterwards.
- **How it fits.** The plan is the walkthrough, written first. The card, step comments, notes at the code, tour and coverage work on it as they are, and once it is built no walkthrough round is needed. Asking for the plan and approving it are your comments in one general thread, so each round ends with the agent's reply and the existing turns, badge and prompts carry the flow. The agent writes; Prereview checks what it can; what you approved is Prereview's own record, which the agent can't change.
- **What it can't do.** Tell whether a step's code does what the step says (only you can), or stop the agent from changing code before approval or from building something else; it shows both instead.
- **Stages.** 1, ask for a plan, comment on it and approve it (M). 2, hold the code to the approved plan (M).

## 1. Principles

1. **Agents plan, Prereview checks.** What you approved, what changed in it since, which steps have code and which approved files changed are Prereview's facts, from its own record and git.
2. **Hints, never gates.** Nothing stops the agent from changing code before approval or from deviating; Prereview shows where it did.
3. **One structure.** A plan is a walkthrough written before the code. Nothing maps one onto the other, and nothing is written twice.
4. **Turns come from threads.** The request and the approval are comments, so whose turn it is works as for any thread.
5. **Nothing changes without a plan.** A review file without `plan` works as today.

## 2. The flow

1. Start a review on the branch, worktree or working tree the agent will work in. It may have no changes yet.
2. Ask for a plan: in the overview of a review without changes, or **Copy Plan Prompt for Agent** in the command palette, then paste the prompt into the agent with the task, or send it to the agent's terminal. Prereview writes `"plan": "draft"`, an empty walkthrough, and your general comment asking for the plan. You can add the task to that thread.
3. The agent writes its steps: what it will change and why, the lines it will change as they are now and the files it will add, and in `attention` what it wants you to weigh in on. It changes no code, apart from what you asked for first, such as tests, and replies in the thread.
4. The overview shows the plan in the walkthrough card. Comment on a step or on the plan as a whole, and hand the review back as today. The agent revises its steps and replies; **Note updated** marks the steps it rewrote.
5. **Approve plan.** Prereview keeps the approval, writes `"plan": "approved"`, and replies in the thread that you approve the plan and the agent should build it, which makes it the agent's turn. Hand the review back.
6. The agent builds it, keeping each step's id, and the title and body of each step it builds as planned, and points the entries at the changes. Where it builds a step differently it changes the step and says why; work the plan didn't have goes in new steps; a step it didn't build stays, saying why. It replies in the thread.
7. You review the code as today, with the plan as the walkthrough and Prereview's facts on it. **Reopen plan** goes back to a draft and forgets the approval. It takes the approval comment back if the agent hasn't answered it, and otherwise replies that the plan is a draft again, so whose turn it is stays right.

## 3. The review file

```json
{
  "agentInstructions": "…",
  "title": "Add discount codes to the cart",
  "description": "…",
  "base": "main",
  "target": "agent/discount-codes",
  "plan": "approved",
  "threads": [
    {
      "id": "94ce9c12",
      "resolved": false,
      "comments": [
        { "author": "reviewer", "body": "Please plan this change before you make it, as this file explains, and reply here once the plan is ready." },
        { "author": "agent", "body": "The plan is ready: four steps." },
        { "author": "reviewer", "body": "I approve the plan. Please build it as this file explains, and reply here once it is built." }
      ]
    }
  ],
  "walkthrough": { "steps": [ … ] }
}
```

- **`plan`** is `"draft"` or `"approved"`, and only Prereview writes it. Any other value reads as `"draft"`. The file decides the phase, so a review open in two windows, such as the main checkout's and the agent's worktree's, agrees on it. If an agent drops the key, the phase Prereview kept stands and the next hand-off writes it back; Prereview never overwrites a value the file has.
- **Steps** are the walkthrough's (its design, section 2). In a draft, entries point at the lines as they are now and name the files to add, which don't exist yet.
- **Instructions.** A file with `plan` gets `PLAN_INSTRUCTIONS` in front of the walkthrough's. In a draft they come before everything after them, which is about code: no code apart from what you asked for first, `checks` left alone, threads answered in the plan. Once approved, the rest applies, with the title and body of each step built as planned kept as they are, so that **Changed since approved** means a change. They add 1,209 characters, to 7,585 for a file with a plan.
- **Prompt.** "Before you change any code, write your plan into the code review in `${path}`, and fill in its title and description. The file explains how. Then stop: build the plan only once the reviewer approves it and hands the review back to you." An agent told to wait for the approval watched the file for it in a loop instead of ending its turn, in the trial (section 7). Like the walkthrough prompt, it has no setting, and Prereview doesn't offer it for branch names a shell treats specially, as the walkthrough's instructions have the agent type them into git commands. A review with a plan isn't offered the walkthrough prompt: its plan is its walkthrough.
- **After approval** the hand-off uses the usual prompt.

## 4. What Prereview keeps and works out

- **Its record** (workspace state, `prereview.plan:<file>`, cleared by Finish like the others): the thread the plan was asked for in, and the approval: when, each step's id, title, body and `attention` in order, the blob id of each changed file, written to the object store as a hand-off's are, and which of those files you had viewed. Only those were approved: files you hadn't viewed, such as changes made before the plan, are used to tell what changed since the approval, never flagged as approved files that changed. Without a record, as in another window, an approved plan says it wasn't approved there and isn't compared with anything.
- **Approve** compares the plan in the file, as it writes the approval, with the one the overview showed, and refuses if they differ, so an agent edit that arrives as you click isn't approved unread. A plan the file already says is approved isn't approved again, so a double click adds one comment.
- **An approval holds** while the comment that made it is the file's latest approval. Approved again from another window, the plan is no longer the one this window approved, and isn't compared with it.
- **The round that builds the plan**, the first hand-off since the file says the plan is approved, takes no step records: building changes the code under every step, which would otherwise flag each step whose text the agent kept as **Changed since described**. Each hand-off keeps the plan's phase to tell, so this holds in every window. From the next hand-off on, steps are followed as in any walkthrough.
- **Not built** (stage 2): an approved step with no change under its entries since the approval: no hunk it claims has lines added, or lines removed inside or next to it, since then, and no file it claims a hunk in was unchanged at approval. Changes made before the plan don't build a step, but a step whose every entry has changes, all in files you had viewed at approval, such as tests asked for first, was built before the approval and counts as built. A step naming a generated or lock file, which no step claims hunks in, counts once the file changed. **Ask the agent to fix the walkthrough** asks about the steps not built, except those whose text changed since the approval, which say themselves why.
- **Changed since approved** (stage 2): an approved step whose title, body or `attention` differs from the approval. The card shows the approved text and the current text as a diff. Entries aren't compared: building the plan changes them.
- **Not in the approved plan** (stage 2): a step the approval doesn't have.
- **Dropped from the plan** (stage 2): an approved step no longer in the file, by its approved title; none while the walkthrough can't be read.
- **Approved files changed since** (stage 2): a file in the approval whose version differs now, with **Show changes since approved**. This is what keeps tests written first as you approved them.
- **Not in the walkthrough**: as today.

## 5. In the overview

- **A review without changes** offers the plan prompt in its empty state, with Copy and Send to agent terminal. Once asked, the card's row says the agent was asked for a plan.
- **The card head** says the agent wrote a plan, with **Draft** or **Approved**. A draft offers **Approve plan**; an approved plan says when you approved it, or that it wasn't approved in this window, and offers **Reopen plan**, which asks first.
- **Entries in a draft**: one in a file that doesn't exist yet says **new file**; one in an unchanged file or on unchanged lines has no flag, since nothing is built yet. A draft has no tour, and its steps have no **Mark reviewed**, so reading a plan never marks its steps reviewed.
- **The status card** follows the threads. A draft that no thread is waiting on is **Plan ready for review**, with Approve plan.
- **Without changes**, a plan still gets the comment box, and the empty state asks for comments on its steps. A draft doesn't offer a review agent anywhere, as it would flag every step not built yet.
- **Stage 2** adds a summary under the card head ("3 of 5 approved steps built · 1 changed · 1 added · 1 dropped"), the pills on steps, the approved text's diff in a changed step, **Dropped from the plan**, the approved files changed since, and the same facts in Copy as Markdown.

## 6. Stages

1. **Ask, comment, approve** (M): `plan` in the model and the instructions, the prompt and its commands, the request and approval comments, the record, Approve and Reopen, the card head, draft entries, status card and empty states, README, and a trial of the instructions with an agent on a small repository, through both phases.
2. **Hold the code to it** (M): the facts in section 4, their place in the card and in Copy as Markdown.

The trial of the instructions is in section 7.

## 7. Trial

Three rounds on a small Python repository, a cart with tests and a CI workflow, reviewed as a working tree. Each round was a new Claude session in the agent's place, with nothing but the file to go on; Prereview's own code played the reviewer between rounds.

1. **Plan** (the task with the plan prompt): two steps, each with a body, entries on the lines it would change, and a question for the reviewer in `attention`; title and description filled in; no code changed, `checks` left alone, and a reply in the request thread. With the first version of the prompt, which ended "Then wait until the reviewer approves the plan", the agent started a loop that watched the file for the approval for up to 30 minutes instead of ending its turn; the prompt now says to stop.
2. **Revise** (a comment on a step, the usual prompt): the agent changed that step and replied, and changed no code; the step showed **Note updated**.
3. **Build** (approved, the usual prompt): 10 tests passing, 8 of them new. Every step kept its id, title and body, with its entries on the new lines; no change was outside a step; `checks` held the test run; the agent replied in the thread. No step was flagged as Changed since described, Not built or Changed since approved.

Not tried: Codex, Cursor, and an agent that keeps one session across the rounds.

## 8. Limits

- Prereview can't check that a step's code does what the step says.
- Not built is worked out from lines changed since the approval; a step whose changes are only under other steps' entries shows as Not built, with **points at unchanged lines** on its entries where they are on code that didn't change.
- An agent can ignore a draft and change code early; the changes show as in any review, and Prereview doesn't call them out separately, since tests asked for first look the same.
- An approved plan in a window that didn't approve it has nothing to be compared with.

## 9. Cut

- **A plan separate from the walkthrough, mapped to its steps:** two structures, a mapping the agent has to keep, and a walkthrough round after the build.
- **A Markdown plan file with line comments:** the walkthrough design cut a Markdown walkthrough for its second watcher and heading-based ids; a comment on a step can quote the part it is about.
- **Plan-specific statuses for whose turn it is:** the request and approval comments make the existing turns, badge and prompts work; only a draft nobody waits on gets a status of its own.
- **Prereview's record deciding the phase:** workspace state is per window, so a second window would undo an approval in the file at its next hand-off.
- **Approving every changed file:** changes made before the plan, or code the agent wrote early, weren't reviewed; only the files you viewed are.
- **Blocking code changes before approval:** Prereview can't, and showing them is enough.
- **Re-approving to clear the flags, and Approve in undo:** Reopen and approve again do both.
- **A review agent for plans:** a later idea, if wanted.
