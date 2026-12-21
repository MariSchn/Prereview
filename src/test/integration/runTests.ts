// Runs the smoke tests in a real VS Code, on a folder containing two Git repositories.
import { removeDir, tempDir } from '../temp';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

function makeRepository(dir: string, file: string): void {
  fs.mkdirSync(dir);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, file), 'one\ntwo\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(dir, file), 'one\ntwo\nthree\n');
}

async function main(): Promise<void> {
  const workspace = tempDir('prereview-it-');
  try {
    makeRepository(path.join(workspace, 'first'), 'a.ts');
    makeRepository(path.join(workspace, 'second'), 'b.ts');
    await runTests({
      // The oldest VS Code the extension supports
      version: process.env.VSCODE_VERSION ?? '1.99.3',
      extensionDevelopmentPath: path.resolve(__dirname, '..', '..', '..'),
      extensionTestsPath: path.resolve(__dirname, 'smoke'),
      launchArgs: [workspace, '--disable-extensions', '--disable-workspace-trust'],
    });
  } finally {
    removeDir(workspace);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
