# Prereview guide

How each part of Prereview works, and the format of the review file it shares with the agent. To install Prereview, see the [README](../README.md#install).

## Start a review

Open **Prereview** in the activity bar and click **Start Review**. Pick the base branch, or type any commit, tag or `HEAD~3`, then what to compare it with. Branches checked out in other worktrees, such as an agent's, are also offered under **Reviews** as one-click reviews.

- In a repository with submodules, you first pick the repository or one of its checked-out submodules. A submodule's review is kept in that submodule's `.prereview/`.
- **Working tree** is the branch you have open, plus uncommitted changes.
- **Another branch** shows that branch's commits. If the branch is checked out in another worktree, for example an agent's, the review includes that worktree's uncommitted changes, and you can edit the code right in the diff.

You can keep several reviews at once, one per agent or branch. **Reviews** lists them with whose turn it is. Click one to switch.

## The overview

**Conversation** shows the agent's summary, every thread and a box for a general comment. Click the reply count beside the branch names to jump to the next thread waiting on you.

A review with only code changes opens on **Files**. A draft plan opens on **Plan**. Use **Walkthrough** for a guided tour and **Checks** to see or run checks.

## Changed Files

**Changed Files** lists the diff as a tree, with additions and deletions. Lock files and generated files are grouped at the end. Click a file to open it. Tick a file, or a whole folder, once you have reviewed it, or press <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>V</kbd> (<kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>V</kbd> on a Mac) in its diff to tick it and open the next file. If it changes after that, it is unticked, and **Open Changes Since Viewed** (in the file's row, the diff's title bar and the overview) shows only the new part. **Open All Changes Since Viewed** shows them for every such file at once. **Hide Viewed Files** and **Open Changes Not Yet Viewed** in the **⋯** menu narrow it down to what's left.

## Comments

Hover the line numbers in a diff and click **+** to comment. Drag to cover a range. You can also comment on a whole file, on a deleted line, or on the change as a whole. Resolve a thread when you are done with it.

- Start a comment with `nit:`, `question:` or `blocking:` to tell the agent how much it matters.
- Put the code you want in a ```` ```suggestion ```` block, and the agent applies it as written. In a worktree you can also apply it yourself with **Apply suggestion**.
- <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>J</kbd> and <kbd>K</kbd> (<kbd>Cmd</kbd> on a Mac) go to the next and previous open thread across files.

## Hand the review to the agent

Click **Copy prompt for agent** and paste it into Claude Code, Codex, Cursor, or whichever agent made the change, or choose **Send to agent terminal** from the overview's **⋯** menu to paste it into the terminal the agent runs in. The prompt is the review file's path with an instruction to address it; change it with the `prereview.agentPrompt` setting. The review file tells the agent how to reply.

Replies show up on their own and are marked **New** until you look at the thread. File mentions like `src/cart.ts:27` in them open the diff. The badge on the Prereview icon counts threads waiting on you. **Open Changes Since Hand-Off** shows what the agent changed since you sent the review, and the history button on a thread shows what changed since your last comment in it.

## Review agent

To have an agent review the changes before you do, click **Copy prompt for review agent** in **Conversation** and paste it into that agent, or use **Send to Review Agent Terminal**. Both are also in the **⋯** menu of **Changed Files**. The review agent's comments show up as threads waiting on you. Reply to the ones you want addressed and resolve the rest; the agent that made the change only takes up the ones you replied to. Change the prompt with the `prereview.reviewAgentPrompt` setting.

## Checks

The **Checks** tab shows how the agent says it verified the change: each command it ran with its result, each check it couldn't run here with what that needs, and what it tried, or left to try, by hand. These are the agent's claims, not results. A report goes **Out of date** once the code changes after it, and the tab lists the files the change edits that decide what a check runs or covers, such as a `package.json` script, `.npmrc` or `vitest.config.ts`. The agent runs the checks CI runs that work on your machine when it picks up the review and after it changes the code, which can take a while for slow suites. To stop that, ask it not to in `AGENTS.md` or `CLAUDE.md`.

**Run** on a check runs its command yourself, as a VS Code task in the agent's checkout (in a working-tree review, your own), in a terminal of its own with `CI=true`: bash on macOS and Linux, cmd.exe on Windows. **Run checks** runs every one that hasn't passed on the current code, one at a time per checkout, and **Stop** stops them. Only your runs count as passed, as long as the code doesn't change; a run during which files changed doesn't count. **Show output** opens the check's terminal, and **Send to agent** on a failed run puts a `blocking:` comment about it at the start of the comment box, where you can paste the output before you send it. Handing the review back to the agent stops its checks and closes the terminals of finished runs.

The first run of a command in a review asks you to approve it. Checks run the change's code, which you may not have read yet, with your permissions. An approval lasts for the review: once approved, a command runs the code of the agent's later rounds on one click. Prereview asks again for a new command, another base, target or checkout, when a file that decides how checks run changes (such as a `package.json` script or `.npmrc`), and in a working-tree review when another branch is checked out. **Rerun Task** in a check's terminal and **Rerun Last Task** run a check again without asking. Prereview doesn't run a command with a pipe, `;`, `||`, a single `&`, `exec`, `${` or a hidden character, one longer than 500 characters, or one whose entry sets `cwd`, `env` or `shell`. Checks run in the agent's worktree or, in a working-tree review, in your checkout, not for a branch that isn't checked out or that is reviewed as commits.

**Pin** on a check keeps its command for every review of the repository, and **Pin a check…** in the Checks tab adds one you type. A pinned command the agent doesn't report shows as **Not reported by the agent**, and **Run checks** runs it, also when the agent reports it as not run here. Pinned commands are asked about and refused like the agent's, in each review. **Unpin** removes one.

## Plans

To review the approach before there is any code, ask the agent for a plan: start the review before the agent changes anything, copy the prompt from the overview's empty state and paste it into the agent with the task, or send it to the agent's terminal (also **Copy Plan Prompt for Agent** in the command palette). Prereview adds a general comment asking for the plan, where you can also add the task. The agent writes its plan as the steps of a walkthrough, described below, changes no code apart from what you ask for first, such as tests, and replies in that thread. The overview shows the plan as a **Draft**. Comment on a step in its card or on the plan as a whole, and hand the review back as for code; the agent revises its steps and replies, and **Note updated** marks the steps it rewrote.

Once you're happy with it, click **Approve plan**: Prereview replies in the thread that you approve the plan, and keeps what each step says and the version of each file you have viewed, such as tests you asked for first. Hand the review back, and the agent builds the plan and points each step at its code, so the plan becomes the change's walkthrough; Prereview doesn't flag its steps as changed since described in that round.

Prereview then holds the code to the approved plan: a step with no change under it since the approval says **Not built** (changes made before the plan don't build a step, but one whose code is all in files you had viewed when you approved, such as tests you asked for first, counts as built), a step whose title, body or **Look closely** changed says **Changed since approved** and shows what it said then next to what it says now, a step the plan didn't have says **Not in the approved plan**, and steps the agent removed are listed under **Dropped from the plan**. A summary under the card's head counts them, and a file you had viewed when you approved the plan that changed since is listed, with **Show changes since approved** (also **Open Changes Since Plan Approved** in the command palette). **Ask the agent to fix the walkthrough** also asks about the steps not built. Copy as Markdown has the plan's phase and these labels. They come from what you approved in this window: another window shows that the plan is approved, but not how the code holds to it.

**Reopen plan** makes it a draft again and forgets the approval: it takes your approval comment back if the agent hasn't answered it yet, and otherwise tells the agent the plan is a draft again. A draft has no tour, and doesn't offer a review agent, which would flag every step not built yet.

## Walkthroughs

For a large change, ask the agent that made it for a walkthrough: copy the prompt from the overview's **Walkthrough** tab and paste it into that agent, or send it to the agent's terminal (also **Copy Walkthrough Prompt for Agent** in the command palette). The agent writes the steps to read the change in, and the overview shows them in a card: what to **Look closely** at, each step's explanation, size and the code it covers, which opens beside the overview, and the Checks card's counts, under **Verification**.

Where a picture explains a step better than words, the agent adds one: a flow of boxes and arrows for how calls, data or events move through the code, a sequence of numbered messages between a few parts for what happens in which order, such as at startup, or a table that compares cases, such as what each did before and does after the change. The step's card lays it out and marks each box, message and cell that names code with what the change does to that code: **new**, **changed**, **unchanged**, **removed**, **generated** or **not found**, and in a plan **new file** for a file the plan adds. Clicking one opens its code beside the overview, as a stop of the tour when it overlaps one of the step's entries. Where the change adds or removes boxes or arrows of a flow, **Before**, **After** and **Diff** above it show the flow as the code was, as it is, or both, with what the change removes dashed and the arrows it adds green; clicking a box the change removes opens the diff where its code was. Where the agent names cases, such as a code that applies and one that doesn't, **Follow** above a flow or sequence highlights the path a case takes through it, with its boxes numbered in order. Where the agent judges what the change does to each case of a table, a row says **Better**, **Same** or **Worse** above its first cell, the table counts them, and a **Test** column links the test the agent says pins the case, or says **No test**; a row with a note opens to show it. Where the agent ran a test to see what the code does, an entry shows the values that run held at its code, in the card and in the tour's note at that stop, with the test that recorded them. Expand **Every change** to see each change in the diff as a cell, file by file in reading order, colored by whether it is in the open step, in steps you reviewed, in other steps or in no step; clicking a cell opens that change. The box and the cell at the tour's current stop are highlighted.

Prereview checks the steps against the diff: changes no step covers are listed under **Not in the walkthrough**, an entry whose lines hold no change says so, and once you have handed the review back, a step whose code the agent changed without updating the step is marked **Changed since described** until the agent updates it. Steps follow their code from round to round, so only changes to the lines a step points at count, not changes elsewhere in its files. **Ask the agent to fix the walkthrough** adds a request about both to the comment box.

**Unchanged code that calls what changed** lists the code outside the change that calls a function it changes in a file it modifies, such as a test or caller that still relies on what the function did before, each caller once with the step of the change. Prereview asks the language's call hierarchy in VS Code, so it finds callers only in languages with one, and looks in the background once the overview shows the walkthrough. Clicking a caller opens it.

Where a check names the line coverage its command writes, **Tests** on **Every change** colors each change by whether the tests ran all, some or none of its changed lines that the coverage measures, or it measures none, as in docs, and **Changed lines no test runs** lists the lines they missed. While that check is out of date, both say its coverage is **on older code**.

Choices the agent leaves to you, such as a trade-off it couldn't settle, are listed after the steps under **Decide**, each with its question, the code it is about and the options. Choosing one adds it as a comment for the agent on that code; choosing another later replies in the same thread.

Comment on a step in its card, where the threads on its lines are listed too. **Ask** sends what you wrote as a question the agent answers in the walkthrough: it adds a step where the answer fits, or extends one, with a picture where one helps, and replies in your thread. That step says **Answer** and shows your question, and your thread links to it. A step counts as reviewed once every changed file it names is viewed, and **Open step** shows its files in one diff.

**Changed Files** marks files with changes no step covers. Hover over a file to see its steps and the agent's notes. **Group by Step**, in its **⋯** menu, lists the files under each step that names them, then those with changes no step covers, with no box to tick a whole step, as its files can have changes in other steps; **Group by Folder** goes back to the tree. In a review diff, a hint after the first changed line of each entry names its step and note, and one after each change no step covers says so. The files in the overview, **Mark as Viewed and Open Next**, **Open All Changes** and the next and previous thread follow the walkthrough's order.

**Start walkthrough** in the overview, or **Continue Walkthrough** in **Changed Files**, tours the change stop by stop: each part of a step opens in its diff with the agent's note above the code, then come the changes no step covers, and the mechanical steps last. On a stop, <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>V</kbd> (<kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>V</kbd> on a Mac) goes to the next stop instead of ticking the file; at a step's last stop, once you have been to all of its stops, it marks the step reviewed and ticks the files whose every change is in steps you reviewed. **Next Stop** and **Previous Stop** are in the diff's title bar and on the note. You can also mark a step reviewed in its card, or with <kbd>Space</kbd> on it, and <kbd>Ctrl</kbd>+<kbd>Z</kbd> (<kbd>Cmd</kbd>+<kbd>Z</kbd> on a Mac) takes the mark back with the files it ticked. A step whose code changes after you reviewed it is **Changed since reviewed**: **Show changes since reviewed** shows what changed, and the tour then visits only its changed files, as the changes since. Clicking a step's file in the card opens it as a stop, and opening a file from **Changed Files** leaves the tour.

Prereview looks at the changes only mechanical steps claim and labels them, as hints only: a mechanical step's changes are read like any other, the tour stops at each of its entries, and nothing is skipped, grouped or ticked because of a label. It tells strings from code by reading the whole file, its base and new version, in JavaScript, TypeScript, C, C++, Objective-C++, Java, C#, Go, JSON, Python, Rust and CSS files. A change **looks like only the declared renames** or **only whitespace** when it is:

- the step's declared renames in code, but only renames whose declaration (a `function`, `const`, `def`, `func`, `fn`, C function or TypeScript `interface` or `type`; not a class, struct, enum or other type, whose name code can read at runtime, nor a method, member, `declare`, `extern`, prototype or `.d.ts` file) the step's own changes rename, where nothing else in the new version binds the new name, no file uses a renamed function other than by calling it (such as `f.name` or passing `f`), the repository doesn't reach the file's names by their spelling (Python's `getattr` or `globals`, a JavaScript namespace import, dynamic import or `require` of that file, a C macro with `##` or `#x`, or `__func__`) and the file isn't one a framework finds by its path (such as `conftest.py`, `+page.server.ts` or a migration), that no other step declares differently, between names that differ by more than case, the case of their first letter or leading underscores, and not to or from a global or built-in (such as `location`, `fetch` or Python's `open`) or a name code finds by its spelling (such as `toJSON`, `then`, `__eq__`, Go's `String`, C++'s `swap`, a framework hook such as `load`, `upgrade` or `pytest_configure`, or a test name; the list can't be complete); and never where the old name is a property (`.x`), a key, method or shorthand property (`x: 1`, `x() {}`, `{ x }`), a member of a class, struct or interface, a keyword argument (`f(x=1)`), after a decorator or attribute, inside a macro (`stringify!(x)`, `nameof(x)`, C's `assert`), in a file with a star import, Go dot import, `using namespace` or `with`, on a preprocessor line, in a comment, in Markdown, plain text or CSS, or imported other than from a file whose declaration the step renames. In `.jsx` and `.tsx` files and JavaScript files with JSX, a rename counts only inside a `{…}` on its line that holds no element before it, as elsewhere it may be element text users see;
- whitespace within lines, outside strings and comments (apart from a comment line's indentation and trailing whitespace), spaces and tabs only, in C, C++, Objective-C++, Java, C#, Go, Rust, JavaScript without JSX, TypeScript (not `.tsx`) and JSON files; not on a preprocessor line, next to a line a backslash continues, in a Go file that uses cgo or on a `//line` directive.

A rename inside a string disproves the claim in JavaScript, TypeScript, C, C++, Objective-C, Java, Go and JSON files, which Prereview shows as a warning. About everything else it says **can't tell** and why: such as a changed line break, a carriage return inside a line, a changed file mode, a symlink or submodule, a moved file, moved code, a rename it can't check (also one onto a name the base already has, or whose old name is still in the code), and any line it can't read, in another file type, in a string it doesn't read (a C++ raw string, Java text block, C# verbatim string or Python f-string), after a slash that may start a regular expression, or in a file it can't read through. The labels show in the notes of the step's stops and in **Changed Files**, and the step's card counts the changes that look mechanical, adds **Looks mechanical** next to the agent's **Mechanical** when they all do, and shows the changes it disproves or that do more than the declared renames as diffs. A label is no confirmation: a change that looks mechanical can still change behavior, so read it.

Prereview also hints where a step's changes make the same edit, apart from indentation, once three or more do and they outnumber the rest: the step's card says, for example, **15 changes are the same edit; 3 differ** and shows the edit once and the others as diffs, and the tour's notes say which is which. Where three or more lines in a row that one change adds, apart from indentation, are lines another change removes, both **look moved**, with where from or to, and a change with more than that is **not only moved**, in the step's card, the tour's notes and **Changed Files**. These are hints too: each change is still a stop and read like any other.

A note takes over the **+** on its line: a **+** there, or **Add File Comment** in a file whose note sits above line 1, shows or hides the note instead of starting a comment. **Hide Walkthrough Notes** on a note frees them, and **Show Walkthrough Notes** in the command palette brings them back.

## Finish a review

**Finish review** in the overview's **⋯** menu deletes the review and its comments. To keep them, copy the review as Markdown first, from the same dialog or with **Copy Review as Markdown**. The Markdown has the walkthrough, with the changes no step covers for the open review, and lists the checks as the Checks card shows them, those not run here and those to try by hand included, ready for the pull request's description. The agent's text in steps and checks is quoted as code, so it can't mention people, link issues or add links. The dialog and the status bar say when a check fails on the current code (for a review that isn't open, only with git 2.41 or later, which Prereview needs to work out its code version safely).

## The review file

Each review is a JSON file in `.prereview/` at the repository root. A review of a branch checked out in another worktree is kept in that worktree's `.prereview/` instead, so an agent working there can write to it without asking for permission; it goes away when the worktree is removed. The folder ignores itself, so the files are not committed.

```json
{
  "agentInstructions": "...",
  "title": "Add discount codes to the cart",
  "description": "Adds discount codes that customers can apply at checkout.",
  "base": "main",
  "target": "agent/discount-codes",
  "threads": [
    {
      "id": "3f2a9c1b",
      "file": "src/cart.ts",
      "startLine": 27,
      "endLine": 27,
      "snippet": "this.discounts.push(discount);",
      "resolved": false,
      "comments": [
        { "id": "8d1e07aa", "author": "reviewer", "body": "Should codes stack?", "createdAt": "2026-10-18T12:00:00.000Z" },
        { "id": "c40b2f19", "author": "agent", "body": "No. A cart now holds a single code." }
      ]
    }
  ]
}
```

`target` is `null` for a working tree review. A thread with no line numbers is about the whole file, a thread with no `file` is a general comment, and `"side": "base"` puts the thread on the old version of the file. `file` is relative to the repository root and uses forward slashes.

The `agentInstructions` field, written into every file, tells the agent to fill in the title and description, reply to open threads, report how it verified the change in `checks`, and leave the rest alone. An agent asked to review the changes instead opens a thread for each problem it finds, with `"author": "review agent"`. Prereview gives every comment an `id`, so the agent can leave it out. A file whose instructions are from another version of Prereview gets this version's when you hand the review to the agent.

The agent sets `checks`, replacing the whole list, when it is empty and after each change to the code:

```json
"checks": [
  { "name": "Tests", "command": "npm test", "result": "passed", "note": "212 tests, 19 of them new", "ranAt": "2026-11-30T10:42:40Z" },
  { "name": "E2E", "command": "npm run e2e", "result": "not run", "note": "Needs STAGING_API_TOKEN; CI runs it." },
  { "name": "Checkout in the browser", "result": "not run", "note": "npm run dev, add any item, enter SPRING10" }
]
```

Each entry has a `name`, the exact `command` as run from the repository root, or none for something tried by hand, a `result` of `passed`, `failed` or `not run`, a one-line `note`, and `ranAt`. An entry is told apart by its command, or by its name without one. Entries without a name or command, without a result, or repeating another one are counted as unreadable. A check whose command also writes line coverage as an lcov file, to a path git ignores, names that file in `coverage`, from the repository root; Prereview reads the source paths in it as absolute or from the folder the command runs in, the one after its leading `cd` or else the repository root. Prereview never writes `checks`; it notes which version of the code each entry first appeared on.

A file gets a `walkthrough`, and instructions on writing and updating it, only when you ask the agent for one. It goes after `threads`:

```json
"walkthrough": {
  "steps": [
    {
      "id": "cart",
      "title": "The cart applies one code",
      "body": "A cart holds at most one code; applying another replaces it.",
      "attention": "The discount is rounded once, after tax. I found no spec for this.",
      "code": [
        { "file": "src/cart.ts", "startLine": 40, "endLine": 96, "note": "applyDiscount() and the new total()" },
        "src/pricing.ts:12-41",
        "test/cart.test.ts"
      ],
      "flow": {
        "nodes": [
          { "id": "user", "label": "Customer enters a code" },
          { "id": "apply", "label": "Cart.applyDiscount()", "code": "src/cart.ts:40-52" },
          { "id": "total", "label": "Cart.total()", "code": "src/cart.ts:80-96" }
        ],
        "edges": [
          { "from": "user", "to": "apply", "label": "POST /checkout" },
          { "from": "apply", "to": "total" }
        ]
      }
    }
  ]
}
```

Each step is one part of the change, in the order to read it: a `title`, a Markdown `body` on how and why, and an optional `attention` on what needs a careful look, which the overview lists under **Look closely**. A `code` entry is all of a file's changes (`"path"`), lines of the file as it is now (`"path:12"`, `"path:12-41"`), or an object with an optional one-line `note`, and `values`, what a run of a test held at its code by name, the test named by the step's `"recorded": "path:12"`. `"mechanical": true` marks a step that only renames, moves, reformats or regenerates code, with the identifiers it renames in `renames`; Prereview shows this as the agent's claim, with its own hints on the step's changes. A step without an `id` gets one. A thread with `"step": "<id>"` is about that step, and one with `"explain": true` asks the agent to answer in the walkthrough, with a step that has `"answers": "<thread id>"`. Steps and entries in another form are counted as unreadable and left in the file.

Next to `steps`, `decisions` lists the choices the agent leaves to you, each with an `id`, a `title` with the question, a Markdown `body`, a `code` in the forms of an entry and its `options`. A thread with `"decision": "<id>"` holds the option you chose. Decisions in another form are counted as unreadable.

A step can also have a `flow`, a `sequence` or a `table`. A flow has `nodes`, each with an `id`, a `label` and, unless the box isn't code (such as the user), a `code` in the forms of an entry, and `edges` with `from` and `to` naming nodes and an optional `label`. Nodes and edges only the code after the change has take `"added": true`, and those only the code before it had take `"removed": true`, with a removed node's `code` from the `-` side of the diff. A sequence has `participants` in the form of nodes, and `messages` in the order they happen, each with `from` and `to` naming participants, an optional `label` and `code`, and `"event": true` for a message the receiver listens for rather than is called with. A flow's `cases` each have a `label` and the `nodes` the case goes through, in order; a sequence's have the `messages` it takes, numbered from 1. A table has `columns` and `rows` of text, where a cell that is only `"path:12"` or `"path:12-41"` links to that code, such as `"table": {"columns": ["Code", "Takes off", "Pinned by"], "rows": [["10% off", "$5 of $50", "test/discount.test.ts:5-6"]]}`. A row can also be an object with its `cells`, a `verdict` of `better`, `same` or `worse`, the `test` that pins the case as `"path:12-41"`, and a Markdown `note`. Nodes, participants, edges, messages, cases, rows, cells, verdicts and tests in another form are counted as unreadable, and so is a whole flow, sequence or table in another form. Unlike entries, their lines don't follow the code from round to round.

A review that starts from the agent's plan has `"plan": "draft"`, after `target`, and its walkthrough is the plan, written before the code, with entries on the lines as they are before the change and on the files it will add. Prereview sets `plan` to `"approved"` when you approve the plan, and back to `"draft"` when you reopen it, and writes it back at a hand-off if an agent dropped it. The file then tells the agent to build the plan, to keep the title and body of each step it builds as planned, to change a step it builds differently and say why, to put work the plan didn't have in new steps, and to keep the steps it didn't build, saying why. What you approved is kept in VS Code's storage for the workspace, so another window can show that the plan is approved, but not what changed since.

Threads follow their code when lines are added or removed around it, also while you edit a file before saving it, and Prereview writes the current lines back to `startLine` and `endLine`. Walkthrough entries follow their code too once you have handed the review back, through your own edits once you save them. When you hand the review to the agent, or to a review agent, Prereview writes the lines of the entries whose code moved back into `walkthrough`, as `"path:start-end"` or `startLine` and `endLine`, whichever the agent wrote. If the commented lines themselves change, or a line like `}` can't be told apart from its copies, the thread is marked **Outdated**.

Prereview keeps whatever it doesn't use, such as extra fields an agent adds. If the file isn't valid JSON, for example while the agent is still writing it, the overview says where the problem is, and your comments can't be saved until it is fixed.
