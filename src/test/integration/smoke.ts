// Runs inside VS Code, started by runTests.ts.
import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { Checks, checkTask, exitOutcome } from '../../checks';
import { Controller } from '../../controller';
import { FilesView } from '../../filesView';
import { Review, createReview } from '../../review';
import { ReviewsView } from '../../reviewsView';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Waits up to five seconds for VS Code to catch up, which can take a while on CI machines
async function until(condition: () => boolean): Promise<void> {
  for (const end = Date.now() + 5000; !condition() && Date.now() < end; ) await sleep(50);
}
// Whether the visible editors stop changing for a second within ten seconds. Each comment box counts as an editor,
// so comment widgets that are rebuilt over and over keep changing them.
async function settles(): Promise<boolean> {
  let last = Date.now();
  const listener = vscode.window.onDidChangeVisibleTextEditors(() => (last = Date.now()));
  try {
    for (const end = Date.now() + 10000; Date.now() < end; ) {
      await sleep(100);
      if (Date.now() - last >= 1000) return true;
    }
    return false;
  } finally {
    listener.dispose();
  }
}
const workspace = () => vscode.workspace.workspaceFolders![0].uri.fsPath;
const root = () => path.join(workspace(), 'first');
let controller: Controller;
let review: Review;
const windows = process.platform === 'win32';
// A command that runs until it is stopped
const LONG = 'node -e "setTimeout(() => {}, 60000)"';

// Runs a command as Prereview runs a check, and returns its process id and exit code. `started` is called when its
// process starts, `executed` as soon as executeTask returns.
async function runCheck(
  command: string,
  options: { dir?: string; label?: string; started?: (execution: vscode.TaskExecution, pid: number) => unknown; executed?: (execution: vscode.TaskExecution) => unknown } = {},
): Promise<{ pid?: number; exitCode?: number; ms: number }> {
  const task = checkTask('smoke', command, options.dir ?? root(), options.label ?? 'Smoke');
  const mine = (e: vscode.TaskExecution) => e.task.definition.review === 'smoke' && e.task.definition.command === command;
  const start = Date.now();
  let pid: number | undefined;
  const listeners: vscode.Disposable[] = [];
  try {
    return await new Promise((resolve, reject) => {
      setTimeout(() => reject(new Error(`${command} didn't end within 60 seconds`)), 60_000);
      listeners.push(
        vscode.tasks.onDidStartTaskProcess((e) => {
          if (!mine(e.execution)) return;
          pid = e.processId;
          void options.started?.(e.execution, e.processId);
        }),
        vscode.tasks.onDidEndTaskProcess((e) => {
          if (mine(e.execution)) resolve({ pid, exitCode: e.exitCode, ms: Date.now() - start });
        }),
      );
      vscode.tasks.executeTask(task).then((execution) => options.executed?.(execution), reject);
    });
  } finally {
    for (const listener of listeners) listener.dispose();
  }
}

// The latest one, as Windows soon gives the process id of one that ended to another
async function terminalOf(pid: number): Promise<vscode.Terminal | undefined> {
  for (const terminal of [...vscode.window.terminals].reverse()) if ((await terminal.processId) === pid) return terminal;
  return undefined;
}

// Types a key into a check's terminal once the command had time to start
function press(key: string) {
  return async (_: vscode.TaskExecution, pid: number) => {
    await sleep(2000);
    (await terminalOf(pid))?.sendText(key, false);
  };
}

const tests: [string, () => Promise<void>][] = [
  [
    'activates and registers every command in the manifest',
    async () => {
      const extension = vscode.extensions.getExtension('marischn.prereview')!;
      controller = await extension.activate();
      const commands = await vscode.commands.getCommands(true);
      const missing = extension.packageJSON.contributes.commands.map((c: { command: string }) => c.command).filter((c: string) => !commands.includes(c));
      assert.deepStrictEqual(missing, []);
    },
  ],
  [
    'discovers both repositories under the open folder and starts a review in the chosen one',
    async () => {
      const second = path.join(workspace(), 'second');
      const reviews: ReviewsView = (controller as any).reviews;
      await until(() => reviews.roots.length >= 2);
      assert.deepStrictEqual([...reviews.roots].sort(), [root(), second].sort());
      const quickPick = vscode.window.showQuickPick;
      const createQuickPick = vscode.window.createQuickPick;
      const prompts: string[] = [];
      (vscode.window as { showQuickPick: unknown }).showQuickPick = async (items: vscode.QuickPickItem[], options: vscode.QuickPickOptions) => {
        prompts.push(options.placeHolder!);
        return prompts.length === 1 ? items.find((item) => item.label === '$(repo) second') : items[0];
      };
      (vscode.window as { createQuickPick: unknown }).createQuickPick = () => {
        const accept = new vscode.EventEmitter<void>();
        return {
          items: [] as vscode.QuickPickItem[],
          get selectedItems() { return this.items.slice(0, 1); },
          onDidAccept: accept.event,
          onDidChangeValue() {},
          onDidHide() {},
          show: () => accept.fire(),
          hide() {},
          dispose: () => accept.dispose(),
        };
      };
      try {
        await vscode.commands.executeCommand('prereview.startReview');
        assert.strictEqual(prompts[0], 'Repository to review');
        assert.strictEqual(controller.review?.root, second);
        assert.deepStrictEqual(controller.review.files.map((file) => file.path), ['b.ts']);
        await until(() => reviews.entries.some((entry) => entry.root === second));
        assert.ok(reviews.entries.some((entry) => entry.root === second));
      } finally {
        (vscode.window as { showQuickPick: unknown }).showQuickPick = quickPick;
        (vscode.window as { createQuickPick: unknown }).createQuickPick = createQuickPick;
      }
    },
  ],
  [
    'opens a review of the working tree and shows the base version of a file',
    async () => {
      const state = { keys: () => [], get: () => undefined, update: async () => {} } as unknown as vscode.Memento;
      review = (await controller.open(await createReview(root(), 'main', null, state)))!;
      assert.deepStrictEqual(review.files.map((f) => [f.path, f.status, f.added]), [['a.ts', 'M', 1]]);
      const base = await vscode.workspace.openTextDocument(review.baseUri('a.ts'));
      assert.strictEqual(base.getText(), 'one\ntwo\n');
    },
  ],
  [
    'opens the diff of a changed file when it is clicked',
    async () => {
      const files = new FilesView();
      files.review = review;
      files.refresh();
      const click = files.getTreeItem(files.getChildren()[0]).command!;
      await vscode.commands.executeCommand(click.command, ...click.arguments!);
      await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff);
      const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
      assert.ok(tab?.input instanceof vscode.TabInputTextDiff, 'the active tab is a diff');
      assert.strictEqual((tab.input as vscode.TabInputTextDiff).modified.fsPath, path.join(root(), 'a.ts'));
    },
  ],
  [
    'marks a file as viewed',
    async () => {
      await vscode.commands.executeCommand('prereview.markViewed', review.files[0]);
      assert.strictEqual(review.viewState(review.files[0]), 'viewed');
    },
  ],
  [
    'moves a thread while lines are added above it, before the file is saved',
    async () => {
      await review.addThread({ file: 'a.ts', startLine: 3, endLine: 3 }, 'Why three?');
      const doc = await vscode.workspace.openTextDocument(path.join(root(), 'a.ts'));
      const edit = new vscode.WorkspaceEdit();
      edit.insert(doc.uri, new vscode.Position(0, 0), 'zero\nhalf\n');
      assert.ok(await vscode.workspace.applyEdit(edit));
      await until(() => review.position(review.data.threads[0])?.start === 5);
      assert.deepStrictEqual(review.position(review.data.threads[0]), { start: 5, end: 5, outdated: false });
      await vscode.commands.executeCommand('workbench.action.files.revert');
    },
  ],
  [
    'leaves the comment widgets alone once a thread shows in a diff',
    async () => {
      await vscode.commands.executeCommand('prereview.openDiff', review.files[0]);
      assert.ok(await settles(), 'the visible editors keep changing');
    },
  ],
  [
    'leaves the comment widgets alone in a diff of all changes',
    async () => {
      await vscode.commands.executeCommand('prereview.openAllChanges');
      assert.ok(await settles(), 'the visible editors keep changing');
    },
  ],
  [
    'leaves the comment widgets alone while a new comment is written',
    async () => {
      await vscode.commands.executeCommand('prereview.openDiff', review.files[0]);
      await until(() => vscode.window.activeTextEditor?.document.uri.fsPath === path.join(root(), 'a.ts'));
      vscode.window.activeTextEditor!.selection = new vscode.Selection(0, 0, 0, 0);
      const boxes = () => vscode.window.visibleTextEditors.filter((e) => e.document.uri.scheme === 'comment').length;
      const before = boxes();
      // As the + in the gutter does, which only works where comments are offered
      await vscode.commands.executeCommand('workbench.action.addComment');
      await until(() => boxes() > before);
      assert.ok(boxes() > before, 'no comment box opened');
      assert.ok(await settles(), 'the visible editors keep changing');
    },
  ],
  [
    'opens the overview',
    async () => {
      await vscode.commands.executeCommand('prereview.openOverview');
      const open = () => vscode.window.tabGroups.all.some((g) => g.tabs.some((t) => t.input instanceof vscode.TabInputWebview && t.input.viewType.endsWith('prereview.overview')));
      await until(open);
      assert.ok(open(), 'the overview is open');
    },
  ],
  [
    'runs a check with the exit code of its command, from a subfolder too',
    async () => {
      fs.mkdirSync(path.join(root(), 'sub'), { recursive: true });
      fs.writeFileSync(path.join(root(), 'sub', 'marker'), '');
      assert.strictEqual((await runCheck('node -e "process.exit(0)"')).exitCode, 0);
      assert.strictEqual((await runCheck('node -e "process.exit(1)"')).exitCode, 1);
      // cmd.exe gives 1 for a missing command when VS Code runs it as a task, so on Windows it shows as failed
      const missing = (await runCheck('prereview-no-such-command')).exitCode;
      assert.ok(windows ? missing === 1 || missing === 9009 : missing === 127, `exit ${missing}`);
      assert.strictEqual((await runCheck('cd sub && node -e "process.exit(require(\'fs\').existsSync(\'marker\') ? 0 : 3)"')).exitCode, 0);
    },
  ],
  [
    'runs checks with CI=true, and npx refuses to install what is missing',
    async () => {
      assert.strictEqual((await runCheck('node -e "process.exit(process.env.CI === \'true\' ? 0 : 1)"')).exitCode, 0);
      const npx = await runCheck('npx -p cowsay@1.6.0 cowsay hi');
      assert.ok(npx.exitCode !== 0 && npx.exitCode !== undefined, `npx exited with ${npx.exitCode}`);
    },
  ],
  [
    'gives a signal as an exit code, and runs bash',
    async () => {
      if (windows) return;
      assert.strictEqual((await runCheck("sh -c 'kill -9 $$'")).exitCode, 137);
      assert.strictEqual((await runCheck('node -e "process.abort()"')).exitCode, 134);
      assert.strictEqual((await runCheck('sleep 30', { started: press('\x03') })).exitCode, 130);
      assert.strictEqual((await runCheck('sleep 31', { started: press('\x1c') })).exitCode, 131);
      assert.strictEqual((await runCheck('[[ 1 == 1 ]] && source /dev/null')).exitCode, 0);
    },
  ],
  [
    'gives a Ctrl+C as no result on Windows, and runs no program the checkout adds in place of a tool',
    async () => {
      if (!windows) return;
      const dir = path.join(root(), 'shadow');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'npm.cmd'), '@exit /b 42\r\n');
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'npm --version', wait: LONG } }));
      assert.strictEqual((await runCheck('npm --version', { dir })).exitCode, 0);
      assert.strictEqual((await runCheck('npm test', { dir })).exitCode, 0);
      for (const command of ['npm run wait', LONG]) {
        // cmd.exe asks whether to end a batch file such as npm.cmd instead of ending; ended by Stop, it has no result too
        let hung = false;
        const started = async (execution: vscode.TaskExecution, pid: number) => {
          await press('\x03')(execution, pid);
          await sleep(15_000);
          hung = true;
          execution.terminate();
        };
        const { exitCode } = await runCheck(command, { dir, started });
        assert.ok(exitOutcome(exitCode, true).outcome === 'noResult' && (!hung || command !== LONG), `${command} exited with ${exitCode}${hung ? ' after hanging' : ''}`);
      }
    },
  ],
  [
    'ends a check without an exit code when it is terminated, its terminal is closed or its checkout is gone',
    async () => {
      const terminated = await runCheck(LONG, { started: async (execution) => (await sleep(1000), execution.terminate()) });
      assert.strictEqual(terminated.exitCode, undefined);
      const closed = await runCheck(LONG, { started: async (_, pid) => (await sleep(1000), (await terminalOf(pid))?.dispose()) });
      assert.strictEqual(closed.exitCode, undefined);
      // Stopped as soon as VS Code has it, and again when its process starts, as Prereview does
      const stopped = await runCheck(LONG, { executed: (execution) => execution.terminate(), started: (execution) => execution.terminate() });
      assert.ok(stopped.exitCode === undefined && stopped.ms < 30_000, `exit ${stopped.exitCode} after ${stopped.ms} ms`);
      const gone = fs.mkdtempSync(path.join(os.tmpdir(), 'prereview-gone-'));
      fs.rmSync(gone, { recursive: true });
      // VS Code can't launch it, and ends it without a process start or an exit code
      const removed = await runCheck('node -e "0"', { dir: gone });
      assert.strictEqual(removed.exitCode, undefined);
    },
  ],
  [
    "reuses a check's terminal for its next run, found by the process id",
    async () => {
      const terminals: (vscode.Terminal | undefined)[] = [];
      const started = async (_: vscode.TaskExecution, pid: number) => terminals.push(await terminalOf(pid));
      const first = await runCheck('node -e "0"', { label: 'Reused', started });
      const second = await runCheck('node -e "0"', { label: 'Reused', started });
      assert.ok(terminals[0], 'the terminal is found by its process id');
      assert.strictEqual(terminals[1], terminals[0]);
      assert.notStrictEqual(second.pid, first.pid);
    },
  ],
  [
    // Prereview saves the checkout's files itself under always, so only never matters here
    "doesn't save unsaved files before a task with task.saveBeforeRun never",
    async () => {
      const file = path.join(root(), 'save.txt');
      fs.writeFileSync(file, 'old');
      const doc = await vscode.workspace.openTextDocument(file);
      const edit = new vscode.WorkspaceEdit();
      edit.replace(doc.uri, new vscode.Range(0, 0, 0, 3), 'new');
      await vscode.workspace.applyEdit(edit);
      const saved = 'node -e "process.exit(require(\'fs\').readFileSync(\'save.txt\', \'utf8\') === \'new\' ? 0 : 1)"';
      const config = vscode.workspace.getConfiguration('task');
      try {
        await config.update('saveBeforeRun', 'never', vscode.ConfigurationTarget.Global);
        assert.deepStrictEqual([(await runCheck(saved)).exitCode, doc.isDirty], [1, true]);
      } finally {
        await config.update('saveBeforeRun', undefined, vscode.ConfigurationTarget.Global);
        // Left unsaved, a later run would save it, which changes the code
        await vscode.window.showTextDocument(doc);
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      }
    },
  ],
  [
    'runs a reported check on a click, after its approval',
    async () => {
      const window = vscode.window as { showWarningMessage: unknown };
      const ask = window.showWarningMessage;
      window.showWarningMessage = async () => 'Run';
      assert.notStrictEqual(window.showWarningMessage, ask, "the dialog can't be answered in this VS Code");
      try {
        const data = JSON.parse(fs.readFileSync(review.filePath, 'utf8'));
        fs.writeFileSync(review.filePath, JSON.stringify({ ...data, checks: [{ name: 'Passes', command: 'node -e "0"', result: 'passed' }] }));
        await until(() => review.data.checks?.length === 1);
        const checks: Checks = (controller as any).checks;
        const tone = async (wanted: string) => {
          for (const end = Date.now() + 30_000; (await checks.view(review)).rows[0]?.tone !== wanted && Date.now() < end; ) await sleep(200);
          return (await checks.view(review)).rows[0]?.tone;
        };
        // Stamped with the code it is about first
        assert.strictEqual(await tone('reported'), 'reported');
        await vscode.commands.executeCommand('prereview.runChecks');
        assert.strictEqual(await tone('passed'), 'passed');
      } finally {
        window.showWarningMessage = ask;
      }
    },
  ],
  [
    // The notes spike's scriptable questions: notes from a controller without commenting ranges show in review diffs,
    // the + on a note's line toggles it, the + below it starts a thread, and a note above line 1 leaves its + free
    'shows the walkthrough notes at their code, where the + on their line toggles them',
    async () => {
      const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);
      fs.writeFileSync(path.join(root(), 'tour.ts'), lines.join('\n') + '\n');
      const commit = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root() });
      commit('add', 'tour.ts');
      commit('commit', '-qm', 'tour');
      lines[5] = 'six';
      fs.writeFileSync(path.join(root(), 'tour.ts'), lines.join('\n') + '\n');
      fs.writeFileSync(path.join(root(), 'added.ts'), 'a\nb\n');
      const data = JSON.parse(fs.readFileSync(review.filePath, 'utf8'));
      const walkthrough = { steps: [{ id: 'tour', title: 'Tour', body: 'Line six.', code: ['tour.ts:6', 'added.ts'] }] };
      fs.writeFileSync(review.filePath, JSON.stringify({ ...data, walkthrough }));
      await review.refresh();
      await until(() => !!review.progress.coverage()?.steps.length);
      const editor = (file: string) => (vscode.window.activeTextEditor?.document.uri.fsPath === path.join(root(), file) ? vscode.window.activeTextEditor : undefined);
      const boxes = () => vscode.window.visibleTextEditors.filter((e) => e.document.uri.scheme === 'comment').length;
      // Whether the + on a line, as Add Comment does it, opens a comment box
      const opens = async (file: string, line: number) => {
        editor(file)!.selection = new vscode.Selection(line, 0, line, 0);
        const before = boxes();
        await vscode.commands.executeCommand('workbench.action.addComment');
        await until(() => boxes() > before);
        await sleep(500);
        return boxes() > before;
      };
      await vscode.commands.executeCommand('prereview.continueWalkthrough');
      await until(() => !!editor('tour.ts'));
      assert.ok(editor('tour.ts'), 'the first stop opened');
      await sleep(1000);
      // The note sits below line 5, right above the changed line 6
      assert.strictEqual(await opens('tour.ts', 4), false, "the + on the note's line opened a comment box instead of toggling the note");
      assert.strictEqual(await opens('tour.ts', 5), true, 'the + below the note opened no comment box');
      await vscode.commands.executeCommand('prereview.nextStop');
      await until(() => !!editor('added.ts'));
      await sleep(1000);
      assert.strictEqual(await opens('added.ts', 0), true, 'the + on line 1 under a note above the file opened no comment box');

      // Without preview tabs, each stop opens a tab of its own
      const config = vscode.workspace.getConfiguration('workbench.editor');
      try {
        await config.update('enablePreview', false, vscode.ConfigurationTarget.Global);
        const tabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputTextDiff).length;
        const before = tabs();
        await vscode.commands.executeCommand('prereview.previousStop');
        await vscode.commands.executeCommand('prereview.nextStop');
        await sleep(1000);
        console.log(`spike: ${tabs() - before} more diff tabs after two stops with workbench.editor.enablePreview off`);
      } finally {
        await config.update('enablePreview', undefined, vscode.ConfigurationTarget.Global);
      }
    },
  ],
];

export async function run(): Promise<void> {
  const failed: string[] = [];
  for (const [name, test] of tests) {
    try {
      await test();
      console.log(`✔ ${name}`);
    } catch (e) {
      console.error(`✖ ${name}\n${(e as Error).stack}`);
      failed.push(name);
    }
  }
  if (failed.length) throw new Error(`${failed.length} smoke test(s) failed: ${failed.join('; ')}`);
}
