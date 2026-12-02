# Agent walkthrough

## In short

- **What it is.** On request, the agent that made a change writes a walkthrough into the review file: steps in reading order, each with how and why and the code it covers (whole files or line ranges, each with an optional one-line note), an optional "look closely" note, and a `mechanical` flag with the renames it makes.
- **To decide.** Whether to build 1a and run the trials first (recommended), and the six open questions in section 10, chiefly the walkthrough round's cost (2; recommended: keep the full text, and the 1a trials' tokens and wall time settle it) and what Cmd/Ctrl+Alt+V does in the tour (3; recommended: Next Stop on the tour's current stop, Mark as Viewed and Open Next elsewhere, with the title bar showing which). The author runs the trials on their own accounts, about 37 agent runs (34 if only the walkthrough is built, 12 if only checks is) plus the review comments that drive round 2; the implementer supplies the trial build and the measuring scripts.
- **How it works.** Prereview shows it as a card in the overview, puts the overview's files card and file-by-file navigation in its reading order, and from Stage 2 tours the normal review diffs stop by stop, with the step's note at the code. It checks the walkthrough instead of trusting it: every change in the review's diff outside lock and generated files, which are counted under Generated, is claimed by a step or listed under "Not in the walkthrough", by hunk if the trials show it pays, otherwise by file; a step whose code changed since the agent described it is flagged; and mechanical steps get Prereview's hints on their changes, which are only hints: their code is read like any other. Verification stays in the checks design's `checks` list, shown here as one row.
- **Only when asked.** The walkthrough prompt adds the `walkthrough` key. Files without it get no walkthrough text; files with it carry 1,974 more characters of instructions (+72% of today's, +45% with checks).
- **What it can't do.** Check the prose: only the reviewer and the review agent catch a wrong explanation. Until Stage 3, claims in later rounds are approximate, and stale flags are per file and last one round. Its hints on mechanical steps are no confirmation, and it can't tell about moved or regenerated code, changed line breaks, renames it can't check (5.4), whitespace inside strings, or whitespace changes in `.jsx` and `.tsx` or outside C-family, Java, C#, Go, Rust, JavaScript, TypeScript, JSON and CSS. Notes are untested in VS Code 1.99 and Cursor until the Stage 2 spike.
- **Stages.** 1a, a read-only map (L, about 900 lines with tests), with trials by Claude Code, Codex and Cursor, shared with the checks design, before its card is built. 1b, hunk coverage and stale steps (L, about 1,100). 2, the tour (L, about 1,000). 3, entries that follow their code (M, about 600; only if the trials show drift). 4, hints on mechanical steps (M, about 450; only if agents mark mechanical steps). 5, polish (S to M per item).

## What I checked

- **Code:** every file:line against main at ffda1c2. **VS Code APIs:** against @types/vscode 1.99.1 (engine ^1.99.0).
- **VS Code 1.147 (installed):** keybindings, `!(…)` in when clauses, `vscode.changes`, the + toggling the threads on its line, file-level threads showing above line 1, the clamp on `diffEditor.hideUnchangedRegions.contextLineCount`, multi-diffs always hiding unchanged regions with 3 context lines, a `collapsibleState` set to its current value being ignored, and `diffEditor.ignoreTrimWhitespace` defaulting to on.
- **git 2.54.0, in a throwaway repository:** the `-U0` output and overrides in sections 3 and 5.1, the agent's diff command, also for a branch checked out nowhere and with several merge bases, edits to skip-worktree files missing from `git diff`, the fsmonitor hook and clean filters that 5.1's flags stop, 5.4's `git grep`, and shell characters in branch names.
- **This repository's 19 merged PRs:** the hunk counts, diff sizes and pure deletions in sections 3 and 8.
- **node, make and Ruby's YAML:** the line-break and trailing-space cases in 5.4.
- **Instruction lengths:** measured with a script from today's `AGENT_INSTRUCTIONS` and the exact texts of both designs, inserted where they say.
- **Not checked:** VS Code 1.99 and Cursor (neither is installed; the Stage 2 spike covers them), git's pager in a terminal (from git's documentation), git before 2.41 (that `--attr-source` came in 2.41 is from git's release notes), and agent behavior (running agents would use the author's accounts; the 1a trials cover it). Code Runner's Ctrl+Alt+N is from its published manifest, not an install.

## 1. Principles

1. **The agent writes only what needs its knowledge** (section 2); Prereview works out everything it can check (reading order, sizes, coverage, staleness, mechanical claims, progress) and never writes it to the file, so nothing is written twice and nothing checkable is taken on trust. The summary stays in `description`, questions are threads, and verification is `checks`, shown as counts; for what else was left out, see section 11.
2. **It directs attention and never hides code.** Stops open the normal full-file review diffs, every hunk outside lock and generated files, which are counted under Generated, is in a step or in "Not in the walkthrough", and nothing is skipped: Prereview's hints on mechanical steps never take code out of the reading.
3. **Notes are information, threads are conversation.** Nothing in the walkthrough waits on the reviewer or counts in the badge; notes have no reply box.
4. **It is one local file, written when asked.** Any agent that can edit JSON can write it, a half-written file is tolerated as today (the last good read stays, src/review.ts:239-250, 776-784), and a review without one is the same as today.

## 2. Format

The agent writes it like this; Prereview pretty-prints it on its next write. `checks` is the checks design's, shown because the card summarizes it.

```json
{
  "agentInstructions": "…",
  "title": "Add discount codes to the cart",
  "description": "Customers can enter one discount code at checkout. A code takes a percentage or a fixed amount off, with an optional minimum total and expiry date.",
  "base": "main",
  "target": "agent/discount-codes",
  "threads": [
    {
      "id": "a1c9e0f2",
      "step": "cart",
      "resolved": false,
      "comments": [
        { "id": "5b7d01aa", "author": "reviewer", "body": "question: Product wants codes to stack later. How hard is that with one code per cart?", "createdAt": "2026-11-30T11:02:00.000Z" }
      ]
    }
  ],
  "walkthrough": {
    "steps": [
      {
        "id": "model",
        "title": "A discount code and its rules",
        "body": "`DiscountCode` is a percentage or a fixed amount, with an optional `minTotal` and `expiresAt`. All rules live in `isApplicable()`, so the cart and the endpoint don't repeat them.",
        "code": [
          { "file": "src/models/discount.ts", "note": "The type and isApplicable()" },
          "src/models/index.ts",
          { "file": "test/discount.test.ts", "note": "Expiry at the boundary, minimum total" }
        ]
      },
      {
        "id": "cart",
        "title": "The cart applies one code",
        "body": "A cart holds at most one code; applying another replaces it. `total()` takes the discount off after tax. Money math now uses decimal.js instead of floats, hence the new dependency.",
        "attention": "The discount is rounded half-up to cents once, after tax (`src/cart.ts:71`). Before, each line was rounded. I found no spec for this.",
        "code": [
          { "file": "src/cart.ts", "startLine": 40, "endLine": 96, "note": "applyDiscount(), removeDiscount() and the new total()" },
          "src/pricing.ts:12-41",
          { "file": "package.json", "startLine": 24, "endLine": 24, "note": "Adds decimal.js" },
          "test/cart.test.ts:180-262"
        ]
      },
      {
        "id": "checkout",
        "title": "Checkout accepts a code",
        "body": "`POST /checkout` takes an optional `code`. An unknown, expired or inapplicable code returns 422 with a reason the client already shows, and no order is created.",
        "code": [
          "src/api/schema.ts:8-15",
          { "file": "src/api/checkout.ts", "startLine": 22, "endLine": 61, "note": "Looks up and applies the code before the order is created" },
          { "file": "src/cart.ts", "startLine": 131, "endLine": 140, "note": "toOrder() records the code and the amount taken off" },
          "test/api/checkout.test.ts"
        ]
      },
      {
        "id": "docs",
        "title": "How to add a code",
        "body": "Codes come from `data/discounts.json` for now; there is no admin UI.",
        "code": ["README.md:88-121", "data/discounts.json"]
      },
      {
        "id": "rename",
        "title": "Rename formatPrice to formatMoney",
        "body": "It formats discounts too now. No behavior change.",
        "mechanical": true,
        "renames": { "formatPrice": "formatMoney" },
        "code": ["src/utils/money.ts", "src/ui/CartView.tsx", "src/ui/OrderSummary.tsx", "src/emails/receipt.ts", "src/cart.ts:3"]
      }
    ]
  },
  "checks": [
    { "name": "Types", "command": "npm run typecheck", "result": "passed", "ranAt": "2026-11-30T10:41:52Z" },
    { "name": "Tests", "command": "npm test", "result": "passed", "note": "212 tests, 19 of them new", "ranAt": "2026-11-30T10:42:40Z" },
    { "name": "Lint", "command": "npm run lint", "result": "passed", "ranAt": "2026-11-30T10:42:58Z" },
    { "name": "E2E", "command": "npm run e2e", "result": "not run", "note": "Needs STAGING_API_TOKEN and Playwright browsers; CI runs it." },
    { "name": "Discount API by hand", "result": "passed", "note": "curl POST /checkout with SPRING10, then with an expired code: 10% off, then 422", "ranAt": "2026-11-30T10:44:10Z" },
    { "name": "Checkout in the browser", "result": "not run", "note": "npm run dev, add any item, enter SPRING10" }
  ]
}
```

**What Prereview finds here** (the stage that adds each finding in brackets)
- **`package-lock.json`** is a lock file (src/git.ts:18-29), so it needs no step.
- **`src/legacy/promo.ts`** (+3 −1) is in no step (1a).
- **`src/api/checkout.ts:140-141`** also raises a rate limit from 10 to 100. Step `checkout` names the file, but no entry covers those lines, so the hunk is "Not in the walkthrough" (1b).
- **`src/emails/receipt.ts:18`** also drops the currency symbol, so Prereview can't tell about that hunk ("more than the declared renames") and shows it as a diff (4); the changes in `money.ts`, `CartView.tsx` and `OrderSummary.tsx` look like only the declared renames. All of them are read.
- **`checks`**, the checks design's example, makes the Verification row read "4 reported · 2 not run" (1a, once checks stage 1 exists).

**Fields**

| Field | Values | Meaning |
|---|---|---|
| `walkthrough.steps[]` | array | The reading order |
| `id` | short slug; a number is read as its string | Stable across rounds; step marks, step threads and Prereview's records refer to it |
| `title` | string | What this part does |
| `body` | markdown string | How and why |
| `code[]` | `"path"`, `"path:n"`, `"path:start-end"`, or `{file, startLine?, endLine?, note?}` | The code the step explains, with line numbers of the file as it is now: the + side of the `-U0` diff section 3 names. A bare path means all of the file's changes; deleted, binary, empty, untracked, mode-only and only renamed files are named by path; an unchanged file is context. A file can be in several steps. |
| `attention` | string, optional | What needs a careful look, or what the agent is unsure of |
| `mechanical` | `true`, optional | The step only renames, moves, reformats or regenerates code |
| `renames` | `{"<old name>": "<new name>"}`, optional | Identifiers a mechanical step renames; Prereview checks them, as a hint (Stage 4) |
| `threads[].step` | step id, optional | The thread is about that step; without `file`, about the step as a whole |

Entries have no `side` (section 11).

**Reading it** (tolerant, like threads, src/model.ts:292-332)
- **1a reads the documented forms only**, plus absolute paths inside the repository (`repoPath`, src/model.ts:450-461), line numbers as digit strings (`lineNumber`, src/model.ts:445-448), numeric ids (`String(id)`), and line 0 as 1 (an agent that copies `+0,0` from a deletion at the top of a file, `@@ -1 +0,0 @@`, writes it, and `lineNumber` rejects it).
- **Anything else is unreadable:** an entry in another form, or a step that isn't an object, is skipped, counted ("1 step can't be read", as `unreadable` does for threads, src/model.ts:291-299, 339) and left in the file. A malformed field of a step, such as a `title` that isn't a string, drops only that field. A broken walkthrough never hides threads.
- **Never whole-file by accident.** An object entry is unreadable when a line value is present but isn't a non-negative integer or digit string (such as `"40-96"`), when it has `endLine` without `startLine`, or when it has no valid `startLine` and keys other than `file`, `startLine`, `endLine` and `note` (such as `lines`): a thread like that becomes whole-file (src/model.ts:301, 326, 445-448), and an entry would then claim every hunk of its file. With a valid `startLine`, other keys (such as `side`) are ignored and kept. Any entry whose start is after its end, such as `src/x.ts:6-0` from misreading `+6,0`, is unreadable too.
- **Ids and titles.** A missing `id` becomes a hash of the title (`hashId`, src/model.ts:482-484), with a suffix for duplicates, written back on Prereview's next write as for thread ids (src/model.ts:400-408) and at the next hand-off (section 3), so the agent sees it before it next retitles the step. A missing title becomes "Step n".
- **`step` on threads** is read in the thread loop, numbers included; `addThread` (src/model.ts:343-349, src/review.ts:352-359) takes it from 1b.
- **1b adds the shapes the trials record**, such as `#L12-L30` and `:L12`, the old path of a renamed file, text as an array of lines, and a `walkthrough` written as an array of steps.

**Writing it**
- **Position.** `ReviewDocument.toString` (src/model.ts:386-398) writes `walkthrough` as read, with ids filled in, right after `threads` (open question 1). Unknown keys already go after `threads` (src/model.ts:395); the explicit key fixes its place ahead of others such as `checks`.
- **Skeleton.** Only the walkthrough prompt adds `"walkthrough": {"steps": []}`, and only to a file without the key, so the agent copies the exact key name into one targeted edit. New review files (`serializeReview`, src/model.ts:463-476) and files without the key are written as today (section 3).
- A walkthrough that can't be read, such as an array of steps, stays as it is, and the overview says so (4.1). Prereview writes nothing else into the walkthrough: no line numbers, no flags.
- **Types.** `Thread.step?` (src/model.ts:21-32) and `ReviewData.walkthrough?` (src/model.ts:34-42), with `Step` and `CodeRef`; optional, so the literal `ReviewData`s at src/review.ts:112 and 249 and src/reviewsView.ts:50 stay as they are.

**Size.** The example's walkthrough is about 2.6 KB as written and 3 KB pretty-printed at its depth in the file (5 steps, 18 entries); a 40-file change with 10 steps and about 50 entries, about 6 KB and 7 KB.

## 3. Who writes it, and when

| Who | Writes | When |
|---|---|---|
| Agent that made the change | Title, description, walkthrough | When asked (below); then in every round that changes code, updating the affected steps, line numbers included, putting new changes in a step, and keeping their ids |
| Review agent | `step` threads on misdescribed steps; never the walkthrough | When asked to review |
| Reviewer | Threads and ticks; never the walkthrough | Any time |
| Prereview | The skeleton (walkthrough prompt), missing step ids; from Stage 5, the lines of entries whose code moved | On its own writes; the lines only at a hand-off and before a review agent reads |

**Only when asked.** Not by default at the first hand-off (section 11). Agents opening reviews themselves, a separate idea, could add the key for a large change.

**The key is the switch.** The skeleton and the walkthrough instructions go only into files where the walkthrough prompt was used or that have a `walkthrough` key; other files get no walkthrough text and behave as today. No setting (section 11); the empty row offers the prompt without nagging (4.1). If an agent deletes the key, Prereview's next write drops the walkthrough instructions.

**The walkthrough prompt**
- **Text** (`WALKTHROUGH_PROMPT`, next to the other two prompts, src/model.ts:97-101; unlike them, no setting), from checks stage 1 on: "Write the walkthrough for the code review in ${path}, and fill in its title, description and checks if they are empty. The file explains how. Do not change the code. Leave the existing threads as they are." Before checks stage 1: "fill in its title and description if they are empty".
- **"checks":** in this round the checks paragraph already asks for the report ("if `checks` is empty"), and the prompt names `checks` from checks stage 1 on, always, so no agent skips it. Whether the round should spend time running checks is the checks design's open question 1, which the trials' separate time for the checks part informs.
- **"Leave the existing threads as they are.":** the prompt is also offered while threads await the agent, whose file asks it to address them in code and reply (src/model.ts:59-60); without the sentence it would change code despite "Do not change the code", or post replies that change nothing and flip those threads to Awaiting you. "Existing" still allows the new thread the checks paragraph asks for when a check seems wrong, so that paragraph keeps "if you think one is wrong, say so in a thread".
- **Where:** Copy and Send to agent terminal on the empty walkthrough row, and both in the command palette under the same conditions (`prereview.active && !prereview.noFiles && prereview.walkthrough == none`, the key being `none`, `unsafeNames`, `unreadable` or `steps`), so a full rewrite with new ids, which drops step marks and orphans step threads, is never one click away, and a walkthrough that can't be read gets no prompt (4.1). Send goes to the agent's terminal (`TERMINAL_KEY`, src/controller.ts:14); the overview's buttons run the same commands.
- **Branch names.** The instruction has the agent type `base` and `target` into shell commands, and git accepts `$(…)`, backticks, `;`, `|`, `&` and `'` in branch names (checked), such as those of a fetched branch someone else named. So while either has a character outside `[A-Za-z0-9._/-]`, the key is `unsafeNames` instead of `none`: no Copy, Send or palette entry, and the empty row says why (4.1). Today's review-agent sentence has the same exposure (a separate fix).
- **A click** first stops the review's running checks (from checks stage 2, through the checks design's stop method, as on every hand-off), then adds the skeleton if the key is missing and writes the file through `update()` (src/review.ts:817-838), as `handOffToReviewAgent` does before a review agent reads it (src/review.ts:495-497), so even a file an older Prereview wrote carries the walkthrough instructions. If the file can't be read, the write fails with the usual message, and nothing is copied or sent. No hand-off is recorded, so "Changes since hand-off" and stale steps stay about review rounds.
- **`sendToTerminal(reviewAgent = false)`** (src/controller.ts:247-265) becomes `sendToTerminal(prompt: Prompt)` with `'agent' | 'reviewAgent' | 'walkthrough'`, since a third variant would need a second flag. Like today's Send, it types the review file's path, where a carriage return in the worktree path or the file name acts as Enter (a confirmed separate fix).
- **Without the original agent,** any agent can write the walkthrough from the diff with the same prompt, knowing less about why.

**Exact text for agents**

`WALKTHROUGH_AGENT_INSTRUCTIONS` is today's `AGENT_INSTRUCTIONS` with five changes, in the order they appear. It is written only into files with the key.

1. After the title and description sentence (src/model.ts:55), the paragraph `WALKTHROUGH_INSTRUCTIONS`, exported from src/model.ts (1,471 characters):

   ```text
   If `walkthrough.steps` is empty, write it: the steps to read the change in, one per part of it (grouped by purpose, each building on the ones before, with its tests, at most about 400 changed lines): {"id": "<short slug, such as cart-total>", "title", "body": "<markdown on how and why, not the description again>", "code": ["<path>:<start>-<end>", or "<path>" for all its changes, or {"file", "startLine", "endLine", "note": "<one line>"}]}. Take the line numbers from the + side of the `@@` lines, under the `diff --git` line naming each file, of `git --no-pager diff -U0 --inter-hunk-context=0 --no-color --no-ext-diff --no-textconv <commit>`, with `<commit>` from `git merge-base <base> HEAD`, both run where `target` is checked out (in the working tree if it is null; if it is checked out nowhere, use `<target>` for HEAD and append it, and neither check it out nor run checks). For lines you only removed, give the line above or below them; name deleted, binary, empty, untracked, mode-only and only renamed files by path. Every changed line belongs in a step, except in lock files and files .gitattributes marks linguist-generated; put other regenerated files in a mechanical step. Give a step that only renames, moves, reformats or regenerates code "mechanical": true, and "renames": {"<old name>": "<new name>"} for the identifiers it renames. Add "attention" only for what needs a careful look or what you are unsure of. A thread with `step` is about that step.
   ```

2. The sentence at src/model.ts:58 names threads (+15 characters):

   ```text
   Prereview keeps the `startLine`/`endLine` of threads up to date as the code moves.
   ```

3. After the reply rule (src/model.ts:59-60), the update rule (238 characters):

   ```text
   Whenever you change the code, update the walkthrough steps the change affects and put new changes in a step, before you reply, their line numbers included (Prereview updates them only when the review is handed to you), and keep their ids.
   ```

4. `walkthrough` joins the review-agent clause at src/model.ts:71 (+15 characters): "not the code, `title`, `description`, `walkthrough`, `checks` or other threads". `checks` is there from checks stage 1 on, in every file; files without the key never mention `walkthrough`.

5. Right after that clause, the review-agent sentence (232 characters):

   ```text
   As a review agent, do not edit `walkthrough`; use it to find your way, but review every change, also in mechanical steps and in code no step covers, and where a step misdescribes the code, open a thread as above with "step": "<id>".
   ```

**Why these words**
- **"`git --no-pager diff -U0 … <commit>`, with `<commit>` from `git merge-base <base> HEAD`, both run where `target` is checked out":** other diffs give other lines. Plain `git diff` pads hunks with 3 lines of context and merges nearby changes (PR #19: 14 hunks, against 18 at `-U0`), so a copied range can claim a neighboring drive-by change; `git diff base...HEAD` leaves out uncommitted edits; `git diff base` shows base's newer commits reversed. The diff against the merge-base covers the working tree, uncommitted edits included, as Prereview's does where `target` is checked out; in another checkout it gives that checkout's lines. `git merge-base` is Prereview's own call (src/git.ts:113-115, src/review.ts:736), which picks one commit where history has several merge bases, while its shorthand `git diff --merge-base <base>` stops there with "multiple merge bases found" (checked).
- **"`--no-pager`" and "`--inter-hunk-context=0 --no-color --no-ext-diff --no-textconv`":** the agent's git reads the developer's configuration, and 5.1's overrides protect only Prereview's own call. Without these flags (checked), `diff.interHunkContext` merges nearby hunks into one range that claims the drive-by change between them, `color.ui=always` starts every line with a color code, so none starts with `@@`, `diff.external` (difftastic's documented setup) prints no `@@` lines, and a textconv driver moves hunks or drops them. When its output is a terminal (likely in Cursor's agent shell), git also pipes the diff through the pager (`GIT_PAGER`, `core.pager`, `pager.diff`): delta replaces the `@@` lines with its own headers, and less can wait for a key on a long diff. `GIT_DIFF_OPTS` still overrides `-U0` (section 8).
- **"if it is checked out nowhere, use `<target>` for HEAD and append it":** a fetched branch, such as a cloud agent's, is reviewed as its commits (src/review.ts:729-744), with its review file in the main checkout (src/review.ts:103-115), where the commands with HEAD diff the main checkout's own commits and edits; with `<target>` they give Prereview's hunks (checked). Checking the branch out would switch the reviewer's own checkout, and checks run in the main checkout would test another branch's files, so the agent reports them as "not run", as the checks paragraph asks for checks it could not run.
- **"the `@@` lines, under the `diff --git` line naming each file":** `@@` lines carry the line numbers but no path; `diff --git` lines name every file, deleted, binary, mode-only, renamed and empty ones included, for which a `+++` line reads `/dev/null` or is missing (checked). The command also prints the hunk bodies: on this repository's 11 PRs with 9 to 17 files the `-U0` diff is 13 to 120 KB, over 30 KB in 8 of them, which Claude Code shows as a 2 KB preview, so it costs extra reads and a partial read can miss a hunk. Its `diff --git` and `@@` lines alone are 1.0 to 9.7 KB, but printing only them takes a filter, and a grep pipe fails in PowerShell; the 1a trials try asking for them (section 7).
- **"For lines you only removed, … by path":** these changes have no lines on the + side (pure deletions are 47 of the 1,243 `-U0` hunks in this repository's 19 merged PRs, in 10 of them), so 5.1 claims them through a neighboring line or the path. `git diff` doesn't list untracked files, and `git add -N`, the usual remedy, would leave entries in that checkout's index.
- **"except in lock files and files .gitattributes marks linguist-generated":** without it, agents would put `package-lock.json` in steps (the 1a trials check this). It matches what Prereview counts as generated, `LOCK_FILES` (src/git.ts:18, extended in 1a) and files .gitattributes marks (src/git.ts:21-29); a lock file missing from the list shows under Not in the walkthrough, the safe direction, and unmarked protoc output or Jest snapshots go in a mechanical step.
- **"short slug":** without it, agents may number steps 1, 2, 3 (the 1a trials check this); a number is read as its string, so such ids aren't replaced by title hashes, which would break "keep their ids".
- **"for the identifiers it renames":** Stage 4 applies `renames` as whole words in code, where moved file paths would match nothing.
- **The update rule next to the reply rule:** every later round reads the reply rule, while the paragraph's "If `walkthrough.steps` is empty", and with it "Every changed line belongs in a step", is false after round 1, hence "put new changes in a step". "their line numbers included (Prereview updates them only when the review is handed to you)" asks for the lines of a step whose code only moved during the round, which the unscoped sentence at src/model.ts:58 could be read as Prereview moving; Stage 5 writes them at hand-off. "before you reply", the checks paragraph's moment, comes after the last code change, so the steps describe the code the reviewer gets.
- **"As a review agent, do not edit `walkthrough`":** scoped, because the agent that made the change reads it too and must not be pushed to leave the steps alone. `walkthrough` joins the clause, as `title` and `description` do for the same fill-if-empty rule, because a review agent reads "If `walkthrough.steps` is empty, write it" too, for example when the reviewer sends both prompts together. The sentence follows the author rule, so step threads carry `"author": "review agent"`.
- **"in code no step covers":** says plainly that code outside every step is reviewed too.
- **Nothing about verification:** the checks paragraph asks for it in `checks`, and the walkthrough prompt names `checks` for the round without code changes.

**Cost and wiring**
- **Lengths:** the walkthrough's five changes add 1,974 characters (+72% of today's 2,760, +45% with checks), only in files with the key: 6,375 (+131%) with checks and a walkthrough. What checks adds is in the checks design (its section 1).
- **The characters are the smaller cost.** The walkthrough round reads the `-U0` diff to place a range for every hunk and, as the checks paragraph asks, runs the project's checks in full (each check CI runs that works on this machine); every later round that changes code also updates the steps. The 1a trials measure all three (open question 2), the checks part separately for the checks design's open question 1.
- **No apostrophes** in the new text, so it drops into the existing single-quoted segments as is.
- **Two constants,** so `toString()` needs no flag argument: `AGENT_INSTRUCTIONS` for files without the key, and `WALKTHROUGH_AGENT_INSTRUCTIONS`, built from the same segments (the checks paragraph included) with the five changes, which `toString()` (src/model.ts:389) writes for a file with a `walkthrough` key.
- **Older files.** `handOff()` also writes a readable file whose instructions are out of date, by the checks design's rule (its section 1), which the first of walkthrough 1a and checks 1 builds (Order, checks design, section 7). The rule gives the walkthrough instructions to a file whose key an agent added itself, and the walkthrough adds one more reason to write at a hand-off: a step id Prereview filled in.
- **Docs:** the README's review-file section (README.md:64-98) documents the fields and that they appear only on request, as CONTRIBUTING.md:50 requires.

## 4. What the reviewer sees and does

### 4.1 Overview: the walkthrough card

`[P]` marks Prereview's facts; the number in brackets on the right is the stage that adds the row.

```
 Add discount codes to the cart       [Open all changes] [Copy prompt for agent][>_] [Finish review]
 main -> agent/discount-codes · In worktree · 18 files · +390 -67 · 370 lines to review
 +- (o) Agent's turn ----------------------------------------- [Copy prompt for agent][>_] -+
 | Threads 0 of 1 resolved      Steps 1 of 5      Files viewed 3 of 18                 (1b) |
 +------------------------------------------------------------------------------------------+
 +- (*) Agent wrote a description ----------------------------------------------------------+
 +- (*) Agent wrote a walkthrough · 5 steps ------ [> Continue: 2 The cart applies one code] -+ (2)
 | [P] Read 445 lines · 12 generated                                                  (1b)  |
 | LOOK CLOSELY                                                                             |
 |   2  The discount is rounded half-up to cents once, after tax (src/cart.ts:71). ...      |
 | (v) 1  A discount code and its rules                              3 files   +87          |
 | ( ) 2  The cart applies one code     Look closely                 4 files   +118 -21  1 open
 |        A cart holds at most one code; applying another replaces it. total() takes ...    |
 |        src/cart.ts          40-96     2 changes · applyDiscount(), removeDiscount()...   |
 |        src/pricing.ts       12-41                                                        |
 |        package.json         24        Adds decimal.js                                    |
 |        test/cart.test.ts    180-262                                                      |
 |        (o) You: question: Product wants codes to stack later. How hard ...  ->     (1b)  |
 |        [ Comment on this step...                                    ] [Comment]    (1b)  |
 |        [Open step]  [Mark reviewed]                                            (1b, 2)   |
 | ( ) 3  Checkout accepts a code                                    4 files   +96 -12      |
 | ( ) 4  How to add a code                                          2 files   +41          |
 | ( ) 5  Rename formatPrice to formatMoney     Mechanical           5 files   +31 -31      |
 |        [P] 30 of 31 changes look mechanical.                                        (4)  |
 |            src/emails/receipt.ts 18   - return `${formatPrice(total)} €`;                |
 |                                       + return `${formatMoney(total)}`;                  |
 | (!) Not in the walkthrough                                                               |
 |        [P] src/legacy/promo.ts             +3 -1                              [Open]     |
 |        [P] src/api/checkout.ts 140-141     +2 -2                              [Open] (1b)|
 |        [Ask the agent to fix the walkthrough]                                      (1b)  |
 | [P] Verification   4 reported · 2 not run                                     Checks ->  |
 +------------------------------------------------------------------------------------------+
```

Mechanical lines count under Read, also from Stage 4 those Prereview's hints say look mechanical.

**Placement:** a new `walkthrough()` part after `description()` (media/overview.js:418-424), each step a keyed `part()` (media/overview.js:382-390), so the open step, focus and scroll position survive live updates. The card is a `<details>` with its open state kept like the resolved group's (media/overview.js:16, 927-935), closed once every step is reviewed, so a long walkthrough doesn't bury the threads, and back as the reviewer left it once one isn't.

**Head:** progress and the budget line (1b); from Stage 2 a primary **Continue** button naming the next step, in a row under the head, which says so when `comments.visible` is off. **Look closely** (1a): the steps' `attention` texts, each linked to its step.

**Step rows:** state, number and title; pills Look closely (1a), Mechanical (1a; always the agent's claim), Looks mechanical (4; Prereview's hint when every change of the step looks so, 5.4), Large step (over about 400 lines to read, 1b), Changed since described (1b) and Changed since reviewed (2); files (1a), +/− and open threads (1b). Only the current step, or the one the reviewer opened, is expanded; a step without `code`, or with only context entries, is shown but doesn't count toward progress. Expanded, a step shows:
- its body, rendered with `markdown.api.render` (src/overview.ts:328-338), sanitized (media/overview.js:125-142), `path:line` mentions linked (media/overview.js:1063-1075);
- its entries: path, lines, how many hunks an entry claims if more than one (1b, 5.1), note, and Prereview's flags ("context", "generated", "not found" from 1a; "points at unchanged lines" from 1b, with "changed since described" in one row above the entries, 5.2). A click opens the entry at its line beside the overview via `openPath` (src/controller.ts:309-317), from Stage 2 as a tour stop (4.4);
- its threads (1b), as compact rows that `jumpTo` their card (media/overview.js:707-715);
- a **Comment on this step** box (1b; the composer pattern, media/overview.js:1206-1235, draft key `step-comment:<id>`, as the step's head has `step:<id>`);
- **Open step** (1b), **Show what changed since** on a stale step (1b), **Mark reviewed** and **Show changes since reviewed** (2).

**After the steps:** Not in the walkthrough (files no step names in 1a, hunks from 1b); **Ask the agent to fix the walkthrough** (1b, 5.5); the hints for mechanical steps (4); **Verification** (1a, once checks stage 1 exists), one row with the Checks card header's text, "Nothing reported yet" included, from the same function (checks design, section 3), which scrolls to the Checks card and flashes it when clicked, like `jumpTo` (media/overview.js:707-715). Nothing else from `checks` is repeated; the second of walkthrough 1a and checks 1 adds the row (Order, checks design, section 7).

**Prereview's facts** are rows with its mark, muted, using only `--vscode-*` colors (CONTRIBUTING.md:49), never inside agent text. Agent text renders as in threads, images included, so an agent could still draw a look-alike (section 11).

**Status card:** from 1b a **Steps** meter joins Threads and Files (media/overview.js:640-658). From Stage 2 the idle action (Ready for review, no threads yet) is **Start walkthrough** or **Continue walkthrough** instead of Open all changes (media/overview.js:597); with threads it keeps today's action (media/overview.js:574-598), and Continue stays in the card's head.

**Keyboard (1b):** the step list is one Tab stop, like the files list (`moveInFiles`, media/overview.js:750-770): Up and Down between steps, Right into a step's entries, Enter opens, Space toggles reviewed (Stage 2).

**Elsewhere in the overview**
- **Empty row (1a):** when the diff has files and there are no steps, one muted line where the card goes, "No walkthrough. For a large change, the agent that made it can write one.", with Copy prompt and Send for the walkthrough prompt; after use, "Asked the agent for a walkthrough."; with a branch name that rules the prompt out (section 3), "No walkthrough. Prereview doesn't offer the prompt for branch names with characters a shell treats specially.", without buttons. No pending style, nothing in the status card or badge, and the description card's pending text stays (media/overview.js:868).
- **Can't-be-read row (1a):** in place of the empty row, for a `walkthrough` key that can't be read, such as an array of steps, "The walkthrough in the review file can't be read." with Open review file, and no prompt.
- **Files card:** reading order from 1a (it already uses `orderFiles`, src/overview.ts:294), step numbers from 1b.
- **Arrival notice (1b):** "The agent wrote a walkthrough (5 steps)" with Open Overview when a walkthrough arrives while the overview is hidden, like the reply notice (src/controller.ts:184-188). Agents may write it in several edits, each valid JSON (the 1a trials show whether they do), so it fires once per review, on the change from no steps to some, after the review file has been quiet for a few seconds.

### 4.2 Changed Files (1b)

```
 CHANGED FILES   main <-> agent/discount-codes              [Continue] [overview] [diff] [...]
 3 of 18 files viewed · 1 of 5 steps
 v [ ] src
   v [ ] api
       [ ] checkout.ts      3 · +44 -6 · partly not in the walkthrough · Looks up and applies…
       [ ] schema.ts        3 · +8
   [ ] cart.ts              2, 3, 5 · +71 -15 · applyDiscount(), removeDiscount()…
   [ ] emails/receipt.ts    5 · mechanical · +1 -1
   [ ] legacy/promo.ts      not in the walkthrough · +3 -1
   [x] models/discount.ts   1 · +64 · The type and isApplicable()
   ...
 > [ ] Generated and lock files   1
```

- **Grouping.** The folder tree stays the default (src/filesView.ts:29-49); a Group by Step toggle comes in Stage 5.
- **Description** (src/filesView.ts:96): step numbers first and the note of the first step naming the file last, so truncation cuts the note first.
- **Tooltip:** a MarkdownString (index.d.ts:12252) listing every step with the entry's lines and note (src/filesView.ts:97-103).
- **Labels:** "not in the walkthrough" for a file no step names; "partly not in the walkthrough" for a file with uncovered hunks; for a file only in mechanical steps, "mechanical", from Stage 4 with Prereview's hint: "mechanical, looks like it" while every hunk of it looks mechanical (5.4), and "mechanical, disproved" once it disproves one. Such a file stays in the tree, ungrouped, whatever its hint.
- **The group** stays today's "Generated and lock files" (src/filesView.ts:18, 35-37): no mechanical file joins it, whatever Prereview's hint (section 11).
- **Tree message:** "3 of 18 files viewed · 1 of 5 steps" (src/controller.ts:177).
- **View title:** Continue Walkthrough (Stage 2), when `prereview.hasWalkthrough` (the walkthrough has steps).

### 4.3 In the diff: the note at the code (Stage 2)

```
 cart.ts (main <-> agent/discount-codes)              [<] [Next stop]  (o) Mark as viewed  ...
  38  38     private items: LineItem[] = [];
  39  39
     +----------------------------------------------------------------------------------+
     | Walkthrough · Step 2 of 5 · The cart applies one code     [<] [>] [v] [Hide notes]|
     | (*) Agent   1 of 4                                                               |
     |     A cart holds at most one code; applying another replaces it. total() takes   |
     |     the discount off after tax. Money math now uses decimal.js instead of floats.|
     |     Here: applyDiscount(), removeDiscount() and the new total()                  |
     |     Look closely: the discount is rounded half-up to cents once, after tax       |
     |     (src/cart.ts:71). I found no spec for this.                                  |
     +----------------------------------------------------------------------------------+
      40 +   applyDiscount(code: DiscountCode): void {
      41 +     if (!isApplicable(code, this.subtotal())) {
```

**The controller:** a second comment controller, `prereview-walkthrough` labelled "Walkthrough", in a `WalkthroughNotes` class next to `CommentsController` (src/comments.ts:48-53). It has no `commentingRangeProvider`, so it offers no + of its own and VS Code never asks which comment provider to use on a + in review diffs. Notes exist only during the tour and only for the current step, one thread per entry, created when the tour starts or changes step and disposed when the reviewer leaves it, so editors outside the tour stay clean.

**No reply box** (section 11): every note has `canReply = false` (index.d.ts:17205-17209). The reviewer comments with the normal + (4.5) or the step's box in the overview.

**Placement**
- **A note takes over its line.** In VS Code 1.147, a + or Add Comment on Current Selection whose range ends on a line with a thread expands or collapses every thread there, from any controller, and adds nothing (`addOrToggleCommentAtLine` and `getCommentsAtLine` in the workbench bundle); adding a file comment does the same to file-level threads. In the tour the + is the only way to comment on code, so notes go on unchanged lines where they can.
- **The range** is one line: the one just above the entry's first changed line, from 1b's hunks (for a pure deletion after new line c, line c; for an entry without changed lines, the line above its first line). VS Code shows a thread below the last line of its range (index.d.ts:17187-17191), so the note sits right above its code and the changed lines keep their +, except where an entry starts inside a hunk, such as the second half of a new file split across two steps: the line above is then a + line, whose + toggles the note. Where that line would be line 0, as for every added or untracked file (`@@ -0,0 +1,N @@`), the note is file-level (`range` undefined, index.d.ts:17187-17192), which 1.147 shows above line 1; in that file Add File Comment then toggles the note instead of starting a file comment. A whole-file entry's note sits above the file's first hunk, or on line 1 without one. Hide notes frees every note's line and Add File Comment.
- **Folding:** collapsed unchanged regions keep that line with the default 3 context lines (`diffEditor.hideUnchangedRegions.contextLineCount`). A user can set 0 in settings.json (the schema asks for at least 1, but 1.147 clamps only to 0), and then it can fold away (spike question 4). A 1.147 multi-diff always hides unchanged regions with 3 context lines, whatever the settings, so there the note of an entry without changed lines can fold away (spike question 3).
- **Expanded state:** the current stop's note is expanded and the others collapsed. VS Code doesn't report a thread's collapsed state back, and the extension host ignores a set to the value it already holds (1.147), so a note opened by hand would stay open; Prereview therefore recreates the step's notes on every stop change, each in the state it should have, as `expandThread` does for one thread (src/comments.ts:219-227).

**Content**
- **Thread label:** "Step 2 of 5 · The cart applies one code".
- **The agent's comment** (agent icon, src/comments.ts:13-20; label "1 of 4", `Comment.label`, index.d.ts:17333-17337): "Here:" and the entry's note at every stop, with the body before it and "Look closely: …" after it at the step's first stop.
- **Prereview's comment** (the extension's icon, media/icon-light.svg and icon-dark.svg): facts from 1b and Stage 4, such as "Changed since the agent described it", "Changed since you reviewed this step", "Not in the walkthrough: no step explains this change", from Stage 4 the labels of the changes a mechanical stop covers, such as "Looks like only the declared renames", "Can't tell: more than the declared renames" and "Disproved: renamed inside a string: read it"; on a hunk whose lines differ only in leading or trailing whitespace, which VS Code's diff hides by default (`diffEditor.ignoreTrimWhitespace`), "Whitespace-only change: the diff doesn't mark it".
- **Links:** mentions are linked as in comments (src/comments.ts:197-208), but to `prereview.openNoteLink`, the only command notes enable (`isTrusted` with `enabledCommands`, index.d.ts:2975-2979; review comments also enable `applySuggestion`, src/comments.ts:40). `openPath` would leave the tour, disposing the note being read (4.4), and opens beside (src/controller.ts:315-316), giving a stop beside the overview a third column. `openNoteLink` opens the mention in the active column and keeps the tour: a stop of the current step that covers the line becomes current, with the cursor on the line; otherwise the file opens like a stop, and Continue goes back.

**Actions:** Previous stop, Next stop, Step reviewed and Hide notes, in `comments/commentThread/title` with `commentController == prereview-walkthrough`, like package.json:626-642 (keys: 4.4). Hide notes turns notes off and is remembered; Show Walkthrough Notes in the command palette turns them on.

**Spike first (S), in VS Code 1.99 and in Cursor.** smoke.ts asserts questions 1 and 2 in VS Code 1.99.3 and logs question 6; the rest, and Cursor, are checked by hand. Every question has one fallback: the overview narrates the current stop (the step expanded, the stop's entry highlighted), so the tour never depends on notes.
1. **Notes at all:** do threads from a controller without commenting ranges render in review diffs (the 1.147 bundle renders any controller's threads)?
2. **The + next to a note:** answered for 1.147 (Placement). A smoke test like the addComment one (src/test/integration/smoke.ts:97-110) checks in 1.99.3 that the + on the line below a note starts a review thread, the + on the note's line toggles it, and a file-level note leaves line 1's + free; the spike checks the same in Cursor.
3. **Multi-diffs:** do notes render in a `vscode.changes` multi-diff, where the note of an entry without changed lines can fold away whatever the settings? Fallback: notes only in single diffs, and the overview narrates Open step as one diff.
4. **Collapsed regions:** with `diffEditor.hideUnchangedRegions.enabled` on, does a note stay visible, also for an entry without changed lines, and with `contextLineCount` set to 0?
5. **Settings that hide notes:** `comments.visible` set to false, Zen mode (which turns editor commenting off) and Toggle Editor Commenting. Where Prereview can read the setting, the overview says so.
6. **Preview tabs:** with `workbench.editor.enablePreview` off, the `preview` flag is ignored (index.d.ts:831), so every stop opens a new tab. How bad is that on a 40-file tour?

### 4.4 Moving through it (Stage 2; the reading order from 1a)

**Stops**
- A stop is one entry, in the agent's step order, except that mechanical steps go last, after a "Not in the walkthrough" pseudo-step with one stop per uncovered hunk. From Stage 4 a mechanical step still stops at each of its entries, whatever Prereview's hints, which its notes carry (4.3).
- A stop opens with `openDiff` (src/controller.ts:550-555) in the preview tab, so tabs don't pile up, with the cursor on the entry's first changed line and an empty selection (a range selection would trigger the "new comment covers these lines" highlight, src/comments.ts:250-255); an entry in an unchanged file opens the plain file, as `openPath` does. Stops open in the active column; only a tour started from the overview opens them beside it, as the overview does for files (src/overview.ts:214-218).

**Tour state:** `{stop, step, entry, visited}`, the current stop by its key, or once the agent rewrote its entry, by its step and entry, per review in `prereview.tour:<file>`, so the tour resumes after a reload. The pseudo-step's stops count as visited per uncovered hunk, keyed by its path, its content and which of the file's hunks with that content it is, so a hunk that only moves stays visited and one that changes doesn't. **Continue walkthrough** (overview, Changed Files title, command palette) opens the current stop, or the first stop of the first step not reviewed. Clicking an entry in the card makes it the current stop and opens it through the tour.

**`prereview.inStep`** lists the current stop's documents while the tour is active: what `documentsOf` returns for its file (src/review.ts:590-593), or the plain file of an entry in an unchanged file. It is published like `prereview.unviewedDocuments` (src/controller.ts:208-221), since editor title menus are evaluated per editor group: a key that follows the active tab would drop Next Stop from a stop beside the overview whenever the overview has focus. Opening a file from Changed Files, the files card or a mention outside a note (`prereview.openDiff`, src/controller.ts:377-380, or `openPath`) leaves the tour and empties the list; a mention in a note keeps it (4.3).

**Cmd/Ctrl+Alt+V** (open question 3)
- **On the current stop** (`resource in prereview.inStep`) it runs the new `prereview.nextStop` (Next Stop): it marks this stop visited and opens the next. At a step's last stop, if every stop of the step was visited, it marks the step reviewed (4.6) and moves into the next step not reviewed, which becomes current and shows its notes; if a stop was skipped, it goes back to the first unvisited one. At the last stop of a step already reviewed, it moves on without marking it again. At the end it says "That's the whole walkthrough."
- **Elsewhere** it is today's Mark as Viewed and Open Next (src/controller.ts:267-277), in reading order from 1a. Its keybinding (package.json:365-370) gets `&& !(resource in prereview.inStep)`; its title-bar entry needs parentheses, since `&&` binds tighter than `||` in when clauses: package.json:595 becomes `(resource in prereview.unviewedDocuments || activeEditor == multiDiffEditor && prereview.activeFile == unviewed) && !(resource in prereview.inStep)`. On a stop the title bar shows Next stop instead.
- **In a multi-diff** `resource` is the multi-diff itself (src/controller.ts:223-224), so V does what it does today: it ticks the focused file and opens the next unviewed file in a single diff tab.
- Previous and Next Stop are also title-bar buttons on stop diffs (`resource in prereview.inStep`) and the arrows in the note; Previous Stop has no key.

**Open step as one diff (1b):** a `vscode.changes` multi-diff of the step's files in entry order, titled "Step 2/5 · …", built like Open All Changes (src/controller.ts:424-431). It can't select lines, so the overview narrates.

**Reading order everywhere (1a):** `orderFiles(files, rank?)` (src/fileTree.ts:33-36) gets an optional rank: files by first appearance in non-mechanical steps, then files in no step, files only in mechanical steps, and generated files. This one change reorders Mark as Viewed and Open Next (src/controller.ts:272), next and previous thread (283), Open All Changes (429), Since Hand-Off (482), Not Yet Viewed (492) and the files card (src/overview.ts:294); Open All Since Viewed switches from the tree order (src/controller.ts:418, src/filesView.ts:59-61) to the same rank.

**Other navigation:** J and K keep their keys and follow the reading order, skipping threads with `step` and no `file` like general comments (src/controller.ts:285). Alt+F5 and Shift+Alt+F5 (Go to Next and Previous Change, built into VS Code) move between changes inside a diff; F7 is the accessible diff viewer's Go to Next Difference.

**Round 2:** Continue visits the steps changed since they were reviewed, each changed stop as a since-reviewed diff whose left side is the blob stored with the mark, then the uncovered hunks that are new or changed since they were last visited.

### 4.5 Commenting on the walkthrough (1b)

All of these are ordinary threads in every respect (prefixes, suggestions, hand-off, New replies, resolve, undo, badge, review agent).
- **On code:** the normal + in the gutter; on a note's own line it toggles the note instead, as Add File Comment does in a file whose note is file-level (4.3). A thread whose lines overlap an entry is listed under that entry's step; this is worked out, so nothing is stored.
- **On a step as a whole:** the card's Comment on this step box creates `{step}` without `file`.
- **Step threads on thread cards (1a).** A thread with `step` and no `file`, such as one a review agent opens where a step misdescribes the code, shows "Step 2 · The cart applies one code" instead of General comment (media/overview.js:962, 976; `where()`, src/overview.ts:363-368), and clicking it opens the step in the card. It needs only `step` from the thread loop, so it comes in 1a, with the review agent's instructions.
- **On verification:** in the general comment box, since the Checks card's rows have no comment action (only Send to agent drafts a comment, on the reviewer's own failed run); a manual entry such as "Checkout in the browser: not run" is discussed there.
- **About a removed step:** a step thread whose step is gone reads "About a removed step:" and the step's title, which comes from the hand-off record (5.2), not from a field in the file; without one, the id. Before 1b such a thread shows as a general comment.

### 4.6 Step reviewed vs file viewed

**File ticks** stay exactly as they are: a blob id per file (src/review.ts:628-683). "Lines to review", Hide Viewed, Not Yet Viewed, the editor title buttons and "changed since viewed" all keep working.

**Step state** is reviewed, changed since reviewed, or not reviewed. A step is reviewed when every changed file it names is ticked and unchanged (1b; open question 4), or when the reviewer marked it and the mark still matches (Stage 2). Files it names only as context don't count, since unchanged files can't be ticked; a step with only context entries counts like a step without code.

**A mark** (Stage 2) is kept in `prereview.steps:<file>`: the step's hash (5.2) and the blob of each changed file it names at that moment (`blobsOf(files, true)`, src/review.ts:714-718), from Stage 3 also the base blob of each unchanged file it names, and the lines its entries were on. It stops matching when the agent rewrote the step ("Note updated"; new line numbers alone don't count), or when its code changed: in Stage 2 any change to one of its files, from Stage 3 only the code under one of its entries, so an edit elsewhere in a shared file doesn't flag every step that names it.

**Marking a step reviewed** (V at its last stop, Space in the card, or Step reviewed in the note) also ticks the files it completes: those whose every hunk (1b) is claimed by reviewed steps, the "Not in the walkthrough" pseudo-step counting as a step whose stops were all visited. A file with hunks in several steps, such as `cart.ts` in steps 2, 3 and 5, waits for all of them. A hunk that looks mechanical (5.4) waits for its step like any other.

**Undo.** Cmd/Ctrl+Z takes back a mark together with the ticks it caused, as one undo entry (`undoable`, src/review.ts:400-403), using the existing keybinding scope (package.json:383-388) and overview handler (media/overview.js:73-78); this needs an internal variant of `setViewed` that pushes no undo entry of its own. **Unmarking** a step drops its mark and unticks its files, so they show up again. Ticking or unticking a file never touches marks.

**Show changes since reviewed** opens a multi-diff of the step's changed files from the stored blobs to now, like Open All Since Viewed (src/controller.ts:415-423; `sinceViewedUris`, src/review.ts:581-587).

### 4.7 Threads, hand-off and stored state

- **Threads** work as today. Review-agent threads come up in context under their steps during the tour.
- **Hand-off.** Unchanged (src/review.ts:482-490), except that its record also keeps each step's hash and title (5.2), and it writes the file in two more cases (section 3, Older files). From 1b the since-hand-off line reads "3 files (2 steps) changed since you handed off" (media/overview.js:669-677).

**Stored state:** both designs' keys in workspaceState, each followed by the review file's path.

| Key | Holds | From | Cleared by |
|---|---|---|---|
| `prereview.handoff:` | today's hand-off record, with each step's hash and title from walkthrough 1b | today | Finish, new file |
| `prereview.steps:` | step marks | walkthrough 2 | Finish, new file |
| `prereview.tour:` | tour state | walkthrough 2 | Finish, new file |
| `prereview.checkReports:` | stamps on reported checks | checks 1 | Finish, new file |
| `prereview.checkRuns:` | your runs | checks 2 | Finish, new file |
| `prereview.checkApprovals:` | approvals | checks 2 | Finish, new file, file gone |

- **Finish:** Finish Review (`deleteReview`, src/review.ts:117-121).
- **New file:** `createReview` (src/review.ts:103-115) writing a new file at a path that had a review, through the Memento it takes (Order, checks design, section 7). A new review of the same pair gets the same path (src/model.ts:152-168) and must not resume an old tour, match old marks and hashes by step id, or inherit approvals.
- **File gone:** the review file is missing from disk at a re-read of the reviews. The other keys survive that, because agents delete review files and write them again (Codex's `apply_patch`, for one).

## 5. Staying correct over rounds

### 5.1 Coverage of changed hunks (1b)

**The git call**
- `changedHunks()` sits next to `changedFiles` (src/git.ts:233-252) and runs through `withOwnIndex` in a worktree (src/git.ts:257-280): `git -c core.quotePath=false -c core.fsmonitor= --attr-source=<merge-base> diff -U0 --inter-hunk-context=0 --no-color --no-ext-diff --no-textconv --submodule=short --ignore-submodules=none --src-prefix=a/ --dst-prefix=b/ -M <merge-base> [<target>]` (`--ignore-submodules=none` as in `changedFiles`), with no pathspec, so renames pair up exactly as in `changedFiles`, and with `GIT_DIFF_OPTS` set to empty through `git()`'s `env` (src/git.ts:39-41), merged with `withOwnIndex`'s `GIT_INDEX_FILE`.
- **The flags and the environment override configuration that would change the output** (each case checked): prefixes (`diff.noprefix`, `diff.mnemonicPrefix`, `diff.srcPrefix` and `diff.dstPrefix`), color and an external diff; textconv drivers, which drop or move hunks; `diff.submodule=diff`, which lists a submodule's inner files instead of the submodule; merged hunks; and `GIT_DIFF_OPTS`, which takes precedence over `-U0` and reaches `git()` from the user's shell environment through the extension host.
- **`core.fsmonitor=` (empty) and `--attr-source`** stop git from running an fsmonitor hook and a clean filter that the checkout's own .gitattributes selects (checked: both run without the flags, neither with them). The empty value, not `false`, because git before 2.36 reads `false` as the path of a hook to run. `--attr-source` needs git 2.41 or later and is left out on older git (the git version check: checks design, section 2); 5.4's `git grep` takes both flags too.
- **When.** In the refreshes that run `changedFiles`, after `generatedPaths` (src/review.ts:754-758), while the walkthrough has steps; while it has steps, `loadChanges` hashes every changed file, as it already does after a hand-off (src/review.ts:759-762).
- **Skipped when nothing changed:** the merge-base, the target commit, and every changed file's path, old path, status, mode and blob. The mode matters because an uncommitted `chmod +x` keeps the blob and `readRaw` drops modes (src/git.ts:200); without it, a file that gained a mode change would keep its cached hunk, without the mode Stage 4 checks. `mode` on `ChangedFile` (src/git.ts:7-16) comes from the checks design (its section 2); 1b adds it if it comes before checks 1 (Order, checks design, section 7).
- **A walkthrough written into the file alone** only runs `reload()` (src/review.ts:315-325, 929), which never calls `loadChanges`, and Prereview's own write may read the steps first (`update()`, 817-838). So whichever reads steps without worked-out hunks queues a full refresh with `void this.queueRefresh()`, not awaited, since both run inside `enqueue()` and awaiting would deadlock. The refresh fires a change event only when the `announce` snapshot differs (src/review.ts:329-350), and the hunks live outside `data` and `files`, so a hunks version, bumped whenever the hunks or the coverage error change, goes into the snapshot with the error. The card thus fills in while the agent writes.
- **A failure** (a timeout, or output beyond `git()`'s 64 MB buffer) is caught, and git is asked again at the next refresh: the card says coverage can't be worked out, and the rest of the review stays, instead of the error becoming `changesError` and blanking it (src/review.ts:294-300).
- **Paths.** `core.quotePath=false` still C-quotes a path with a double quote, a backslash or a control character, and the parser unquotes it. git appends a tab to the `---` and `+++` lines of a path with a space; the parser strips exactly one, since a general trim would turn the file `trail ` into `trail`, which matches no changed file.
- **Generated and lock files** are diffed too, their hunks set apart after parsing by `generated` (src/git.ts:14-15): they need no step, never show under Not in the walkthrough, and count under Generated. Leaving them out by pathspec would break rename pairing (checked: a file renamed into a generated folder shows as a deleted file missing from the file list, one renamed out of it as all-new lines) and grow the command line with every generated file; `changedFiles`' numstat already diffs them on every refresh.
- **The diff algorithm** stays as configured, as for the numstat in `changedFiles`, so the hunks add up to the totals in the header. Step sizes needn't: a hunk two steps claim counts in both.

**Hunk headers and special files**
- `@@ -7 +6,0 @@` is a pure deletion after new line 6, `@@ -3,0 +4 @@` a pure insertion after old line 3; a deleted first line and a deleted one-line file are both `@@ -1 +0,0 @@`.
- An untracked file (src/git.ts:242-250) is one hunk over all its lines. So is a file removed from the index and written again, over all its old and new lines: `changedFiles` lists it as changed (src/git.ts:247-248), while the patch has only its deletion (checked).
- A binary file, a pure rename, a mode change or an empty file is one hunk without lines (an empty or binary file gets a header without a `@@` line). A pure rename is `R100` with a numstat of `0 0`, and so is a rename plus `chmod +x`, whose `-U0` header adds `old mode 100644` and `new mode 100755`. A submodule is git's one-line "Subproject commit" hunk, also with `diff.submodule=diff` set.
- `\ No newline at end of file` lines, which symlink hunks carry too, are skipped.
- An entry that names a generated or lock file shows "generated", claims nothing and gets no flag.
- A header Prereview can't parse makes its file one hunk over all its lines, as does a changed file the patch lacks (the hunks come from a second git call, so a file can change in between): more reading, never less.

**Claims**
- An entry claims every hunk its written span overlaps on the new side; a bare path claims all of the file's hunks. A pure deletion `+c,0` counts as claimed when the span touches line c or c+1.
- A hunk without lines is claimed by any entry that names its file, with or without lines; otherwise a pure rename or a binary file named with a range would sit under Not in the walkthrough, its entry reading "points at unchanged lines".
- An entry that claims more than one hunk says how many ("2 changes", or "all 3 changes" for a bare path), so a bare path or a range wider than its code stands out.
- Overlap rather than containment, so a multi-line range a line or two off still claims its hunk. A one-line entry one line off misses a one-line hunk, which then shows as uncovered: more reading, never less. The trials measure how often (1a), and whether a line of slack at each edge is worth absorbing the occasional neighboring change.
- A hidden hunk elsewhere in a file a step names is left over only where the file's entries give lines; a bare path, or a range wider than its code, claims it silently, apart from its count (section 8).

**Across rounds,** 1b uses the lines as the agent wrote them, which needs no anchoring. In the round the walkthrough was written they match the code if the agent took them where the instructions say (section 3); a range copied from a padded hunk header, or from a diff without uncommitted edits, can be off or claim a drive-by change next to its code (the trials count such ranges, 1a). A step the agent updates later gets fresh lines. A step it leaves as it was may point a few lines off once its code moves, so its claims are approximate and may even take in a new hunk next to its old code; it is flagged in that round (5.2), and its files are in Changed since hand-off. Stage 3 makes claims exact across rounds (5.3).

**What Prereview shows**
- Unclaimed hunks under "Not in the walkthrough", by file with lines and +/−, in the reading order; from Stage 2 also in the tour, as a pseudo-step just before the mechanical steps that counts toward progress.
- "Points at unchanged lines" for an entry in a changed file that claims nothing, unless the file is generated; "Context" for an entry in an unchanged file, which is fine; "Nothing changes here any more" for a step whose entries in changed, non-generated files all claim nothing.
- "Not found" (1a) for an entry whose path is neither changed nor a file at the target: `stat().isFile()` in a worktree, type `blob` from one `git cat-file --batch-check` for a branch review. A folder counts as not found, since `fs.access` would accept it and `cat-file` reports it as a `tree`.
- Each step's +/−, the sum of the hunks it claims, and the budget, which counts each hunk once: **Read**, hunks a non-mechanical step claims, uncovered hunks, and hunks only mechanical steps claim, also those that look mechanical (5.4); **Generated**, the hunks of generated and lock files.

**Where it lives.** Pure functions in a new `src/walkthrough.ts`: the rank, claims, coverage, sizes and stale steps, and in Stage 4 the hints on mechanical hunks. src/review.ts (1,065 lines) only wires them in.

### 5.2 Stale steps (1b)

**The rule.** At each hand-off, the hand-off record (src/review.ts:195, 482-490) keeps each step's title and a hash of its meaning, next to the file versions it already keeps. The meaning is the title, body, attention, mechanical, renames, and each entry's path and note; not the id or the line numbers. Lines only place entries: an agent that just shifts a step's lines after an insertion above, as the update rule asks, hasn't rewritten the step, so there is no "Note updated", and from Stage 3, where marks follow the code under entries, the mark stays (4.6). A step is **stale** when a file it names changed since the hand-off (`changedSinceHandoff`, src/review.ts:505-511) and its hash is the one kept, whether the agent updated the step before or after its code edits. Prereview's own writes fill in ids and, from Stage 5, at hand-off the lines of moved entries; neither changes a hash, and the reviewer's edits before a hand-off are part of what it keeps. No new store: the record is the existing hand-off record in workspaceState (4.7).

**What the reviewer sees:** a quiet pill, Changed since described; "Changed since the agent described it", with the changed files, in one row above its entries and, from Stage 2, in Prereview's comment in the note; and **Show what changed since**, which opens the step's files from the hand-off to now (`sinceHandoffUris`, src/review.ts:513-519). A step the agent rewrote shows "Note updated" instead; a new step has no record and is never stale.

**Per file.** A change to one step's part of a shared file flags every step that names the file, and updating only a step's lines doesn't clear its flag. Stage 3 narrows this to the code under each entry if the trials show it matters (open question 6).

**Where this rule falls short** (none of these is worth a more complex rule yet):
1. **Round 1 has no hand-off**, so nothing is flagged before the first one. With the walkthrough prompt the agent doesn't change the code, so this matters only when an agent keeps coding after writing the walkthrough and before the first hand-off; the update rule asks it to update the steps before it replies.
2. **A flag lasts one round.** The next hand-off keeps new hashes, so a step the agent never fixed is no longer flagged in the round after. The reviewer sees the flag in the round the code changed, which is when they read that change, and Ask the agent to fix the walkthrough turns it into a thread, which persists. Stage 3 carries flags forward once they are precise (before that: section 11).
3. **The reviewer's own edits** after the agent's reply (Apply suggestion, typing in a worktree diff) flag the steps they touch until the next hand-off, in wording that doesn't blame the agent.

### 5.3 Entries follow their code (Stage 3, only if the trials show the need)

**When:** only if the trials or use show written lines drifting across rounds (claims off, notes on the wrong line) or noise from per-file staleness.

**Records.** Per step, the hand-off record keeps the hash, the written lines, the lines its entries were placed on then (the written ones unless only its meaning changed) and the blob of each file the step names (of an unchanged one, its base blob), from the first hand-off after the step's meaning or lines last changed, and carries the record forward while both stay the same. Each hand-off that carries it forward takes the entries' placed lines and the files' current blobs again, so entries are followed one round at a time: comparing with the first record's blob would stop matching once more lines changed around an entry across rounds than `lineMap` compares (`DIFF_LIMIT`), losing an entry no round touched. What that comparison would still tell is carried instead: the files where code under the step's entries changed in earlier rounds, the entries whose lines were all gone, and the blobs from when the agent described the step, which Show what changed since starts from. A record a hand-off kept before entries were followed has only the hash and title: it still tells whether the agent rewrote the step, but the step is placed as written and not checked until the next hand-off replaces it.

**Placing an entry.** A new `stretch()`, next to `follow()` (src/model.ts:585-617) and built on `lineMap` (src/model.ts:522-535), carries the recorded range from that blob to the current text, for a file with unsaved edits the saved one, so entries match its hunks. It places the range from the first to the last of its lines still there, with whatever was inserted between them and as many lines as it lost at its edges; excludes lines added just outside its edges, which therefore show as uncovered, the safe direction; and, if none of its lines are left, puts it where they were, with a flag. Before a step has a record, and in a round where the agent changed its lines, its lines are used as written.

**As the reviewer types.** Today `edited()` only re-reads files in `sources` (src/review.ts:940-953, 943), which `reanchor()` fills only from threads with lines (src/review.ts:960-968). Entry files join `sources`, and entries are placed in `reanchor()`. Hunks come from git, which reads the disk, so entries in a file with unsaved edits stay placed in the saved file, and it keeps its coverage, until it is saved; otherwise entries and the hunks they claim would be in different versions, and the flags would flicker while the reviewer types.

**Not the thread rules.** A thread whose lines change is outdated; an entry is expected to change, so it isn't. Entries don't use thread positions or hints (src/review.ts:957-1008; section 11).

**What it changes.** Claims are exact across rounds. A step is stale when code under one of its entries changed since its record (`lineMap` between the record's latest blob and the current text, plus the files carried from earlier rounds), and stays stale until the agent changes the step, replacing the per-file, one-round rule of 5.2; Show what changed since then starts from the blobs from when the agent described it. Marks stop matching only on code under the step's entries, and are followed the same way: while the step says the same as when it was marked, each hand-off takes the mark's lines and blobs again and carries the files where code under it changed, and Show changes since reviewed starts from the blobs as marked. Notes sit above the followed first changed line. From Stage 5, a hand-off, and a write before a review agent reads, puts the lines of entries whose code moved back into the file, in the agent's form (open question 5).

### 5.4 Hints on mechanical steps (Stage 4)

Prereview labels each hunk that only mechanical steps claim, using its removed and added lines from the same `-U0` diff: "Looks like only the declared renames", "Looks like only whitespace" or "Looks like only the declared renames and whitespace" when it passes the rule below, "Can't tell: <reason>" otherwise, and "Disproved: renamed inside a string: read it" as a warning. A hunk that a non-mechanical step also claims is read there: the mechanical step doesn't label, list or count it. **The labels are hints, never confirmations.** Three adversarial rounds each found 20 or more ways a behavior change passed the rule, so a hunk that looks mechanical is still part of its entry's tour stop, counts under Read, and is ticked only with its step or by hand; nothing is skipped, grouped or ticked in one click on a label (section 11). The principle: a change that could alter behavior or what users see never looks mechanical; where Prereview is unsure, it says "can't tell" with the reason.

**Strings from the whole file.** With `-U0`, a hunk on a middle line of a multi-line string shows no quotes, so a line alone can't tell strings from code. Prereview reads both versions of each file a mechanical step names, the base blob and the target's (in a worktree the file on disk, hashed with `-w` and read back by that id, so the text is the version it records), from the top, and takes a hunk line's code, literals and comments from there, by the line numbers in the hunk header; a hunk line the file doesn't hold at that line isn't read. It reads JavaScript and TypeScript (strings, templates with the code in their `${…}`, regular expressions, comments), C, C++, Objective-C++, Java, Go (with raw strings) and JSON, C#, Python (with triple-quoted strings), Rust (with raw strings, nested comments, and lifetimes that aren't quotes) and CSS; Markdown and plain text have no literals. Whether a slash starts a regular expression is decided on the code before it on its line with comments left out, so `export default /a  b/`, `= /* x */ /a  b/` and `[.../a  b/]` hold one; where a slash after a closing bracket, after another slash, after TypeScript's postfix `!`, at the start of a line or after only comments can start a regular expression or be a division, it follows both readings and knows a line only when they agree; a reading in which a regular expression or a one-line string doesn't end on its line is dropped. It knows no line of a file it can't read through, one that ends inside a literal or comment, one with a carriage return not followed by a line feed (or, in JavaScript, U+2028 or U+2029), which ends a line where git doesn't, a Java file with a `\u` escape, which Java reads before anything else (`\u0022` is a quote), a `.ts` file starting with `<` (a Qt translation file), or one with strings it doesn't read (C++ raw strings, Java text blocks, C# verbatim and raw strings); and no line with code it doesn't read in a string, a Python f-string's or C# interpolated string's `{…}`. Other file types, HTML, Vue, Svelte, YAML, shell, Kotlin and `.m` (MATLAB as well as Objective-C) among them, it doesn't read. A hunk with a line it doesn't know gets "can't tell" ("it may rename inside a string", or "the whitespace may be inside a string").

**Markup.** `.jsx`, `.tsx`, and `.js`, `.mjs` or `.cjs` files whose base or new version holds JSX (a tag such as `<h1>` or `</div>`) are markup: their text can be element text users see, even on a line of its own as Prettier lays it out. There a rename is applied only inside a `{…}` opened on its line in which no element opens before it, as JSX can hold elements in braces (`{show && <span>total</span>}`, `content={<p>total</p>}`), and not as a lowercase tag name, which names an HTML element; a whitespace difference never looks mechanical. Only in markup is a single quote between two letters or digits an apostrophe, as in JSX text; elsewhere it is a quote, so `return'key'in o` holds a string.

**Checkable renames.** A declared rename is applied only when both names are identifiers, not keywords, literals or numbers; not globals or built-ins of the languages Prereview reads, which a declaration can shadow or replace (JavaScript's and the browser's globals such as `location`, `fetch` and `status`, the window's `on…` handlers, Node's globals, Python's built-ins such as `open`, Go's predeclared names and common C library functions); not names code finds by their spelling (Python's dunder names, `toJSON`, `then`, `toString`, `valueOf`, `constructor`, `Symbol`, React's and Next.js's lifecycle and data functions, Go's `String`, `Error`, `MarshalJSON` and other interface methods, Rust's trait methods, C++'s names found by argument-dependent lookup such as `swap`, `begin` and `to_json`, framework hooks such as SvelteKit's and Remix's `load`, `meta` and `headers`, Alembic's `upgrade`, gunicorn's `post_fork` and Gatsby's `createPages`, and names starting with `test`, `Test`, `Benchmark`, `Example`, `Fuzz`, `pytest_` or `on` and a capital; this list can't be complete); the names differ by more than letter case, start with a capital alike, as Go exports by the first letter, and have the same leading underscores, as Python's `import *` skips names that start with `_` and mangles those that start with `__` in a class; no mechanical step maps the old name to another new name, or another old name to the new name; the step's own hunks rename a declaration of it, a removed line whose code declares the old name (`function`, `const`, `let`, `var`, `def`, `func`, `fn`, `static`, `#define`, TypeScript's `interface` and `type`, which compile away, or a C-family function after its type, `void` included, also with its body on the line, its type on the line before, as GNU style puts it, or its parameters going on to the next line), in a file Prereview reads that isn't prose, and an added line declaring the new one, each at a place where renaming the name could be checked (below), so it can't rename what the repository doesn't declare, such as `Math.floor`. A class, struct, enum, record, trait, module or another language's type doesn't count: its name is in default output and exceptions (`OrderLine { n: 1 }`, `__main__.QuotaExceeded: over`), `%T`, `constructor.name`, `cls.__name__` registries, and the table, route or view a framework derives from it (a Django model, an ASP.NET controller), and a public Java class must match its file. Declarations of what is defined elsewhere don't count either: a line with `declare` or `extern`, a function, type or module that ends in `;` without a body (a C prototype, a TypeScript overload or ambient function, Rust's `mod m;`), and any line of a `.d.ts` or `.pyi` file. Nor do methods and members, which a framework or interface can call by name. Nor does a declaration where code can find what it declares by its name: a function (also an anonymous function or arrow assigned to a variable, which takes its name) whose old name the base uses, outside Markdown and plain text, other than to call (`f(`), declare or import it (`f.name`, `f.__name__`, `app.command()(f)`, `<F />`, `export default f`, a mention in a comment; `git grep -w -n -F -e <old> <merge-base>`); a function or value in a file a framework finds by its path (`conftest.py`, `*.conf.py`, `gatsby-*`, SvelteKit's `+…` files and hooks, Next.js's `page`, `layout`, `route`, `middleware` and other special files, anything under `migrations/`); a function or value in a Python file when any Python file of the new version uses `getattr`, `globals`, `vars`, `dir`, `__dict__`, `sys.modules`, `import_module`, frames, `funcName` or `__qualname__`; in a C-family file when any uses `__func__`, `dlsym`, `##` or a function-like macro that stringifies or goes on past its line; and in a JavaScript file when a namespace import, `export *`, dynamic `import()` or `require` names a module whose last path part is the file's name (or `index`'s folder), or one Prereview can't tell, or any file uses `eval`, `Function(` or a global object indexed by a computed name; the new name doesn't occur as a whole word in the merge-base tree (`git grep -w -q -F -e <new> <merge-base>`), and the old name doesn't in the new version (`git grep -w -q -F -e <old>` on the target commit's sha for a branch review, since a branch named like a top-level path makes `git grep` fail; in a worktree both plain and with `--untracked`, which skips tracked files that match an ignore pattern), each with 5.1's git flags and a failure counting as an occurrence; and every line of the new version with the new name as a whole word (`git grep -w -n -F`) is an added line of a hunk that equals, token for token, a removed line of that hunk with the renames applied, each removed line used once, so no second declaration added beside the renamed one, in a hunk another step claims or in another file, binds the new name. With renames, Prereview keeps the lines of every changed file's hunks for this. Otherwise call sites switched to a different function, one the base had, one added while the old stays or one added beside the new, would look mechanical. A hunk whose removed lines contain the old name of a rename not applied, as a whole word, gets "can't tell" ("a rename Prereview can't check").

**Where a renamed word is.** Even a checkable rename doesn't look mechanical where the old name may name something the repository doesn't declare, or the same name elsewhere ("a rename of a property, key or imported name, which Prereview can't check"): after `.`, `?.`, `::`, `->` or `#` (a member, such as `process.env.API_KEY`); followed by `:` at the start of a statement or after `{`, `(`, `,`, `;` or `:`, or by `=` at the start of a statement or after `{`, `(`, `,` or `;`, not after an annotation's `:` (an object key, interface member, field or keyword argument, such as `{ userId: id }` or `f(timeout=5)`, but not `store: UserStore = …`); between `{` or `,` and `}` or `,` with a `{` as the innermost open bracket (a shorthand property or destructured key, such as `res.json({ userId })`, but not an argument such as `g(1, onDone, 2)`); and in an import, unless it is a one-line import from a relative path that resolves, with the usual extensions or `/index`, to a file whose hunks rename the declaration (`import { a } from './money'`, `from .money import a`), so a gitignored generated module or a submodule doesn't count. The characters next to it are found across lines, so `{` on the line above counts. Nor does it look mechanical where code outside the repository can find the name ("a rename of a member or method, which frameworks, interfaces and serializers can find by name"): directly inside the `{…}` of a class, struct, interface, enum, record, union, impl, trait, `declare` or `extern` block, or an anonymous class (`new X() {`), which covers fields, methods, getters and Java getters that serializers read; as a JavaScript object's key, method or getter (`{ total() {} }`, `{ get total() {} }`), where the `{` follows an operator, bracket, comma or a word such as `return` or `default`, unless the word follows a `:` or `...` as a value; as the name of an indented Python `def` or `class`, such as a Django view's `get_queryset` or a `cmd.Cmd` `do_*` command; or as a Go method's name after its receiver. Nor after a decorator, annotation or attribute on the line before (`@app.task(…)`, `@Entity`, `[Serializable]`, `#[derive(Debug)]`), which can use the name; inside a macro, which can turn it into text (any Rust `name!(…)`, C#'s `nameof(…)`, a C-family call to a name in capitals such as `NAME(x)` with `#define NAME(x) #x`, to `assert`, whose failure prints its argument, or to a function-like macro the file defines in any case); in a file whose either version has a Python `from … import *`, a Go dot import, a C++ `using namespace` or a JavaScript `with (`, which bind names `git grep` can't see there and can take the place of the renamed one ("a rename in a file whose star import, using namespace or with can bind the new name"); on a C or C# preprocessor line or a Rust attribute line (`#include <total.h>`, `#[cfg(fast)]`), which can name a file or a build setting; in a comment, which tools can read as a directive (`//go:build`, `/* webpackChunkName: "x" */`, eslint and TypeScript pragmas, Rust doc tests); in Markdown and plain text, which users read and a program can print; or in CSS, whose names can be CSS's own (`visibility: hidden`).

**The rule**, in order, with "tokens" meaning tokens separated by spaces and tabs (a line's final carriage return dropped; JSON doesn't take a vertical tab or form feed as whitespace) and the step's `renames` applied to the removed lines' code as whole words:
1. **A moved file, a symlink or submodule, or a hunk without lines** gets "can't tell". A symlink's or submodule's text (mode 120000 or 160000) is a target, which decides what runs, so it is never read as code, even when its new target differs only in whitespace or a renamed word. Nor is a hunk with a carriage return anywhere in a line but its end, which ends a line in JavaScript, C, Java and C# where git doesn't (`// note\rx = 2;` runs `x = 2`). A file git shows as renamed (status R) never looks mechanical, also when it has lines that only differ in whitespace or renames: where a file is and what it is called decide what runs in ways no list covers (a test that leaves discovery, a route, a Django management command, a Cargo binary in `src/bin/`, a Go file moved into `testdata/`, a Nuxt plugin), and other files can name it by its path (CI running `./scripts/deploy.sh`, `package.json`'s `bin`, a Dockerfile, `.npmignore`). A move is cheap to read. Nor is any other hunk without lines (a binary file, a mode change), nor any hunk of a file whose mode changed: `readRaw` drops both modes (src/git.ts:200), so the `-U0` header's `old mode` or `new mode` line tells.
2. **A hunk with only added or only removed lines** gets "can't tell": it may be moved code (Stage 5's move hints show beside the label).
3. **A declared rename inside a string literal**, also one Prereview can't check, on a removed line, where the added lines' literals hold the old name fewer times, disproves the claim ("renamed inside a string: read it"), because renaming a key changes behavior. The code inside a template literal's `${…}` counts as code; Markdown and plain text have no literals; in markup a single quote between letters or digits is an apostrophe, as in JSX text. It disproves only in JavaScript, TypeScript, C-family, Java, Go and JSON; in C#, Python and Rust, whose strings can hold code Prereview doesn't read (`$"{x}"`, `f"{x}"`, `format!("{x}")`), the hunk gets "can't tell" ("it may rename inside a string").
4. **Different tokens.** If the removed lines' tokens differ from the added lines' tokens, the hunk gets "can't tell", as "more than the declared renames" when the step declares `renames`: a moved file's import paths, reformatting that changes tokens, regenerated code that .gitattributes doesn't mark, or a behavior change.
5. **Changed line breaks.** If the tokens match overall but not line by line, the hunk gets "can't tell": a changed line break never looks mechanical. In JavaScript, `return x + 1;` returns 2 for x = 1, and `return` with `x + 1;` on the next line returns undefined.
6. **Whitespace within lines.** If each removed line has the same tokens as its added line, the hunk looks like "only the declared renames" when the lines are otherwise identical. When whitespace differs too, it looks like "only whitespace" (or "only the declared renames and whitespace") only in file types where whitespace outside literals never matters: C-family (C, C++, Objective-C), Java, C#, Go, Rust, JavaScript and TypeScript (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`; not `.jsx` or `.tsx`, where whitespace in element text is output), and JSON; not CSS, where whitespace after a backslash is part of a name (`.foo\ bar`, `.\31 23`) and a custom property keeps its text, nor `.m`. There, whitespace that differs inside a string, template or regex literal, also one that spans lines, gets "can't tell" ("whitespace inside a string"), nor whitespace inside a comment, which tools and compilers read (a cgo preamble, a webpack magic comment, `/// <reference path>`, `//go:embed`), apart from a comment line's indentation and whitespace at the end of a line ("whitespace inside a comment, which tools can read"), nor whitespace in markup, a `.js` file with JSX included. Nor, in C and C#, whitespace on a preprocessor line, as `#include <my file.h>` holds a file name; in C-family files whitespace on or after a line ending in a backslash, which joins the next line to it (`-\` then ` -b` is `- -b`, not `--b`); in a Go file that imports "C", whose comment before the import is C; or on a Go `//line` directive, which counts only at the start of a line. In every other file type, Python, YAML, Makefiles and Markdown included, a whitespace difference gets "can't tell": indentation is syntax in Python, make keeps the trailing space in `FOO = bar `, YAML keeps trailing spaces in block scalars, and Markdown breaks a line at two trailing spaces.

Prereview can't judge a hunk it can't tell about, and its label says so instead of suggesting the agent's claim is false.

**Every hunk stays something to read:** the step's card counts the hunks that look mechanical, shows Looks mechanical next to the agent's Mechanical when all do, lists disproved hunks and those with more than the declared renames as mini-diffs, using the suggestion renderer (media/overview.js:1034-1061), and counts the others it can't tell about; each hunk is part of its entry's tour stop, which a mini-diff opens at its hunk's line and whose Prereview note carries the labels, with the hunk's line on those that aren't Looks like (4.3, 4.4), and counts under Read.

**The version it reads.** In a worktree a file whose id differs from the one hashed before `git diff` worked out the hunks isn't read, as lines written in between are in no hunk, nor one whose text on disk differs from the stored blob other than in line endings, as a clean filter such as `ident` from `.git/info/attributes` can make it, since `--attr-source` doesn't override that file; the cached id of an unwritten hash is reused only while size, modification time, change time and inode match, as a write can set the modification time back but not the change time.

**`mechanical: true`** stays the agent's claim, whatever the hints: labelled, read in order, and never skipped, grouped or ticked in one click.

### 5.5 Getting it fixed

- **The agent** follows the update rule (section 3).
- **The reviewer** can click **Ask the agent to fix the walkthrough** (1b). It appends a request to the general composer, after anything already typed, and focuses it, through the checks design's composer helper (its section 6), which the first of walkthrough 1b and checks 2 builds (Order, checks design, section 7). Appending never pushes down the `blocking:` that the checks design's Send to agent puts at the start (`commentKind` reads only the start, src/model.ts:79-81).
  - The request names the stale steps and lists the uncovered hunks as `path:start-end` mentions. It asks the agent to check the steps, not to update them: a flagged step's text can still be right, and a needless rewrite shows "Note updated" and, from Stage 2, voids the step's mark (4.6). For example: "Please check whether steps `checkout` and `rename` still match their code, change a step only if it doesn't, and say which in your reply. No step explains `src/legacy/promo.ts:12-14` or `test/api/fixtures.ts:1-40`; add each to the step it belongs to, or to a new one."
  - It becomes an ordinary thread with a status and a reply. The reply says which steps changed, those steps show "Note updated", and the hunks a step now claims leave Not in the walkthrough. From Stage 3 a stale flag stays until the agent changes the step, so a step it checked and left as it was stays flagged; the thread holds its answer.
  - The button is hidden when the composer isn't shown: today it shows when the diff has files (media/overview.js:423), and with the checks design also whenever the review has checks.

## 6. The flow, with the example

**Round 1:** the reviewer sends the walkthrough prompt for the 18-file change, gets the card of 4.1, tours every step (the pseudo-step's stop at `checkout.ts:140-141` gets "blocking: unrelated, revert it."), and hands off. **Round 2:** the agent replies, reverts the rate limit, restores the symbol, changes the rounding and rewrites step 2, adds `test/api/fixtures.ts` but, against the update rule, in no step, and runs the checks again. It also changes code in step 3 but leaves step 3 as it was, and leaves `src/legacy/promo.ts` in no step. The card:

```
 +- (*) Agent wrote a walkthrough · 5 steps ----- 2 of 5 reviewed · 3 changed since you reviewed them -+
 |  [> Review changes: 2 The cart applies one code]                                                    |
 | (~) 2  The cart applies one code          Changed since reviewed · Note updated      [Show changes] |
 | (~) 3  Checkout accepts a code            Changed since reviewed · Changed since described          |
 |        [P] Changed since the agent described it: src/api/checkout.ts, src/cart.ts   [Show changes] |
 | (~) 5  Rename formatPrice to formatMoney  Changed since reviewed · Changed since described          |
 |        [P] Changed since the agent described it: src/emails/receipt.ts, src/cart.ts [Show changes] |
 |        [P] 31 of 31 changes look mechanical.                                                   (4)  |
 | (v) 1, 4                                                                                            |
 | (!) Not in the walkthrough   [P] src/legacy/promo.ts         +3 -1                         [Open]   |
 |                              [P] test/api/fixtures.ts (new)  +40                           [Open]   |
 |     [Ask the agent to fix the walkthrough]                                                          |
 | [P] Verification   4 reported · 2 not run                                               Checks ->   |
 +-----------------------------------------------------------------------------------------------------+
```

Step 5 lists `cart.ts` only because the rule is per file (5.2). **Continue** visits steps 2 and 3, with since-reviewed diffs, then `test/api/fixtures.ts`, and step 5, whose changes now all look mechanical, a hint that doesn't skip them; `src/legacy/promo.ts`, visited in round 1 and unchanged, isn't visited again. Ask the agent to fix the walkthrough sends the request shown in 5.5.

## 7. Stages, and where each touches the code

**Why hunk coverage is in 1b.** It is the main check, within the limit of bare paths (5.1), and needs no anchoring in the round the walkthrough was written, so it doesn't wait for Stage 3.
- **Not in 1a:** about 400 lines with tests, mostly parsing git's patch output so that no configuration or environment (textconv, submodule diffs, prefixes, quoting, `GIT_DIFF_OPTS`) can hide or merge a hunk. That would make 1a half again as big and put the most fragile parsing before the trials, which need only a throwaway script for it: they ask whether agents write walkthroughs worth reading, and whether their entries make hunk coverage worth building.
- **First in 1b, if the trials show it pays:** it comes before anything that guides the reviewer, and the tour builds on it (the pseudo-step, notes at the first changed line, auto-ticks by hunks). If agents mostly write bare paths, or most hunks the overlap rule leaves unclaimed are near misses, Not in the walkthrough stays at files, and `changedHunks()` moves to Stage 2, which needs it for notes and auto-ticks.

Sizes use one scale in both designs: S under 300, M 300 to 800, L over 800 lines with tests.

| Stage | Size | Builds on |
|---|---|---|
| 1a. Map, read-only, with the joint trials before its card | L, about 900 lines with tests | main |
| 1b. Map, complete and checked | L, about 1,100 lines with tests (can ship as two PRs) | 1a and the trials |
| 2. Tour | L, about 1,000 lines with tests | 1b |
| 3. Entries follow their code | M, about 600 lines with tests, only if needed | 1b; 2 for marks |
| 4. Hints on mechanical steps | M, about 450 lines with tests, only if the trials show agents mark mechanical steps | 1b |
| 5. Polish | S to M per item, pick as needed | – |

**Stage 1a: Map, read-only (L, about 900 lines with tests)**
- **Format** (section 2), src/model.ts: types and `Thread.step` (21-42), without `renames`, read from 1b, whose step hash is its first user; parsing in the constructor (286-341), `step` in the thread loop (292-332); `walkthrough` after `threads`, ids filled in (386-408).
- **Instructions** (section 3): the five changes at src/model.ts:55, 58, 59-60 and 71 in `WALKTHROUGH_AGENT_INSTRUCTIONS`, written by `toString()` when the key exists (389); `WALKTHROUGH_PROMPT` (97-101); `handOff()` (src/review.ts:482-490) writing a readable file whose instructions are out of date (unless checks stage 1 built that) or whose step ids Prereview filled in.
- **Lock files:** `LOCK_FILES` (src/git.ts:18) gains deno.lock, pdm.lock, pixi.lock, Package.resolved, gradle.lockfile, .terraform.lock.hcl, conda-lock.yml and renv.lock, which also join Changed Files' "Generated and lock files" group (src/filesView.ts:18).
- **Prompt** (section 3): `sendToTerminal(prompt)` (src/controller.ts:247-265); Copy and Send commands next to the others (src/controller.ts:447-462), also run by the overview's buttons, stopping the review's runs first if checks stage 2 came before (Order, checks design, section 7); palette entries with `when: prereview.active && !prereview.noFiles && prereview.walkthrough == none`, the key, `unsafeNames` included, set in `updateUi` (src/controller.ts:199-205).
- **Reading order** (4.4): `orderFiles(files, rank?)` (src/fileTree.ts:33-36), its six call sites, and Open All Since Viewed (src/controller.ts:418).
- **Entries:** "context", "generated" and "not found" (5.1).
- **Overview** (src/overview.ts): the walkthrough view model in `state()` (232-313), bodies rendered by `markdown()` (328-338); `step` on `ThreadView` (33-47) and in `where()` (363-368); messages for opening an entry and for the prompt (151-230).
- **Overview page** (media/overview.js and media/overview.css; 4.1): the card with Look closely, steps with one expanded, entries with notes that open beside, Not in the walkthrough by file, the Verification row (once checks stage 1 exists), the empty and can't-be-read rows; step labels on thread cards (media/overview.js:962, 976).
- **Manifest and docs:** the two commands in package.json, covered by the manifest test (src/test/manifest.test.ts:18-34), including the new context key (27-34); no new settings (package.json:842-856); the README's Use and The review file; `src/walkthrough.ts` in CONTRIBUTING.md's layout (33-42).
- **Tests:**
  - model.test.ts: forms, line 0, unreadable entries (`"startLine": "40-96"`, a `lines` key, `endLine` alone, `6-0`) counted and never whole-file, `{file, startLine: 40, endLine: 96, side: "new"}` read, numeric and duplicate ids, key order, the instructions only with the key, the skeleton only from the prompt and only without the key;
  - git.test.ts: the added lock files in the `generatedPaths` test (212-216);
  - fileTree.test.ts: the rank;
  - walkthrough.test.ts: the rank, files no step names, a folder entry counted as not found, `unsafeNames` for a `target` with `$(`.
- **Joint trials.** Both designs' instruction texts are tried in the same runs: three real changes each from Claude Code, Codex and Cursor, through a second round, before either card is built, once the agent side is in (format, instructions, prompt, skeleton). The author runs them on their own accounts, about 37 agent runs plus the review comments that drive round 2; the implementer supplies the trial build, which writes both texts (the walkthrough's five changes; the checks paragraph, with `checks` in the clause and the prompt), and the measuring scripts. If only one design is built: without checks, the build writes only the walkthrough's texts (the prompt without `checks`) and the AGENTS.md round below is dropped, about 34 runs; without the walkthrough, the trials are, per agent, the plain-prompt change through two rounds, the AGENTS.md or CLAUDE.md round and a review-agent run on a file with empty `checks`, about 12 runs. This design owns the protocol; each design lists what the trials measure for it and what that decides (checks: its stage 1).
  - **Runs.** Per agent, one change has 15 or more files and a `-U0` diff over 30 KB, and one renames an identifier across several files and moves one of them. Round 2's review comments are scripted like Stage 3's Done when: an insertion above another step's entry in a shared file, an edit inside a step's range, and a new file. In one change a thread awaits the agent when the walkthrough prompt goes out, and in another the repository's git config sets `diff.interHunkContext`, `diff.external` and a `core.pager` that rewrites `@@` lines. Per agent also: a review-agent run on a file with steps and one on a file with the empty skeleton and empty `checks`, both recording whether the agent ran any check or edited `checks`; one change whose walkthrough round is rerun with the instruction asking to print only the `diff --git` and `@@` lines; one round with a line in AGENTS.md or CLAUDE.md asking agents not to run checks; one change reviewed with `AGENT_PROMPT` alone, on a file without the `walkthrough` key, through a second round, recording the checks design's metrics and whether every thread awaiting the agent got a reply (open question 1). Once, by one agent: a walkthrough round on a fetched branch checked out nowhere.
  - **Walkthrough metrics**, per agent:
    - files no step names;
    - entries and steps that couldn't be read, with their shapes, counted apart from whole-file entries;
    - ignored instructions: steps numbered 1, 2, 3, lock files in steps, code or existing threads changed on the walkthrough prompt, round-2 hunks in no step, checking out the branch checked out nowhere or running its checks, and whether it wrote the walkthrough in several edits;
    - tokens and wall time of the walkthrough round, the checks part separate, and of round 2's step updates, with how many entries they refreshed and how many round-2 entries kept round-1 lines although their code moved;
    - steps 5.2's per-file rule flags in round 2 although the edits in their files touched none of their entries' lines (open question 6);
    - whether it replied in round 2 to every thread awaiting it (open question 1);
    - in the review-agent runs, any edit to `walkthrough`, and any thread with `step` and its author;
    - whether it used `mechanical` and `renames`, and how many of the hunks its mechanical steps claim a throwaway version of 5.4's rule finds look mechanical;
    - from a throwaway script applying 5.1's overlap rule to `git diff -U0`, in both rounds and the rerun, with and without a line of slack: entries that are whole-file for files with several hunks, unclaimed hunks and how many are real changes rather than entries a line or more off, entries running 3 or more lines past every hunk they claim, and single ranges claiming several hunks.
  - **They decide:** 1b's tolerant shapes; whether 1b builds hunk coverage (only if line ranges are common and the unclaimed hunks are mostly real); whether the wording for lines needs work (if ranges often over-claim, or the rerun claims at least as many hunks for clearly fewer tokens); open questions 1, 2 and 6; whether Stage 3 is needed; and whether Stage 4 is (only if agents mark mechanical steps and the rule finds most of their hunks look mechanical).
- **Done when:** the trials produce usable walkthroughs from the prompt, with ids stable through the second round, and the card looks right in a light, a dark and a high-contrast theme.
- **Value:** the agent's story of a large change in a couple of minutes, files read in its order with a note each (Cmd/Ctrl+Alt+V follows it), undescribed files standing out; no new git diff, anchoring or VS Code API; real agents tested against the instructions before anything else is built.

**Stage 1b: Map, complete and checked (L, about 1,100 lines with tests)**

It can ship as two PRs, coverage and stale steps first. Without hunk coverage (see the trials) it is about 400 lines smaller, and Stage 2 that much larger.
- **Hunks** (5.1): `changedHunks()` in src/git.ts, wired into `loadChanges` (src/review.ts:720-774), with the skip rule, the refresh queued from `reload()` and `update()`, and the `announce` snapshot (329-350).
- **Coverage** (5.1) in src/walkthrough.ts: claims, uncovered hunks, entry counts and flags, step flags, per-step sizes, Large step, and the budget (Read, Generated).
- **Stale steps** (5.2): hashes and titles in the hand-off record (src/review.ts:195, 482-490), what the reviewer sees, steps in the since-hand-off line (media/overview.js:669-677), and `createReview` (src/review.ts:103-115) clearing that record (4.7).
- **Ask the agent to fix the walkthrough** (5.5).
- **Step threads** (4.5): Comment on this step, with `addThread` taking `step` (src/model.ts:343-349, src/review.ts:352-359); overlapping threads listed under their step; About a removed step.
- **Progress** (4.6): step state from file ticks, a Steps meter (media/overview.js:640-658), Open step as one diff (like src/controller.ts:424-431).
- **Changed Files** (4.2; src/filesView.ts:88-107): step numbers, first note, Markdown tooltips, labels; the tree message (src/controller.ts:177).
- **Also:** the arrival notice; the step list's keyboard model; step numbers in the files card; the tolerant shapes the trials recorded (none: the trials were skipped); `renames`, read here for the step hash (5.2).
- **Shared pieces** (Order, checks design, section 7), unless the checks design built them first: the git version check and global options, `mode` on `ChangedFile`, the Memento `createReview` takes, and the composer helper.
- **Tests:**
  - git.test.ts: a textconv driver, `diff.submodule=diff`, `diff.noprefix` and `diff.mnemonicPrefix`, `GIT_DIFF_OPTS` in the environment, an fsmonitor hook and a clean filter the checkout's .gitattributes selects (neither runs), a quoted path, a path with a space and one ending in a space, renames (also into a generated folder), deletions, binary files, empty files, mode-only changes, symlinks and `\ No newline at end of file`, untracked files, a file removed from the index and written again, and a changed file missing from the patch;
  - walkthrough.test.ts: claims, deletions, bare paths, hunks without lines claimed by a range entry, counts on entries that claim several hunks, generated files, sizes, a hunk two steps claim counted once in the budget, stale steps;
  - review.test.ts: a walkthrough written into the file alone gets coverage, and a change event fires when its hunks arrive; an uncommitted `chmod +x` refreshes the hunks; a step goes stale after an agent edit, clears when rewritten but not when only its lines change, and gets a new record at the next hand-off; the reviewer's edits before a hand-off flag nothing.
- **Done when:** a scripted round 2 flags exactly the steps the per-file rule predicts, lists the new file, and lists no hunk a fresh step claims. The script has an edit inside a step's range in a file only that step names, a rewritten step with an edit in its own file, and a new file.
- **Value:** the card can be checked: every hunk outside lock and generated files, which are counted under Generated, is claimed or listed, so a drive-by change shows up when its file is in no step or lies outside its file's entry lines (a bare path claims all and says how many); round 2 flags the steps the agent left behind; step comments, progress and labels complete the map.

**Stage 2: Tour (L, about 1,000 lines with tests)**
- **Spike first (4.3).**
- **Review state** (src/review.ts): the marks and tour keys next to the other keys (73-99), cleared and kept as in 4.7 (`deleteReview`, 119; `createReview`, 103-115); `stepState` and `setStepReviewed` with one combined undo entry (400-403, 636-683); auto-ticks by hunks; the files of marked steps tracked in `loadChanges` (759-773); marks in the `announce` snapshot (329-350).
- **Controller** (src/controller.ts): Continue, Next and Previous Stop, Mark Step Reviewed and Show Since Reviewed next to `goToThread` (280-306); `openNoteLink` next to `openPath` (309-317); `prereview.inStep` next to `updateViewedContext` (208-221); stops through `openDiff` (550-555).
- **Notes** (4.3): `WalkthroughNotes` in src/comments.ts; `changedHunks()` marks whitespace-only hunks while parsing.
- **package.json** (4.4): the Cmd/Ctrl+Alt+V split on `resource in prereview.inStep` (365-370, and 595 with its `||` in parentheses); Next and Previous Stop in the title bar on the same condition; note menus filtered by `commentController == prereview-walkthrough`, like 626-642; `openNoteLink` declared and hidden from the command palette like `openPath` (221, 677); Continue Walkthrough in the Changed Files title.
- **Overview:** Start or Continue walkthrough as the status card's idle action (media/overview.js:597); reviewed toggles, Space, Show changes since reviewed; entries opening as tour stops; the pseudo-step.
- **README:** Use says a + on a note's line, and Add File Comment in a file whose note sits above line 1, toggle the note, and Hide notes frees them; Privacy (README.md:100-104) says step marks keep snapshots, as viewed files do.
- **Tests:** review.test.ts (marks, derived state, auto-ticks, undo, uncovered hunks visited by content, keys cleared by Finish and by `createReview` but kept when the file vanishes), comments.test.ts with the fake controllers (src/test/fakeVscode.ts:138-164), and smoke.ts for the + next to a note (4.3).
- **Value:** one key walks a 40-file change stop by stop with the author's explanation at the code; a file shared by two steps comes up in each with its own note; nothing unvisited is marked reviewed; round 2 revisits only changed steps and new or changed code no step explains.

**Stage 3: Entries follow their code (M, about 600 lines with tests; only if the trials or use show drift or per-file noise)**
- **Following** (5.3): `stretch()` in src/model.ts, from per-step records carried forward in the hand-off record.
- **As the reviewer types:** entry files in `sources`, entries placed in `reanchor()` (src/review.ts:957-979), entries and coverage held for files with unsaved edits.
- **Precise rules:** exact claims across rounds; staleness by the code under entries, kept until the step changes; marks by the code under entries; notes placed from followed lines.
- **Tests:** model.test.ts: `stretch`; review.test.ts: an insertion above an entry keeps it in place and keeps its mark, also when the agent then updates its lines; an edit inside one step flags only that step in a shared file, a rewrite clears it, the flag survives a hand-off, and a restart keeps it all.
- **Done when:** a scripted round 2 shows exactly one stale step, one uncovered file and no false uncovered hunks. The script has an edit inside one step in a shared file, an insertion above another step, and a new file.
- **Value:** later rounds stay as exact as round 1, without relying on the agent to keep line numbers right or on Prereview rewriting its walkthrough.

**Stage 4: Hints on mechanical steps (M, about 450 lines with tests; only if the trials show agents mark mechanical steps whose hunks the rule finds look mechanical)**
- **Checking** in src/walkthrough.ts, on the hunk lines `changedHunks()` keeps for mechanical steps, by the rule in 5.4 and a fixed list of extensions, with the `git grep` for checkable renames in src/git.ts. Its results are labels only.
- **Labels** (5.4): in Prereview's notes at the step's stops, in Changed Files, and in the step's card, with the Looks mechanical pill and mini-diffs.
- **Nothing skipped:** a mechanical step's stops stay its entries, its hunks count under Read, its files are ticked only with the step or by hand, and Changed Files' group stays generated and lock files.
- **Tests:** renames, a rename that changes the mode, renames and whitespace inside string literals, also on the middle line of a multi-line string and in raw strings, renames without a declaration, of a property, key or imported name, to a magic name or by case, and declared differently by two steps (can't tell), renames in element text and whitespace in a `.js` file with JSX (can't tell), moves that change a file's name or that a place decides (can't tell), `renames` of `false` to `true`, of `10` to `100` and onto a name the merge-base already has (can't tell), a rename whose old name is still defined in the new code (can't tell), a moved file's import paths (can't tell), whitespace within lines in a TypeScript file (looks mechanical) and in a `.tsx`, Python, YAML, Makefile and Markdown file (can't tell), a line break after `return` (can't tell), hunks with only added or only removed lines, hunks without lines, hunks a non-mechanical step also claims, a hunk that looks mechanical still in a tour stop and counted under Read, and the group holding only generated and lock files.
- **Done when:** in the example, `receipt.ts:18` is "Can't tell: more than the declared renames" and the other rename files look like only the declared renames, all of them read in the tour.
- **Value:** a 10-file rename comes with hints on which changes look like only the rename and which don't, so the reader knows where to look hardest; nothing is skipped on a hint, since agents hide behavior changes in mechanical steps and the rule can't rule them out.

**Stage 5: Polish (pick as needed)**
- **Group by Step** toggle in Changed Files, the folder tree staying default. It needs several nodes per path, unique ids and reveal under the current step; the toggle follows the `setHideViewed` pattern (src/controller.ts:319-324). Each step's files show as a folder tree, then Not in the walkthrough, then the generated group.
- **Copy Review as Markdown** includes the walkthrough (src/model.ts:123-139); with checks stage 3, which adds the checks, it makes a ready pull request description. Agent text goes in code spans, bodies in fenced blocks, as GitHub links nothing there; Not in the walkthrough only for the open review, whose hunks are known.
- **Hints:** one-line hints after other steps' entries and after uncovered hunks, following `decorateThreads` (src/comments.ts:229-248), with a new color (package.json:390-411). A hint goes on the first changed line and names the step and note; without the tour's notes, every step gets them.
- **Identical edits:** within a step, at least 3 hunks with the same removed and added lines after trimming outnumbering the rest are summarized in the card, "15 changes are the same edit; 3 differ", with the edit once and the others as mini-diffs, and in the tour notes. Hints only: every hunk stays a stop and counts under Read.
- **Moved code:** 3 or more lines in a row, 2 of them with a word character, that one hunk adds and another removes, after trimming, label both "Looks moved" (from the file, to the line), with the matching lines around them such as closing braces, and a hunk with other lines "Not only moved", in the card, the tour notes and Changed Files. Not within a hunk, as indenting code into a block isn't a move, nor from a hunk that adds the lines back, as that makes a copy, nor in generated files. Hints only, like Stage 4's labels.
- **Line write-back at hand-off** (open question 5): at a hand-off and before a review agent reads, the lines of entries Prereview followed elsewhere, unless all their lines are gone, go into the file in the agent's form (`path:start-end` or `startLine`/`endLine`); the record and tour visits are updated to the new lines, so the step goes on following and isn't rewritten.
- **Value:** faster skims of very large changes, a pull request description for free, and a tree that can mirror the steps.

## 8. Limits

- **Notes are unverified** in VS Code 1.99 and Cursor, and may not render without commenting ranges, in multi-diffs or next to collapsed regions; the spike settles this first, and the overview narrates wherever notes don't show (4.3).
- **Settings** can hide notes (`comments.visible` off, Zen mode, Toggle Editor Commenting), fold away their line (`diffEditor.hideUnchangedRegions.enabled`, for an entry without changed lines, or any note with `contextLineCount` 0) or open a tab per stop (`workbench.editor.enablePreview` off); the overview narrates the current stop in every case (4.3).
- **Notes on changed lines (Stage 2):** where an entry starts inside a hunk, its note sits on the + line above it, whose + then toggles the note instead of starting a comment until Hide notes frees it (4.3).
- **Quality depends on the agent.** Prereview checks the structure (coverage, staleness, mechanical claims), not the prose; only the review agent and the reviewer's threads catch a wrong explanation.
- **Only on request**, by design: a reviewer who never asks gets no walkthrough, and the empty row is the only prompt.
- **Size.** Files with a walkthrough carry more instructions (section 3, Cost and wiring) and a few KB of walkthrough, which agents re-read every round; longer writes mean longer windows of invalid JSON, during which comments can't be saved, as today.
- **Narrowed attention.** Guidance makes reviewers focus where it points. Full-file diffs, uncovered hunks in the tour and reading mechanical steps like the rest limit this, but a confident walkthrough, or a hint that a change looks mechanical, can still make a reviewer skim.
- **Stale flags** start at the first hand-off and last until the agent changes the step, also when its text is still right, after a fix request too (5.3, 5.5).
- **A late update,** made before the agent finishes that round's code edits, can leave a step's lines off without a flag, apart from "points at unchanged lines"; the instructions ask for the update right before the reply.
- **The reviewer's own edits** in a worktree after a hand-off flag the steps whose code they touch until the agent changes those steps, and entries in a file with unsaved edits stay where they were until it is saved.
- **Hunk boundaries.** git can split hunks differently from VS Code's diff editor; overlap claims absorb most of this, but a note can sit a line off. Whitespace-only hunks, such as a Python dedent, land on lines the diff doesn't mark (4.3). `GIT_DIFF_OPTS` in the agent's environment overrides its `-U0` (checked), so its ranges can take in neighboring lines and claim a drive-by change; only Prereview's own call clears it (5.1).
- **Bare paths and small hunks (1b).** A bare path claims every hunk in its file, so a drive-by change there is claimed silently. Agents reach for bare paths because `-U0` splits a change into many small hunks: PR #19 has 18, 10 of them in src/review.ts between lines 198 and 684. With ranges, a one-line hunk is missed when its entry is a line off, and 10 of those 18 hunks change 2 lines or fewer. So Not in the walkthrough is quiet or noisy depending on how the agent writes entries. A range wider than its code, such as one copied from a padded hunk header, claims a neighboring drive-by change silently, like a bare path. Entries that claim several hunks say how many, and the trials measure all three (1a).
- **What counts as generated:** in a worktree review the agent's own .gitattributes decides, uncommitted edits included (src/review.ts:755), so a file it marks linguist-generated needs no step and counts under Generated. A rule in `.git/info/attributes`, which no diff shows, makes Prereview ignore linguist-generated marks altogether, so only lock files count then. The user's attributes file (`core.attributesFile`, by default `~/.config/git/attributes`), which no diff shows either and the repository's config can point anywhere, isn't read for it.
- **A branch checked out in the main checkout** is reviewed as its commits (src/review.ts:732-733); uncommitted edits there are in the agent's line numbers but not in Prereview's diff, so some entries point a few lines off.
- **Skip-worktree and assume-unchanged files:** edits to them are missing from `git diff`, so from the review's diff and its coverage (a confirmed separate fix).
- **Repository config:** 5.1's flags don't stop an agent that can write the repository's `.git`, or rewrite its worktree's `.git` file, from running code through Prereview's git calls (checks design, section 5, Honest scope).
- **Big rewrites (Stage 3):** `lineMap` stops matching lines beyond 1,000 changed lines (src/model.ts:517), so a big rewrite near an entry can flag it as stale although only the surrounding code moved.
- **Machine-local records:** the hand-off record and marks live in workspaceState, on this machine only. The file versions they keep are loose objects git may prune after two weeks; then any change to such a file counts as a change under its entries.
- **Step ids:** a renamed step id loses its step marks; file ticks survive.
- **Hints, not confirmation (Stage 4):** a change that looks mechanical can still change behavior, so nothing is skipped on a hint. Only checkable declared renames and whitespace within lines in the listed file types look mechanical; about everything else Prereview says "can't tell" (5.4). Telling strings from code is a lexer of each language Prereview reads, run on the whole file, not a parser: it doesn't know JSX text, so text in a `.jsx`, `.tsx` or `.js` file is read as code and only a `{…}` on a line with no element opened in it is trusted, and two stray backticks in JSX text could pair up and hide a template between them. The checks of a rename are syntactic: a declaration renamed in the base makes a rename checkable, so a global or built-in missing from the list, a magic name or framework hook missing from the list (a framework finds by name what a file it locates by its own conventions declares, and no list of them is complete), a function's name read by code outside the repository (an exported function other repositories call, a symbol a shared library exports, a framework that reads `.name` of a function it gets elsewhere, a build plugin that reads a variable's name, such as styled-components' display names), or a function name in crash output (stack traces, tracebacks, panics, glibc's assert message, logging's `funcName` configured outside the repository) can be renamed and look mechanical; class and type renames other than TypeScript's interfaces and type aliases never look mechanical. Many safe changes get "can't tell": a class or type rename, a function rename in a repository that reaches names by their spelling or where the old name appears as a value or in a comment, whitespace in CSS, `.m` files and comments, a rename in a file type Prereview doesn't read (HTML, Vue, YAML, Kotlin, shell), in a comment, Markdown, plain text or CSS, on a line with a Python f-string, in a multi-line import or a re-export, in function arguments between commas, of a method, member or its call sites (`.x`), inside any macro or class body, after a decorator, and every moved file.
- **Notes outside diffs:** in a worktree review, notes attach to the real file, so during the tour they also show in plain editors of that file and in the Comments panel.
- **`vscode.changes`** takes only a title and the resources, no selection and no preview; Open step as one diff depends on it, as Open All Changes does. It is a registered API command in 1.147; 1.99 is not checked.
- **Same-edit and move hints (Stage 5)** compare lines after trimming, so a change that only differs in indentation, which matters in Python or YAML, counts as the same edit or as moved; a move of fewer than 3 lines, or of lines another hunk repeats, can be missed or ascribed to the wrong file. They are hints: nothing is skipped on them.
- **Written-back lines (Stage 5)** are where Prereview followed the code, which can be a few lines off after a big rewrite near an entry (Stage 3's limit); an entry whose lines are all gone keeps the agent's lines.
- **Cmd/Ctrl+Alt+V** means Next Stop on the tour's current stop and Mark as Viewed and Open Next elsewhere (4.4); the title bar shows which applies.

## 9. VS Code APIs this relies on (@types/vscode 1.99.1)

- **Comments API:** `comments.createCommentController(id, label)` (index.d.ts:17460); `CommentThread` `range`, `collapsibleState`, `canReply`, `contextValue` and `label` (17181-17247), with `CommentThreadCollapsibleState` (17137); `Comment.label` (17333-17337).
- **Markdown.** `MarkdownString.isTrusted` with `enabledCommands` (2975-2979), as src/comments.ts:40 uses it.
- **Trees.** `TreeItem.tooltip` accepts a MarkdownString (12252); `checkboxState` (12299); `manageCheckboxStateManually` (11831), already used at src/controller.ts:42-46.
- **Editors.** `TextDocumentShowOptions.preview` is ignored when preview editors are turned off (831).
- **Diffs.** `vscode.diff` with `{preview, selection, viewColumn}` (src/controller.ts:550-555). `vscode.changes` with a title and `[resource, left, right]` triples (src/controller.ts:424-431); it is a command, not in the typings.
- **Menus.** Comment menus filtered by `commentController == <id>` (package.json:609-642).
- **Decorations** with `after.contentText` render in review diffs (src/comments.ts:61-63, 229-248).

## 10. Open questions

1. **Where should `walkthrough` go in the review file?** Recommendation: after `threads`, so the threads the agent must act on come before the largest part an agent writes. Whether that helps agents that read long files in chunks (Cursor) or cut long tool output (Codex) is untested. With checks and a walkthrough, the instructions alone are one line of about 6,300 characters ahead of the threads, and a cut that keeps a file's head and tail drops that line's end first (the review-agent part starts at character 5,358 of 6,375, "Read this file again" at 6,191); after `threads` the tail is `checks` and 3 to 7 KB of walkthrough, so the cut takes the threads, while after `description` the tail is the threads and `checks`. The 1a trials settle it: in round 2, each agent must reply to every thread that awaits it. Alternative: right after `description`, which reads more like a pull request.
2. **Is the cost acceptable?** Above all the walkthrough round and later step updates, more than the added characters (section 3, Cost and wiring). Recommendation: keep the full text, with the authoring rules and `attention`; measure tokens and wall time in the 1a trials, with the checks part separate, since it informs the checks design's open question 1. Alternative: a shorter text without the authoring rules and `attention`. If agents ignore the authoring rules, trim those first.
3. **What should Cmd/Ctrl+Alt+V do in the tour?** Recommendation: Next Stop inside the tour (marking a step at its last stop, only if every stop was visited) and Mark as Viewed and Open Next everywhere else, with the title bar showing which applies; Previous Stop has no key. Alternative: separate keys for Next and Previous Stop, but the free chords collide (Code Runner binds Ctrl+Alt+N).
4. **Should ticking every changed file of a step count as reviewing the step?** Recommendation: yes, so reviewers who read by folder never see a stuck Steps meter, at the cost that a step can count as reviewed without its explanation read. Alternative: only a step mark counts.
5. **Should Prereview write the current entry lines back into the walkthrough at hand-off?** Decided: yes, from Stage 5, at hand-off and before a review agent reads (never on other writes), only for entries whose code moved, in the agent's form, so agents don't act on stale numbers. Before that, written lines were used as they are, and Stage 3 follows them from its own records.
6. **Is per-file staleness precise enough?** Recommendation: start with it in 1b. Alternative: build Stage 3 right away, which flags a step only for edits to the code under its entries and keeps the flag until the step changes; do it if the trials show steps flagged for edits in their shared files that didn't touch their code.

## 11. Cut

- **`walkthrough.testPlan`:** verification lives in the shared `checks` list, so the agent writes each command once, under one freshness rule.
- **A walkthrough by default at the first hand-off:** the reviewer has read the code by then, and a one-file fix doesn't need one.
- **A setting to switch walkthroughs on, or for the prompt's text:** the `walkthrough` key is the switch, and AGENTS.md or CLAUDE.md can steer the writing.
- **A reply box on notes:** it would create review threads in plain editors of a worktree file, where the gutter offers none (src/comments.ts:101-108), lose the comment on a context entry, whose draft `createThread` disposes for lack of a location (src/comments.ts:257-263), and blur notes and threads.
- **`side` on entries:** agents wouldn't write it; removed code is claimed through the line above or below it, and deleted files by path.
- **Records taken the first time Prereview reads a step:** they flag steps described before the code was finished and blame the agent for the reviewer's edits.
- **Following entries across rounds in the first stages:** in the round they were written, the lines match the code; Stage 3 adds following if the trials show drift.
- **Carrying stale flags into later rounds before Stage 3:** per-file false flags would never clear, since an agent can't clear a step whose text is still right; a fix request persists as a thread instead.
- **Tolerant shapes before the trials** (section 2): 1b adds only the ones agents write.
- **Conversation and Walkthrough tabs in the overview:** a card that collapses does the job without a new UI concept.
- **Viewed state per hunk content fingerprint:** a second viewed model; step marks plus file ticks give folder readers the same progress, and only the tour's visits are keyed by content: uncovered hunks by their lines, step stops by their entries (4.4).
- **Marks per (step, file) pair:** a third state layer the two groupings can disagree on; the tour marks the step at its last stop.
- **`decisions` with rejected alternatives, `behaviorChanges` and a `kind` taxonomy:** agents fill slots with after-the-fact text and drift from enums; the why goes in step bodies.
- **Separate per-entry `risk`, per-step `unsure` and `attention` fields:** one optional `attention` per step feeds Look closely.
- **Telling agents to open a `question:` thread for each decision or doubt:** each would wait on the reviewer; doubts go in `attention`.
- **A `type` enum on mechanical claims** (rename, move, format, generated): Prereview applies all of 5.4's rule anyway, so only renames need declaring.
- **Skipping, grouping and one-click ticks of mechanical changes, also of those that look mechanical:** agents hide behavior changes there, and three adversarial rounds each found 20 or more behavior changes that 5.4's rule passed, so its results are hints only: every mechanical change is a tour stop, counts under Read and is ticked only with its step or by hand.
- **A separate file-level `mechanical` list:** it can't mark rename call sites inside files with real changes.
- **File-level coverage as the guarantee:** 1b replaces it with hunk coverage if the trials show it pays.
- **Writing entry lines back on every Prereview write:** it churns the agent-owned walkthrough and races its edits; Stage 5 writes them only at hand-off (open question 5).
- **Reusing thread positions and hints for entries:** a known position would override lines the agent corrected.
- **Cmd/Ctrl+Alt+V marking a whole step from its first stop, or from a multi-diff:** one habitual keypress would mark code the reviewer never saw.
- **New default keybindings** (Cmd/Ctrl+Alt+. and , or N and P), a key for Previous Stop included: they risk clashes (Code Runner binds Ctrl+Alt+N), and V, J/K, Alt+F5 and the buttons cover navigation.
- **Code previews of entries in step cards:** they duplicate the diff in a cramped webview.
- **Group by Step as the default grouping:** several nodes per path and reveal disambiguation for little early value; Stage 5 adds it as a toggle.
- **Storing a step thread's step title in `snippet`:** it overloads a field defined as code; titles live in the hand-off record.
- **`about` threads pointing at any part of the walkthrough:** steps are its only part, so `step` is enough.
- **Prereview writing `stale` or `unexplained` into the review file:** it blurs who owns the walkthrough; requests go through prefilled threads.
- **A dedicated multi-diff per step as the default way to open it:** it can't select lines, and notes there are unverified.
- **Listing the agent's `question:` threads in Look closely:** they already come first under Awaiting you.
- **CodeLens for notes:** it is off in diff editors unless `diffEditor.codeLens` is set.
- **A separate Markdown walkthrough file:** a second watcher and error path, and step ids that change with headings.
- **Prereview generating the walkthrough with a language model:** not local, not agent-agnostic, and without the agent's intent.
- **A narrator webview or sidebar:** it would duplicate the overview; notes sit at the code.
- **Sanitizing walkthrough text beyond what threads get:** agent text in threads renders the same way today, and Prereview's facts stay outside agent text.
- **Letting whitespace differ in Python, YAML or Makefiles in Stage 4:** indentation and trailing spaces change behavior there, so such hunks get "can't tell".

## 12. Depends on

- **Hard dependencies:** none. Stage 1a builds on main as it is (ffda1c2).
- **The checks design** (expected; it owns verification). Each shared fact has one home. Here: the instruction totals with a walkthrough and `WALKTHROUGH_PROMPT` (section 3), the workspaceState table (4.7) and the joint trials (section 7). There: the `checks` entry, whose example section 2 uses, and its lengths (its section 1), the `handOff()` rule, the Verification row's counting rule (its section 3), the stop method, the composer helper, and the Order of shared pieces and the Refreshes note (its section 7).
- **Separate ideas, not designed here,** that could build on it: agents opening reviews themselves (section 3); an inline diff of what changed since a step was reviewed; comments on code outside the diff, such as context entries.
