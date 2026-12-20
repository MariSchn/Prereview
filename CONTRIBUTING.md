# Contributing to Prereview

Thanks for helping! Bug reports, ideas and pull requests are all welcome.

## Building

You need Node.js 22 or later, git, and VS Code or Cursor.

```sh
npm install
npm run compile
```

Open the folder in VS Code and press <kbd>F5</kbd>. That starts an Extension Development Host with your build of Prereview. Run `npm run watch` to recompile on save, then reload the host window (**Developer: Reload Window**) to pick up the changes.

To install your build in your normal editor:

```sh
npm run package -- -o prereview.vsix
code --install-extension prereview.vsix
```

## Testing

```sh
npm test
```

The unit tests use `node:test`. They cover git commands and their parsing, the review file format, the file tree, walkthroughs, plans and the manifest, and `Review`, the comment threads and checks, which run against a small stand-in for the `vscode` module (`src/test/fakeVscode.ts`; import `./stubVscode` first in a test that needs it). Tests that need git create a throwaway repository in the temp folder. Make and remove temp folders with `tempDir` and `removeDir` from `src/test/temp.ts`, which handle Windows' short temp paths and folders git still holds.

`npm run test:integration` runs a few smoke tests inside a real VS Code, which it downloads into `.vscode-test/` the first time. On Linux without a display, run it under `xvfb-run -a`. CI runs it on Ubuntu, macOS and Windows.

## Layout

- `src/extension.ts`: activation.
- `src/controller.ts`: the active review and what shows it, the commands, and the **Start Review** flow.
- `src/review.ts`: one review. It reads and writes the review file, asks git for the changed files, tracks viewed files and moves threads along with their code.
- `src/model.ts`: the review file format and the instructions for agents that are written into every review file.
- `src/git.ts`: git commands and the parsing of their output.
- `src/walkthrough.ts`: the walkthrough's reading order and what Prereview works out about its steps.
- `src/visual.ts`: the pictures in a walkthrough: what the change does to the code a flow box or table cell points at, the rows of a flow, and the map of every change.
- `src/plan.ts`: what Prereview keeps of the plan you approved, and how the steps compare with it.
- `src/checks.ts`: the checks agents report, the version of the code each one is about, the Checks card's rows, running checks as VS Code tasks with their approvals, and the commands pinned per repository.
- `src/comments.ts`: the comment threads in diff editors, built on the VS Code Comments API.
- `src/overview.ts`, `media/overview.js`, `media/overview.css`: the overview webview. The extension posts a state object and the webview renders it.
- `src/reviewsView.ts`, `src/filesView.ts`, `src/fileTree.ts`: the **Reviews** and **Changed Files** views.

## Pull requests

- Keep a pull request to one change, and describe what it does and how you tested it.
- Match the style of the surrounding code.
- Add or update tests for behaviour you change, where it can be tested without VS Code.
- The overview follows the color theme: take every color from a `--vscode-*` variable, and check a light, a dark and a high contrast theme.
- If you change the review file format, update the agent instructions in `src/model.ts` and [the review file](docs/guide.md#the-review-file) in the guide.

## Releasing

1. Add a section for the new version to `CHANGELOG.md`, and merge it into `main`.
2. On `main`, set the version, which commits it and tags the commit, and push both:

   ```sh
   npm version patch   # or minor
   git push --follow-tags
   ```

   The tag starts the [Release workflow](.github/workflows/release.yml). It runs the tests, packages the extension, publishes it to the Visual Studio Marketplace and Open VSX, and drafts a GitHub release with the `.vsix`. It refuses to run when the tag doesn't match the version.
3. Open the drafted release on GitHub, put the version's section of `CHANGELOG.md` at the top of its notes, and publish it.
