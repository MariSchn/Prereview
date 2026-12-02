import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// A new folder in the temp folder, by its full path: on Windows the temp folder can be a short name such as
// RUNNER~1, which git and VS Code spell out, so paths compared with theirs wouldn't match
export function tempDir(prefix = 'prereview-'): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// Removes a folder, trying again while a process git started still holds it, as happens on Windows
export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}
