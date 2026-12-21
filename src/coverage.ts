import * as fs from 'fs/promises';
import * as path from 'path';
import { Span, repoPath } from './model';

// How many times the tests ran each line, by file from the repository root
export type Hits = Map<string, Map<number, number>>;

// The `SF:` and `DA:` records of an lcov file, its source paths absolute in one of `roots` or from `folder`, the one
// its command ran in, from the repository root. A file in several records adds up their counts, and a file outside the
// checkout is left out.
export function parseLcov(text: string, roots: string[], folder = ''): Hits {
  const hits: Hits = new Map();
  let lines: Map<number, number> | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('SF:')) {
      const source = line.slice(3);
      const file = repoPath(folder && !path.win32.isAbsolute(source) ? `${folder}/${source}` : source, roots);
      lines = file === undefined ? undefined : hits.get(file);
      if (file !== undefined && !lines) hits.set(file, (lines = new Map()));
    } else if (line.startsWith('DA:') && lines) {
      const [n, count] = line.slice(3).split(',').map(Number);
      if (Number.isInteger(n) && n > 0 && count >= 0) lines.set(n, (lines.get(n) ?? 0) + count);
    } else if (line === 'end_of_record') lines = undefined;
  }
  return hits;
}

const parsed = new Map<string, { stamp: string; hits: Hits }>();

// An lcov file's lines, read again only once it changed; nothing for one that can't be read
export async function readLcov(file: string, roots: string[], folder = ''): Promise<Hits | undefined> {
  try {
    const stat = await fs.stat(file);
    const stamp = `${stat.mtimeMs}:${stat.size}:${folder}`;
    const known = parsed.get(file);
    if (known?.stamp === stamp) return known.hits;
    const hits = parseLcov(await fs.readFile(file, 'utf8'), roots, folder);
    parsed.set(file, { stamp, hits });
    return hits;
  } catch {
    return undefined;
  }
}

// A file's counts in several lcov files, added up; nothing if none has it
export function countsIn(reports: Hits[], file: string): Map<number, number> | undefined {
  const found = reports.map((r) => r.get(file)).filter((c) => c !== undefined);
  if (found.length < 2) return found[0];
  const counts = new Map<number, number>();
  for (const lines of found) for (const [n, count] of lines) counts.set(n, (counts.get(n) ?? 0) + count);
  return counts;
}

// Whether the tests ran all, some or none of a change's lines that the report measures, or it measures none
export type Tested = 'all' | 'some' | 'none' | 'unmeasured';

export interface ChangeTests {
  tested: Tested;
  ran: number;
  measured: number;
  // The lines no test ran, each span running over the lines between them that the report doesn't measure
  untested: Span[];
}

// What the tests ran of a change's new lines, given the counts of its file
export function changeTests(lines: Span | undefined, counts: Map<number, number> | undefined): ChangeTests {
  let ran = 0;
  let measured = 0;
  const untested: Span[] = [];
  let open: Span | undefined;
  if (lines && counts) {
    for (let n = lines.start; n <= lines.end; n++) {
      const count = counts.get(n);
      if (count === undefined) continue;
      measured++;
      if (count > 0) {
        ran++;
        open = undefined;
      } else if (open) open.end = n;
      else untested.push((open = { start: n, end: n }));
    }
  }
  return { tested: !measured ? 'unmeasured' : ran === measured ? 'all' : ran ? 'some' : 'none', ran, measured, untested };
}
