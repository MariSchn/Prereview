# Security

Report a vulnerability through [GitHub security advisories](https://github.com/MariSchn/Prereview/security/advisories/new). Please don't open a public issue for it.

## What Prereview does on your machine

Prereview runs only in a workspace you have trusted, and it has no network of its own.

- It runs git in the repository you have open, to read its branches, worktrees, submodules, diffs and files. It diffs a checkout on its own copy of the index, and it does not fetch, push, or talk to a remote.
- It writes review files under `.prereview/`, and stores versions of the changed files as git objects so it can later show what changed since you viewed a file, commented, reviewed a walkthrough step, approved a plan or handed the review to the agent. Check approvals, pins and results stay in VS Code's storage for the workspace.
- It runs a check's command only when you click **Run** or **Run checks**, after you approve the command for the review, as a VS Code task in the agent's checkout, or in yours for a working-tree review. The command runs the change's code with your permissions and is not sandboxed. The [guide](docs/guide.md#checks) lists the commands Prereview refuses to run.
- Comments and agent replies are markdown. The overview page blocks scripts and images loaded from the network. A review file is data the agent can edit, so treat a review from an untrusted source the way you would treat untrusted code.
