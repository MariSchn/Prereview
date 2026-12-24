<p align="center">
  <img src="docs/assets/logo.png" width="96" alt="Prereview">
</p>

<h1 align="center">Prereview</h1>

<p align="center"><strong>Review your agent's code like a pull request, before there is one.</strong></p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=marischn.prereview"><img src="https://badgen.net/vs-marketplace/v/marischn.prereview" alt="Visual Studio Marketplace"></a>
  <a href="https://open-vsx.org/extension/marischn/prereview"><img src="https://badgen.net/open-vsx/version/marischn/prereview?label=Open%20VSX" alt="Open VSX"></a>
  <a href="https://github.com/MariSchn/Prereview/actions/workflows/ci.yml"><img src="https://github.com/MariSchn/Prereview/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/MariSchn/Prereview/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
</p>

Comment on your coding agent's changes inside VS Code or Cursor, send the review back, and read the reply in the same thread. Nothing is pushed, and there is no pull request.

<p align="center">
  <img src="docs/assets/demo.gif" width="880" alt="Opening the code from the walkthrough the agent was asked for, commenting on a line, sending the review to the agent, and resolving the thread after the reply">
</p>

## Why

Reviewing agent output usually means one of two things. You push a branch and open a pull request, which runs CI and leaves unfinished work in your history. Or you read a raw diff and type your comments into the chat, where they get detached from the lines they were about.

Prereview is the review step without the pull request. The comments live on the lines, the agent replies in the same file, and the editor updates as it writes.

## Features

- **Comments on the lines.** Comment on a line, a range, a whole file, a deleted line or the change as a whole. Mark how much a comment matters with `nit:`, `question:` or `blocking:`, and propose code in a `suggestion` block. Threads stay on their code as it moves.
- **Any agent.** Hand the review to Claude Code, Codex, Cursor or any other agent that can edit a file, by pasting a one-line prompt or sending it to the agent's terminal. Replies show up in the threads as the agent writes them.
- **Agent worktrees.** Review your working tree, or a branch an agent works on in its own worktree, with its uncommitted changes. Keep one review per agent and see whose turn each one is.
- **Viewed files.** Tick files as you review them. If the agent changes one, it is unticked, and you see only what changed since you looked.
- **Walkthroughs.** Ask the agent to explain a large change in steps, with a flow or sequence diagram or a table of cases where a picture helps, then tour it stop by stop with the agent's notes next to the code. Prereview marks what the change does to the code each box points at, maps every change to its step, lists the changes no step covers, the unchanged code that calls what changed and, from a check's coverage, the changed lines no test runs, and hints which changes look like only renames, whitespace or moved code.
- **Checks.** See how the agent says it verified the change: what it ran, what it couldn't run and why, and which results are out of date. Run the commands yourself from the overview.
- **Plans.** Review the agent's plan before it writes code, approve it, and see where the code departs from it.
- **Review agents.** Let another agent review the change first. Its comments come in as threads, and you choose which ones the agent that made the change takes up.
- **Local.** No account, backend or telemetry. A review is a JSON file in `.prereview/`, ignored by git.

<img src="docs/assets/overview.png" width="880" alt="The Conversation tab with the agent's summary, a thread waiting on you and progress for Walkthrough, Files and Checks">

## Install

Search for Prereview in the Extensions view of VS Code, Cursor or another editor based on VS Code. It is on the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=marischn.prereview) and [Open VSX](https://open-vsx.org/extension/marischn/prereview).

From a terminal:

```sh
code --install-extension marischn.prereview
```

In Cursor, use `cursor` instead of `code`.

Prereview needs VS Code 1.99 or later, git, and a local git repository.

## Get started

1. Open **Prereview** in the activity bar and click **Start Review**. Pick the base branch, then what to compare it with: your working tree, or a branch, such as one an agent works on in its own worktree.
2. Click a file in **Changed Files** to open its diff. Hover the line numbers and click **+** to comment, and tick the file once you have reviewed it.
3. Click **Copy prompt for agent** in the overview and paste it into the agent that made the change, or choose **Send to agent terminal** from the **⋯** menu.
4. Replies show up in the threads, marked **New**. Resolve the threads that are done, reply to the rest, and send the review back.
5. **Finish review** in the **⋯** menu deletes the review. To keep it, for example for a pull request's description, copy it as Markdown first.

The [guide](docs/guide.md) describes each feature in detail, and the format of the [review file](docs/guide.md#the-review-file).

<img src="docs/assets/comment.png" width="880" alt="A comment on a changed line, shown in the diff">

## Privacy

Prereview stays on your machine. It does not have an account, a backend, or telemetry. It runs git locally, and the only files it writes are the review files and the snapshots it keeps so it can show what changed since you viewed a file or reviewed a walkthrough step. Those snapshots are git objects in the repository you are reviewing. The checks you run are VS Code tasks in the agent's checkout; your pins, approvals and results stay in VS Code's storage for the workspace, and their output stays in the checks' terminals.

Markdown in the overview is rendered without scripts, and images from the network are blocked. The extension does not run in a workspace you have not trusted.

To report a vulnerability, use [GitHub security advisories](https://github.com/MariSchn/Prereview/security/advisories/new).

## FAQ

**Does it work in Cursor?**
Yes. Install it from Cursor's Extensions view.

**Which agents does it support?**
Any agent that can edit a file. The review file explains the format, so you only have to send the path.

**Can I commit a review?**
`.prereview/` is gitignored. Leave it that way if the review is only for you. Force-add a file if you want to share one.

**What about a multi-root workspace?**
Prereview uses the Git repositories registered in Source Control, including repositories discovered inside a folder you opened. If several are available, **New Review** asks which repository to review.

**What about WSL or a remote SSH window?**
It runs in the workspace, so it uses the git on that machine.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Bug reports and pull requests are welcome.

## License

[MIT](LICENSE)
