import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { orderFiles } from './fileTree';
import { ChangedFile, Hunk, git, hasWord, mapLimit } from './git';
import { CodeRef, ReviewData, Span, Step, Thread, hasControlCharacter } from './model';

// Lines to read in a step beyond which it is a large one
const LARGE = 400;

// What the review offers for its walkthrough: the prompt (none), nothing for branch names a shell would act on, which
// the instructions have the agent type into git commands (unsafeNames), nothing for one it can't read, or its steps
export type WalkthroughState = 'none' | 'unsafeNames' | 'unreadable' | 'steps';

export function walkthroughState(data: ReviewData): WalkthroughState {
  const w = data.walkthrough;
  if (w === 'unreadable') return 'unreadable';
  if (w && (w.steps.length || w.unreadable)) return 'steps';
  return unsafeNames(data) ? 'unsafeNames' : 'none';
}

export function unsafeNames(data: Pick<ReviewData, 'base' | 'target'>): boolean {
  return [data.base, data.target].some((name) => name !== null && !/^[A-Za-z0-9._/-]+$/.test(name));
}

export function steps(data: ReviewData): Step[] {
  return data.walkthrough && data.walkthrough !== 'unreadable' ? data.walkthrough.steps : [];
}

// Where a file comes in the reading order: by first appearance in steps that aren't mechanical, then files in no step,
// files only in mechanical steps, and generated files
export function readingRank(steps: Step[]): (file: { path: string; oldPath?: string; generated?: boolean }) => number {
  const order = new Map<string, number>();
  const mechanical = new Set<string>();
  for (const step of steps) {
    for (const ref of step.code) {
      if (step.mechanical) mechanical.add(ref.file);
      else if (!order.has(ref.file)) order.set(ref.file, order.size);
    }
  }
  // An agent may name a renamed file by its old path
  const named = (file: { path: string; oldPath?: string }, names: { has(p: string): boolean }) => names.has(file.path) || (!!file.oldPath && names.has(file.oldPath));
  return (file) =>
    file.generated
      ? order.size + 2
      : (order.get(file.path) ?? (file.oldPath !== undefined ? order.get(file.oldPath) : undefined) ?? (named(file, mechanical) ? order.size + 1 : order.size));
}

// Changed files no step names, apart from lock and generated files, which need no step
export function notInWalkthrough<T extends { path: string; oldPath?: string; generated?: boolean }>(steps: Step[], files: T[]): T[] {
  const named = new Set(steps.flatMap((s) => s.code.map((c) => c.file)));
  return files.filter((f) => !f.generated && !named.has(f.path) && !(f.oldPath && named.has(f.oldPath)));
}

export type EntryFlag = 'context' | 'generated' | 'not found';

// What Prereview can say about an entry: in a generated file, in an unchanged file (context), or in no file at all.
// `present` holds the unchanged files that are there.
export function entryFlag(ref: CodeRef, files: { path: string; oldPath?: string; generated?: boolean }[], present: Set<string>): EntryFlag | undefined {
  const changed = changedFileOf(ref.file, files);
  if (changed) return changed.generated ? 'generated' : undefined;
  return present.has(ref.file) ? 'context' : 'not found';
}

// Which of these paths are files in the version under review: on disk in a checkout, else at the commit. A folder isn't one.
export async function existingFiles(root: string, target: { dir?: string; ref?: string }, paths: string[]): Promise<Set<string>> {
  const asked = [...new Set(paths)].filter((p) => !hasControlCharacter(p));
  const found = new Set<string>();
  if (target.dir) {
    for (const p of asked) {
      if (await fs.stat(path.join(target.dir, p)).then((s) => s.isFile(), () => false)) found.add(p);
    }
  } else if (target.ref && asked.length) {
    const out = await git(root, ['cat-file', '--batch-check'], asked.map((p) => `${target.ref}:${p}\n`).join('')).catch(() => '');
    out.split('\n').forEach((line, i) => {
      if (i < asked.length && /^[0-9a-f]+ blob \d+$/.test(line)) found.add(asked[i]);
    });
  }
  return found;
}

// The changed file a path names: by its path, or the one it was renamed from
export function changedFileOf<T extends { path: string; oldPath?: string }>(file: string, files: T[]): T | undefined {
  return files.find((f) => f.path === file) ?? files.find((f) => f.oldPath === file);
}

// The changed files a step names, in the order of its entries
export function stepFiles<T extends { path: string; oldPath?: string }>(step: Step, files: T[]): T[] {
  return [...new Set(step.code.map((c) => changedFileOf(c.file, files)).filter((f): f is T => !!f))];
}

// Whether an entry claims a hunk of its file: a bare path all of them, lines the hunks they overlap on the new side
// and a deletion right above or below them, and any entry a hunk without lines
function claims(ref: CodeRef, hunk: Hunk): boolean {
  if (ref.startLine === undefined || hunk.added + hunk.deleted === 0) return true;
  const end = ref.endLine ?? ref.startLine;
  return hunk.added ? ref.startLine < hunk.start + hunk.added && end >= hunk.start : ref.startLine <= hunk.start + 1 && end >= hunk.start;
}

// The lines a hunk covers on the new side, a deletion's the line above it, or none for a hunk without lines
export function hunkSpan(hunk: Hunk): Span | undefined {
  if (hunk.added + hunk.deleted === 0) return undefined;
  const start = Math.max(hunk.start, 1);
  return { start, end: hunk.added ? hunk.start + hunk.added - 1 : start };
}

export interface StepCoverage {
  // How many hunks each entry claims
  claims: number[];
  // The lines of the hunks the step claims
  added: number;
  deleted: number;
  large: boolean;
  // The hunks it claims that Prereview checked, as only mechanical steps claim them
  checks: { file: string; hunk: Hunk; check: HunkCheck }[];
}

export interface Coverage {
  steps: StepCoverage[];
  // Hunks no step claims, by file in the reading order
  uncovered: { file: ChangedFile; hunks: Hunk[] }[];
  // How Prereview checked each hunk only mechanical steps claim, by hunk, and the worst of them by file
  checks: Map<Hunk, HunkCheck>;
  checked: Map<string, Confirmation>;
  // Files whose every hunk Prereview confirmed
  confirmed: Set<string>;
  // Changed lines to read, to skim as Prereview confirmed them, and in generated and lock files, each hunk counted once
  read: number;
  skim: number;
  generated: number;
}

// Which hunks each step claims, and which no step does. Generated and lock files need no step. With the renames it
// can check, Prereview also checks the hunks only mechanical steps claim.
export function coverage(steps: Step[], files: ChangedFile[], hunks: Map<string, Hunk[]>, renamable?: Set<string>): Coverage {
  // Hunks a step that isn't mechanical claims, and the others with the mechanical steps that claim them
  const read = new Set<Hunk>();
  const mechanical = new Map<Hunk, { file: ChangedFile; steps: Step[] }>();
  const lines = (list: Hunk[]) => list.reduce((n, h) => n + h.added + h.deleted, 0);
  const mine = steps.map((step) => {
    const found = new Map<Hunk, ChangedFile>();
    const counts = step.code.map((ref) => {
      const file = changedFileOf(ref.file, files);
      const claimed = file && !file.generated ? (hunks.get(file.path) ?? []).filter((h) => claims(ref, h)) : [];
      for (const h of claimed) {
        found.set(h, file!);
        if (!step.mechanical) read.add(h);
        else {
          const by = mechanical.get(h) ?? { file: file!, steps: [] };
          if (!by.steps.includes(step)) by.steps.push(step);
          mechanical.set(h, by);
        }
      }
      return claimed.length;
    });
    return { counts, found };
  });
  const checks = new Map<Hunk, HunkCheck>();
  for (const [h, { file, steps: by }] of renamable ? mechanical : []) {
    if (read.has(h)) continue;
    const declared = by.flatMap((s) => Object.entries(s.renames ?? {}));
    const applied = declared.filter(([from, to]) => renamable!.has(renameKey(from, to)));
    const unchecked = declared.filter(([from, to]) => !renamable!.has(renameKey(from, to))).map(([from]) => from);
    checks.set(h, checkHunk(file, h, new Map(applied), unchecked));
  }
  const checked = new Map<string, Confirmation>();
  for (const [h, check] of checks) {
    const file = mechanical.get(h)!.file.path;
    const known = checked.get(file);
    if (!known || WORST.indexOf(check.result) > WORST.indexOf(known)) checked.set(file, check.result);
  }
  const confirmed = new Set(
    files.filter((f) => !f.generated && checked.get(f.path) === 'confirmed' && (hunks.get(f.path) ?? []).every((h) => checks.has(h))).map((f) => f.path),
  );
  const of = (generated: boolean) => files.filter((f) => !!f.generated === generated).flatMap((f) => hunks.get(f.path) ?? []);
  const skim = lines([...checks].filter(([, c]) => c.result === 'confirmed').map(([h]) => h));
  return {
    steps: mine.map(({ counts, found }) => {
      const added = [...found.keys()].reduce((n, h) => n + h.added, 0);
      const deleted = [...found.keys()].reduce((n, h) => n + h.deleted, 0);
      const ofStep = [...found].flatMap(([hunk, file]) => (checks.has(hunk) ? [{ file: file.path, hunk, check: checks.get(hunk)! }] : []));
      const toRead = [...found.keys()].filter((h) => checks.get(h)?.result !== 'confirmed');
      return { claims: counts, added, deleted, large: lines(toRead) > LARGE, checks: ofStep };
    }),
    uncovered: orderFiles(files, readingRank(steps))
      .filter((f) => !f.generated)
      .map((file) => ({ file, hunks: (hunks.get(file.path) ?? []).filter((h) => !read.has(h) && !mechanical.has(h)) }))
      .filter((u) => u.hunks.length),
    checks,
    checked,
    confirmed,
    read: lines(of(false)) - skim,
    skim,
    generated: lines(of(true)),
  };
}

// What Prereview makes of a hunk only mechanical steps claim. It can't judge one it doesn't confirm, so that one is
// "not confirmed"; only a rename inside a string disproves the claim.
export type Confirmation = 'confirmed' | 'not confirmed' | 'disproved';

const WORST: Confirmation[] = ['confirmed', 'not confirmed', 'disproved'];

export interface HunkCheck {
  result: Confirmation;
  reason: string;
  // Whether the step's card shows it as a diff: a disproved one, or one with more than the declared renames
  diff?: true;
}

// File types where whitespace outside literals never matters: C-family, Java, C#, Go, Rust, JavaScript and TypeScript,
// but not JSX, whose element text is output, JSON and CSS
const FREE_WHITESPACE = /\.(c|h|cc|cpp|cxx|hh|hpp|hxx|m|mm|java|cs|go|rs|js|mjs|cjs|ts|mts|cts|json|css)$/i;

// How Prereview reads a file type's literals: JavaScript's, with regular expressions and the code in a template's ${…};
// those of C, Java, Go and JSON, with comments; only quotes, where it can't tell a string from code; or none in prose
type Syntax = 'js' | 'c' | 'quotes' | 'prose';

function syntaxOf(file: string): Syntax {
  if (/\.(js|mjs|cjs|jsx|ts|mts|cts|tsx)$/i.test(file)) return 'js';
  if (/\.(c|h|cc|cpp|cxx|hh|hpp|hxx|m|mm|java|go|json)$/i.test(file)) return 'c';
  return /\.(md|markdown|txt|rst|adoc)$/i.test(file) ? 'prose' : 'quotes';
}

// What can come before a regular expression literal in JavaScript, where a slash isn't a division
// After an operator, a / starts a regular expression, except after the postfix ++ and -- and after < (a closing tag)
const BEFORE_REGEX = /(?:^|[(,=:[!&|?{};*%>~^]|(?<!\+)\+|(?<!-)-|=>|(?<![\w$.])(?:return|typeof|case|throw|yield|await|void|delete|in|of|else|do|new|instanceof))$/;

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const KEYWORDS = new Set(
  (
    'abstract and as assert async await break case catch class const continue def default defer del delete do elif else enum except export ' +
    'extends false False final finally fn for from func go goto if impl implements import in instanceof interface is lambda let loop match mod ' +
    'mut namespace new nil None not null or package pass private protected pub public raise return self Self static struct super switch this ' +
    'throw throws true True try type typeof undefined union unsafe use using var void where while with yield NaN Infinity'
  ).split(' '),
);

// Whether a declared rename can be applied as words in code: both names identifiers, not keywords or literals
export function renameable(from: string, to: string): boolean {
  return from !== to && [from, to].every((name) => IDENTIFIER.test(name) && !KEYWORDS.has(name));
}

export function renameKey(from: string, to: string): string {
  return JSON.stringify([from, to]);
}

// What checking the mechanical steps takes: the changed files they name, whose hunks keep their lines, and the
// renames they declare that are identifiers
export function mechanicalNeeds(steps: Step[], files: ChangedFile[]): { files: string[]; renames: [string, string][] } {
  const named = steps.filter((s) => s.mechanical);
  const paths = named.flatMap((s) => s.code.flatMap((c) => changedFileOf(c.file, files)?.path ?? []));
  const renames = new Map(named.flatMap((s) => Object.entries(s.renames ?? {})).map(([from, to]) => [renameKey(from, to), [from, to] as [string, string]]));
  return { files: [...new Set(paths)].sort(), renames: [...renames.values()].filter(([from, to]) => renameable(from, to)) };
}

// The renames Prereview can check: the new name isn't in the base, so call sites can't have switched to a function it
// had, and the old name isn't in the new version, so they can't have switched to one added beside it
export async function checkableRenames(root: string, base: string, target: { ref?: string; dir?: string }, renames: [string, string][]): Promise<Set<string>> {
  const found = await mapLimit(renames, 8, async ([from, to]) => !(await hasWord(root, base, { ref: base }, to)) && !(await hasWord(root, base, target, from)));
  return new Set(renames.filter((_, i) => found[i]).map(([from, to]) => renameKey(from, to)));
}

// Checks a hunk only mechanical steps claim, with the renames Prereview can check applied to its removed lines as whole
// words in code; `unchecked` holds the old names of those it can't
export function checkHunk(file: ChangedFile, hunk: Hunk, renames: Map<string, string>, unchecked: string[]): HunkCheck {
  const not = (reason: string, diff?: true): HunkCheck => ({ result: 'not confirmed', reason, ...(diff && { diff }) });
  // Such as a rename that makes the file executable, also with no lines
  if (hunk.mode) return not('a changed mode');
  if (!hunk.added && !hunk.deleted) {
    return file.status === 'R' && file.added === 0 && file.deleted === 0 ? { result: 'confirmed', reason: 'moved unchanged' } : not('no lines to compare');
  }
  if (!hunk.added || !hunk.deleted) return not(`only ${hunk.added ? 'added' : 'removed'} lines, possibly moved code`);
  if (!hunk.lines) return not('no lines to compare');
  const { removed, added } = hunk.lines;
  const syntax = syntaxOf(file.path);
  const words = (names: string[]) => new RegExp(`(?<![\\w$])(?:${names.map(escapeRegExp).join('|')})(?![\\w$])`, 'g');
  const split = (line: string) => segments(line, syntax);
  const old = renames.size ? words([...renames.keys()]) : undefined;
  const declared = renames.size || unchecked.length ? words([...renames.keys(), ...unchecked]) : undefined;
  const inLiterals = (lines: string[]) =>
    declared ? lines.flatMap((line) => split(line).parts).reduce((n, s) => n + (s.literal ? (s.text.match(declared)?.length ?? 0) : 0), 0) : 0;
  // Renaming a key changes behavior, but Prereview says so only where it can tell strings from code
  const sure = (syntax === 'js' || syntax === 'c') && ![...removed, ...added].some((line) => split(line).open);
  if (inLiterals(removed) > inLiterals(added)) return sure ? { result: 'disproved', reason: 'renamed inside a string: read it', diff: true } : not(UNSURE);
  if (old && removed.some((line) => split(line).open && line.match(old))) return not(UNSURE);
  if (unchecked.length && removed.some((line) => line.match(words(unchecked)))) return not("can't check the rename");
  const renamed = removed.map((line) =>
    split(line)
      .parts.map((s) => (s.literal || !old ? s.text : s.text.replace(old, (name) => renames.get(name)!)))
      .join(''),
  );
  // Only ASCII whitespace, as JavaScript ends lines at U+2028 and CSS names can hold a non-breaking space
  const tokens = (lines: string[]) => lines.flatMap((line) => line.split(/[ \t\f\v\r]+/).filter(Boolean));
  const same = (a: string[], b: string[]) => a.join('\n') === b.join('\n');
  if (!same(tokens(renamed), tokens(added))) return renames.size || unchecked.length ? not('more than the declared renames', true) : not('different code');
  // In JavaScript, a line break after return returns undefined
  if (renamed.length !== added.length || renamed.some((line, i) => !same(tokens([line]), tokens([added[i]])))) return not('a changed line break');
  const applied = renamed.some((line, i) => line !== removed[i]);
  // In markup, such as JSX element text, a renamed word can be text users see
  if (old && MARKUP.test(file.path) && removed.some((line) => [...line.matchAll(old)].some((m) => inElementText(line, m.index!)))) {
    return not('a rename in element text, which users may see');
  }
  // Lines alike apart from the renames differ only in the line break at the end of the file
  if (renamed.every((line, i) => line === added[i])) return applied ? { result: 'confirmed', reason: 'only the declared renames' } : not('a changed line break');
  if (!FREE_WHITESPACE.test(file.path)) return not('whitespace, which this type of file can depend on');
  const literals = (line: string) => JSON.stringify(split(line).parts.filter((s) => s.literal).map((s) => s.text));
  // A line that ends inside a literal may have lost track of a string, leaving its text as code
  if ([...removed, ...added].some((line) => split(line).open) || renamed.some((line, i) => literals(line) !== literals(added[i]))) {
    return not('whitespace inside a string');
  }
  return { result: 'confirmed', reason: applied ? 'only the declared renames and whitespace' : 'only whitespace' };
}

const UNSURE = "can't tell whether it renames inside a string";
const MARKUP = /\.(jsx|tsx|html?|vue|svelte|xml|xhtml|astro)$/i;

// Whether a position of a line of markup is in an element's text: after a tag's closing > and outside {…}. A
// heuristic, which takes a comparison's > for a tag's, so code is at worst read rather than confirmed.
function inElementText(line: string, index: number): boolean {
  const before = line.slice(0, index).replace(/=>/g, '  ');
  const depth = (before.match(/\{/g)?.length ?? 0) - (before.match(/\}/g)?.length ?? 0);
  return depth <= 0 && before.lastIndexOf('>') > before.lastIndexOf('<');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// A line as code and literals: strings, and in JavaScript the text of template literals without the code in their ${…},
// and regular expressions. A heuristic: comments count as code, a single quote between two letters or digits is an
// apostrophe, and a literal is taken to end on its line; `open` says the line ends inside one, which may go on or may
// not be one.
function segments(line: string, syntax: Syntax): { parts: { text: string; literal: boolean }[]; open: boolean } {
  if (syntax === 'prose') return { parts: [{ text: line, literal: false }], open: false };
  const js = syntax === 'js';
  const comments = js || syntax === 'c';
  const parts: { text: string; literal: boolean }[] = [];
  let start = 0;
  // The quote of the literal the scan is in
  let quote: string | undefined;
  // For each template literal whose ${…} the scan is in, the braces open there
  const braces: number[] = [];
  const cut = (end: number) => {
    if (end > start) parts.push({ text: line.slice(start, end), literal: !!quote });
    start = end;
  };
  const apostrophe = (i: number) => /\w/.test(line[i - 1] ?? '') && /\w/.test(line[i + 1] ?? '');
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\') i++;
      else if (js && quote === '`' && line.startsWith('${', i)) {
        i++;
        cut(i + 1);
        quote = undefined;
        braces.push(0);
      } else if (c === quote) {
        cut(i + 1);
        quote = undefined;
      }
    } else if (comments && line.startsWith('//', i)) {
      break;
    } else if (comments && line.startsWith('/*', i)) {
      const end = line.indexOf('*/', i + 2);
      i = end < 0 ? line.length : end + 1;
    } else if (c === '"' || c === '`' || (c === "'" && !apostrophe(i)) || (js && c === '/' && BEFORE_REGEX.test(line.slice(0, i).trimEnd()))) {
      cut(i);
      quote = c;
    } else if (braces.length && c === '{') {
      braces[braces.length - 1]++;
    } else if (braces.length && c === '}' && braces[braces.length - 1]-- === 0) {
      braces.pop();
      cut(i);
      quote = '`';
    }
  }
  const open = !!quote || braces.length > 0;
  cut(line.length);
  return { parts, open };
}

// What a hand-off keeps of a step, to tell later whether the agent rewrote it and whether code under it changed: what
// it said, its entries as written, and where they were, in which version of each file it names. It is carried forward
// to later hand-offs while the step says and points at the same, taking where its entries are and the versions again
// each time, so they are followed one round at a time, and keeping the versions from when the agent described it, the
// files where code under its entries changed in earlier rounds and the entries whose lines were all gone.
export interface StepRecord {
  hash: string;
  title: string;
  written: string;
  lines: (Span | null)[];
  blobs: Record<string, string>;
  described: Record<string, string>;
  stale: string[];
  lost: number[];
}

// As kept in the hand-off record: a hand-off before entries were followed kept only what the step said and its title
export type SavedRecord = StepRecord | Pick<StepRecord, 'hash' | 'title'>;

// A record to follow and check a step's entries from, which an older one isn't until the next hand-off replaces it
export function followedRecord(record: SavedRecord | undefined): StepRecord | undefined {
  return record && 'stale' in record ? record : undefined;
}

// A step's meaning: what it says and which files, without its id or the line numbers, which only place it
export function stepHash(step: Step): string {
  const { title, untitled, body, attention, mechanical, renames, code } = step;
  // A title Prereview filled in changes with the step's place, so it doesn't count
  return createHash('sha1')
    .update(JSON.stringify([untitled ? '' : title, body, attention, mechanical, renames, code.map((c) => [c.file, c.note])]))
    .digest('hex');
}

// A step's entries as the agent wrote them, files and lines, to tell when it changes them
export function writtenEntries(step: Step): string {
  return JSON.stringify(step.code.map((c) => [c.file, c.written?.start ?? c.startLine, c.written?.end ?? c.endLine]));
}

// Where a step's entries are, null for a whole file
export function entryLines(step: Step): (Span | null)[] {
  return step.code.map((c) => (c.startLine === undefined ? null : { start: c.startLine, end: c.endLine ?? c.startLine }));
}

export type StepChange = { kind: 'stale'; files: string[] } | { kind: 'rewritten' };

// How a step changed since its record: the agent rewrote it, or it is stale, as code under its entries changed, in
// the files `changed` holds, while it said the same as then
export function stepChange(step: Step, record: SavedRecord | undefined, changed: string[]): StepChange | undefined {
  if (!record) return undefined;
  if (record.hash !== stepHash(step)) return { kind: 'rewritten' };
  return changed.length ? { kind: 'stale', files: changed } : undefined;
}

// The request that asks the agent to check the steps that may no longer match their code, and names the changes no
// step explains, as `path:start-end` mentions
export function fixRequest(stale: string[], uncovered: string[]): string | undefined {
  const quote = (text: string) => `\`${text}\``;
  const list = (items: string[], word: string) => (items.length === 1 ? items[0] : `${items.slice(0, -1).join(', ')} ${word} ${items[items.length - 1]}`);
  const parts = [
    stale.length === 1
      ? `Please check whether step ${quote(stale[0])} still matches its code, change it only if it doesn't, and say in your reply whether you did.`
      : stale.length
        ? `Please check whether steps ${list(stale.map(quote), 'and')} still match their code, change a step only if it doesn't, and say which in your reply.`
        : '',
    uncovered.length ? `No step explains ${list(uncovered.map(quote), 'or')}; add each to the step it belongs to, or to a new one.` : '',
  ];
  return parts.filter(Boolean).join(' ') || undefined;
}

// Whether a thread is about a step: left on it, or on lines that overlap one of its entries
export function threadInStep(step: Step, thread: Thread, span: Span | undefined, files: { path: string; oldPath?: string }[]): boolean {
  if (thread.step === step.id) return true;
  if (!thread.file) return false;
  return step.code.some(
    (c) =>
      (changedFileOf(c.file, files)?.path ?? c.file) === thread.file &&
      // Lines on the base side are only within an entry that names the whole file
      (c.startLine === undefined || (thread.side !== 'base' && (!span || (span.start <= (c.endLine ?? c.startLine) && span.end >= c.startLine)))),
  );
}

export interface FileInSteps {
  // The numbers of the steps that name the file
  steps: number[];
  label?: string;
  // The note of the first step naming the file
  note?: string;
  // Each step's entries for the file, with their lines and notes
  entries: string[];
}

// What Changed Files says about each file in a walkthrough: the steps naming it, and whether all its changes are in one
// of them. `uncovered` holds the files with changes no step claims, and `checked` what Prereview made of those only
// mechanical steps claim, once known.
export function filesInSteps(steps: Step[], files: ChangedFile[], uncovered?: Set<string>, checked?: Map<string, Confirmation>): Map<string, FileInSteps> {
  const found = new Map<string, FileInSteps>();
  if (!steps.length) return found;
  // Each entry's file is looked up once, so a step naming thousands of files stays fast
  const byPath = new Map<string, ChangedFile>();
  const byOldPath = new Map<string, ChangedFile>();
  for (const f of files) {
    if (!byPath.has(f.path)) byPath.set(f.path, f);
    if (f.oldPath !== undefined && !byOldPath.has(f.oldPath)) byOldPath.set(f.oldPath, f);
  }
  const byFile = new Map<ChangedFile, { step: Step; number: number; refs: CodeRef[] }[]>();
  steps.forEach((step, i) => {
    for (const c of step.code) {
      const file = byPath.get(c.file) ?? byOldPath.get(c.file);
      if (!file) continue;
      const list = byFile.get(file) ?? [];
      const last = list[list.length - 1];
      if (last?.number === i + 1) last.refs.push(c);
      else list.push({ step, number: i + 1, refs: [c] });
      byFile.set(file, list);
    }
  });
  for (const file of files) {
    const named = byFile.get(file) ?? [];
    const label = file.generated
      ? undefined
      : !named.length
        ? 'not in the walkthrough'
        : uncovered?.has(file.path)
          ? 'partly not in the walkthrough'
          : named.every((s) => s.step.mechanical)
            ? `mechanical, ${checked?.get(file.path) ?? 'not confirmed'}`
            : undefined;
    found.set(file.path, {
      steps: named.map((s) => s.number),
      label,
      note: named.flatMap((s) => s.refs).find((c) => c.note)?.note,
      entries: named.flatMap((s) =>
        s.refs.map((c) => {
          const lines = c.startLine === undefined ? '' : c.startLine === c.endLine ? `, line ${c.startLine}` : `, lines ${c.startLine}–${c.endLine}`;
          return `Step ${s.number} · ${s.step.title}${lines}${c.note ? `: ${c.note}` : ''}`;
        }),
      ),
    });
  }
  return found;
}

// What the reviewer marked of a step: what it said then, the version of each changed file it named, and where its
// entries were. While the step says the same, each hand-off takes the versions and where the entries are again, so
// they are followed one round at a time, keeping the versions as marked and the files where code under its entries
// changed in earlier rounds.
export interface StepMark {
  hash: string;
  blobs: Record<string, string>;
  lines?: (Span | null)[];
  marked?: Record<string, string>;
  changed?: string[];
}

export type StepState = 'reviewed' | 'changed' | 'unreviewed';

// A step is reviewed when every changed file it names is viewed, or when its mark still matches: the agent didn't
// rewrite it and no code under its entries `changed` since. A mark that no longer matches is a step changed since reviewed.
export function stepState<T extends { path: string }>(
  step: Step,
  files: T[],
  mark: StepMark | undefined,
  changed: (file: T) => boolean,
  viewed: (file: T) => boolean,
): StepState {
  if (files.length && files.every(viewed)) return 'reviewed';
  if (!mark) return 'unreviewed';
  return mark.hash === stepHash(step) && !files.some(changed) ? 'reviewed' : 'changed';
}

// The changed files every step naming them is reviewed for, whose every hunk such a step claims or the tour visited.
// Hunks Prereview confirmed don't hold a tick back, so a file only a confirmed mechanical step names can be ticked,
// which then counts that step as reviewed.
// `done` holds the hunks the tour visited and those Prereview confirmed, which a mechanical step needs no review for.
export function completedFiles(
  steps: Step[],
  reviewed: (step: Step) => boolean,
  files: ChangedFile[],
  hunks: Map<string, Hunk[]>,
  done: (file: string, hunk: Hunk) => boolean,
): ChangedFile[] {
  return files.filter((file) => {
    if (file.generated) return false;
    const all = hunks.get(file.path) ?? [];
    const refs = steps.flatMap((step) => step.code.filter((c) => changedFileOf(c.file, files) === file).map((ref) => ({ step, ref })));
    const read = (h: Hunk) => refs.some((r) => !r.step.mechanical && claims(r.ref, h));
    // A mechanical step counts only where it has changes left to read, so one Prereview confirmed doesn't hold the file up
    const needed = refs.filter((r) => !r.step.mechanical || all.some((h) => claims(r.ref, h) && !done(file.path, h) && !read(h)));
    if (!needed.every((r) => reviewed(r.step))) return false;
    return all.every((h) => needed.some((r) => claims(r.ref, h)) || done(file.path, h));
  });
}

// One stop of the tour: an entry of a step, or a change no step claims
export interface Stop {
  key: string;
  // The step's id, or none for a change no step claims
  step?: string;
  entry?: number;
  file: string;
  // The lines the stop is about, or none for the whole file
  lines?: Span;
  // The line its note goes on, 0 for above the first line, and the line the cursor goes to
  note: number;
  line: number;
  // Whether it shows what changed since the step was reviewed
  since?: boolean;
  whitespace?: boolean;
  // For a change of a mechanical step, what Prereview made of it
  check?: HunkCheck;
}

export interface TourStep {
  // The step, or none for the changes no step claims
  step?: Step;
  number?: number;
  stops: Stop[];
  reviewed: boolean;
}

// A step's stops are keyed by their entry's file, lines as written and note, and which of the step's entries alike it
// is, so a visit stays with its entry when the agent rewrites the step or its code moves
export function stopKeys(step: Step): string[] {
  const seen = new Map<string, number>();
  return step.code.map((c) => {
    const entry = JSON.stringify([c.file, c.written?.start ?? c.startLine, c.written?.end ?? c.endLine, c.note]);
    const same = seen.get(entry) ?? 0;
    seen.set(entry, same + 1);
    return JSON.stringify({ step: step.id, entry, same });
  });
}

// Whether a key is one of the step's stops, also one from before the agent rewrote its entry
export function isStopOf(step: Step, key: string): boolean {
  return JSON.parse(key).step === step.id;
}

// Where the tour's current stop is: by its key, or once the agent rewrote its entry, by its step and entry
export function currentStop(plan: TourStep[], at: { stop?: string; step?: string; entry?: number }): { step: TourStep; i: number; index: number } | undefined {
  const find = (match: (stop: Stop) => boolean) => {
    for (const [i, step] of plan.entries()) {
      const index = step.stops.findIndex(match);
      if (index >= 0) return { step, i, index };
    }
    return undefined;
  };
  return find((s) => s.key === at.stop) ?? (at.step === undefined ? undefined : find((s) => s.step === at.step && s.entry === at.entry));
}

// Changes no step claims are keyed by their path, their content and which of the file's hunks with that content they
// are, so one that only moves stays visited
export function hunkKey(file: string, hunks: Hunk[], hunk: Hunk): string {
  const same = hunks.filter((h) => h.id === hunk.id).indexOf(hunk);
  return JSON.stringify([file, hunk.id ?? `${hunk.start},${hunk.added},${hunk.deleted}`, same]);
}

// Where a note goes for code at these lines with these hunks: on the line above the first changed line, or for a pure
// deletion, the line it follows; for no changed lines, above the code's first line, or on line 1 for a whole file
export function notePlace(lines: { startLine?: number }, hunks: Hunk[]): { note: number; line: number } {
  let best: { note: number; line: number } | undefined;
  for (const h of hunks) {
    if (!h.added && !h.deleted) continue;
    const line = h.added ? Math.max(h.start, lines.startLine ?? h.start) : Math.max(h.start, 1);
    const place = { note: h.added ? line - 1 : h.start, line };
    if (!best || place.note < best.note) best = place;
  }
  if (best) return best;
  return lines.startLine === undefined ? { note: 1, line: 1 } : { note: lines.startLine - 1, line: Math.max(lines.startLine, 1) };
}

export interface TourContext {
  // The unchanged files there are, for entries that point at them for context
  present: Set<string>;
  visited: Set<string>;
  reviewed(step: Step): boolean;
  // The files a step names that changed since it was reviewed, once its mark no longer matches
  since(step: Step): string[] | undefined;
  // What Prereview made of the hunks only mechanical steps claim, once known
  checks?: Map<Hunk, HunkCheck>;
}

// A change of a mechanical step that Prereview couldn't confirm is a stop of its own, keyed by its content like
// changes no step claims
export function mechanicalStopKey(step: Step, file: string, hunks: Hunk[], hunk: Hunk): string {
  return JSON.stringify({ step: step.id, hunk: hunkKey(file, hunks, hunk) });
}

// The tour: the steps that aren't mechanical, then the changes no step claims, then the mechanical steps. A step's
// stops are its entries, or once it changed since reviewed, those in the files that changed. Once Prereview checked
// them, a mechanical step's stops are the changes it couldn't confirm.
export function tourSteps(steps: Step[], files: ChangedFile[], hunks: Map<string, Hunk[]> | undefined, context: TourContext): TourStep[] {
  const entries = steps.map((step, i): TourStep => {
    const since = context.since(step);
    const keys = stopKeys(step);
    const { checks } = context;
    if (step.mechanical && hunks && checks) {
      const seen = new Set<Hunk>();
      const stops = step.code.flatMap((ref, k): Stop[] => {
        const file = changedFileOf(ref.file, files);
        if (!file || (since?.length && !since.includes(file.path))) return [];
        const all = hunks.get(file.path) ?? [];
        const open = all.filter((h) => claims(ref, h) && !seen.has(h) && checks.has(h) && checks.get(h)!.result !== 'confirmed');
        for (const h of open) seen.add(h);
        return open.map((h) => {
          const place = file.status === 'D' ? { note: 0, line: 1 } : notePlace({}, [h]);
          const key = mechanicalStopKey(step, file.path, all, h);
          return { key, step: step.id, entry: k, file: file.path, lines: hunkSpan(h), ...place, since: !!since?.length || undefined, whitespace: h.whitespace, check: checks.get(h) };
        });
      });
      return { step, number: i + 1, stops, reviewed: context.reviewed(step) };
    }
    const stops = step.code.flatMap((ref, k): Stop[] => {
      const file = changedFileOf(ref.file, files);
      if (!file && !context.present.has(ref.file)) return [];
      if (since?.length && !(file && since.includes(file.path))) return [];
      const claimed = file && !file.generated ? (hunks?.get(file.path) ?? []).filter((h) => claims(ref, h)) : [];
      const place = file?.status === 'D' ? { note: 0, line: 1 } : notePlace(ref, claimed);
      const lines = ref.startLine === undefined ? undefined : { start: ref.startLine, end: ref.endLine ?? ref.startLine };
      const whitespace = (claimed.length > 0 && claimed.every((h) => h.whitespace)) || undefined;
      return [{ key: keys[k], step: step.id, entry: k, file: file?.path ?? ref.file, lines, ...place, since: !!since?.length || undefined, whitespace }];
    });
    return { step, number: i + 1, stops, reviewed: context.reviewed(step) };
  });
  const stops = uncoveredStops(steps, files, hunks);
  const rest = stops.length ? [{ stops, reviewed: stops.every((s) => context.visited.has(s.key)) }] : [];
  return [...entries.filter((t) => !t.step!.mechanical), ...rest, ...entries.filter((t) => t.step!.mechanical)];
}

// The tour's stops for the changes no step claims: one per hunk, or without hunks, one per file no step names
export function uncoveredStops(steps: Step[], files: ChangedFile[], hunks: Map<string, Hunk[]> | undefined): Stop[] {
  const uncovered = hunks
    ? coverage(steps, files, hunks).uncovered
    : notInWalkthrough(steps, files).map((file) => ({ file, hunks: [{ start: 1, added: file.added ?? 0, deleted: file.deleted ?? 0 } as Hunk] }));
  return uncovered.flatMap(({ file, hunks: unclaimed }) =>
    unclaimed.map((h): Stop => {
      const place = file.status === 'D' ? { note: 0, line: 1 } : notePlace({}, [h]);
      return { key: hunkKey(file.path, hunks?.get(file.path) ?? unclaimed, h), file: file.path, lines: hunkSpan(h), ...place, whitespace: h.whitespace };
    }),
  );
}
