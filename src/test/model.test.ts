import { removeDir, tempDir } from './temp';
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { test } from 'node:test';
import {
  AGENT_INSTRUCTIONS,
  CHECKS_INSTRUCTIONS,
  PLAN_AGENT_INSTRUCTIONS,
  PLAN_INSTRUCTIONS,
  Flow,
  REVIEWER,
  ReviewDocument,
  Table,
  WALKTHROUGH_AGENT_INSTRUCTIONS,
  WALKTHROUGH_INSTRUCTIONS,
  Walkthrough,
  agentPrompt,
  commentKind,
  suggestions,
  withoutSuggestion,
  fileError,
  follow,
  hasControlCharacter,
  locate,
  parseReview,
  readPair,
  reviewFileName,
  reviewMarkdown,
  reviewFilePath,
  serializeReview,
  stretch,
  threadStatus,
  unlinked,
} from '../model';

test('locate keeps a thread whose snippet still matches', () => {
  assert.deepStrictEqual(locate(['a', 'b', 'c'], 'b', 2), { start: 2, end: 2, ambiguous: false });
});

test('locate finds a snippet that moved, and flags a guess between several copies', () => {
  assert.deepStrictEqual(locate(['x', 'y', 'foo', 'bar'], 'foo\nbar', 1), { start: 3, end: 4, ambiguous: false });
  const lines = ['x', 'foo', 'bar', 'y', 'y', 'y', 'foo', 'bar'];
  assert.deepStrictEqual(locate(lines, 'foo\nbar', 6), { start: 7, end: 8, ambiguous: true });
  assert.deepStrictEqual(locate(lines, 'foo\nbar', 3), { start: 2, end: 3, ambiguous: true });
});

test('locate returns undefined when the snippet is gone', () => {
  assert.strictEqual(locate(['a', 'b'], 'c', 1), undefined);
});

test('parseReview reads line, file, base-side and general threads', () => {
  const data = parseReview(
    JSON.stringify({
      title: 'Add caching',
      base: 'main',
      threads: [
        { id: 't1', file: 'a.ts', startLine: 3, endLine: 1, comments: [{ body: 'hi' }, { nope: 1 }] },
        { id: 't2', file: 'a.ts', side: 'base', startLine: 2, snippet: 'old', comments: [{ author: REVIEWER, body: 'why?' }] },
        { id: 't3', file: 'b.ts', snippet: 'ignored', comments: [{ body: 'file' }] },
        { id: 't4', side: 'base', comments: [{ body: 'general' }] },
        { id: 't5', file: 'c.ts', startLine: 1, comments: [] },
      ],
    }),
  );
  assert.deepStrictEqual(data.title, 'Add caching');
  assert.deepStrictEqual(data.description, '');
  assert.strictEqual(data.target, null);
  assert.deepStrictEqual(
    data.threads.map(({ id, file, side, startLine, endLine, snippet }) => ({ id, file, side, startLine, endLine, snippet })),
    [
      { id: 't1', file: 'a.ts', side: undefined, startLine: 3, endLine: 3, snippet: undefined },
      { id: 't2', file: 'a.ts', side: 'base', startLine: 2, endLine: 2, snippet: 'old' },
      { id: 't3', file: 'b.ts', side: undefined, startLine: undefined, endLine: undefined, snippet: undefined },
      { id: 't4', file: undefined, side: undefined, startLine: undefined, endLine: undefined, snippet: undefined },
    ],
  );
  assert.deepStrictEqual(
    data.threads[0].comments.map(({ author, body, createdAt }) => ({ author, body, createdAt })),
    [{ author: 'agent', body: 'hi', createdAt: undefined }],
  );
});

test('parseReview normalizes paths and ignores a byte order mark', () => {
  const text =
    '\uFEFF' +
    JSON.stringify({
      base: 'main',
      threads: [
        { id: 't1', file: './src/a.ts', startLine: '4', comments: [{ body: 'x' }] },
        { id: 't2', file: 'src\\b.ts', startLine: 2, comments: [{ body: 'y' }] },
      ],
    });
  const data = parseReview(text);
  assert.deepStrictEqual(
    data.threads.map((t) => [t.file, t.startLine]),
    [
      ['src/a.ts', 4],
      ['src/b.ts', 2],
    ],
  );
});

test('parseReview turns threads on files outside the repository into general comments', () => {
  const threads = ['../secret.txt', 'src/../../x', '/etc/passwd', 'C:\\x.txt', 'src/ok..ts'].map((file, i) => ({
    id: `t${i}`,
    file,
    startLine: 1,
    comments: [{ body: 'x', createdAt: 5 }],
  }));
  const data = parseReview(JSON.stringify({ base: 'main', threads }));
  assert.deepStrictEqual(
    data.threads.map((t) => [t.file, t.startLine]),
    [[undefined, undefined], [undefined, undefined], [undefined, undefined], [undefined, undefined], ['src/ok..ts', 1]],
  );
  assert.strictEqual(data.threads[0].comments[0].createdAt, undefined);
});

test('parseReview gives agent threads without ids a stable, unique id', () => {
  const text = JSON.stringify({ base: 'main', threads: [{ file: 'a.ts', startLine: 1, comments: [{ body: 'x' }] }, { id: 'dup', comments: [{ body: 'a' }] }, { id: 'dup', comments: [{ body: 'b' }] }] });
  const [first, ...rest] = parseReview(text).threads;
  assert.match(first.id, /^[0-9a-f]{8}$/);
  assert.strictEqual(parseReview(text).threads[0].id, first.id);
  assert.notStrictEqual(rest[0].id, rest[1].id);
});

test('threadStatus follows who spoke last', () => {
  const thread = (authors: string[], resolved = false) => ({ id: 'x', resolved, comments: authors.map((author, i) => ({ id: `${i}`, author, body: '' })) });
  assert.strictEqual(threadStatus(thread([REVIEWER])), 'awaitingAgent');
  assert.strictEqual(threadStatus(thread([REVIEWER, 'agent'])), 'awaitingYou');
  assert.strictEqual(threadStatus(thread(['agent'])), 'awaitingYou');
  assert.strictEqual(threadStatus(thread(['agent'], true)), 'resolved');
  // A review agent's comment waits for you, and goes to the agent once you reply to it
  assert.strictEqual(threadStatus(thread(['review agent'])), 'awaitingYou');
  assert.strictEqual(threadStatus(thread(['review agent', REVIEWER])), 'awaitingAgent');
});

test('serializeReview round-trips with instructions first and threads in a fixed key order', () => {
  const data = parseReview(JSON.stringify({ agentInstructions: AGENT_INSTRUCTIONS, base: 'main', target: 'feat/x', threads: [{ comments: [{ body: 'b' }], resolved: true, id: 'i' }] }));
  const text = serializeReview(data);
  const parsed = JSON.parse(text);
  assert.deepStrictEqual(Object.keys(parsed), ['agentInstructions', 'title', 'description', 'base', 'target', 'threads']);
  assert.deepStrictEqual(Object.keys(parsed.threads[0]), ['id', 'resolved', 'comments']);
  assert.deepStrictEqual(parseReview(text), data);
});

test('reviewFileName is filesystem safe', () => {
  assert.strictEqual(reviewFileName('origin/main', 'feat/x'), 'origin-main...feat-x.json');
  assert.strictEqual(reviewFileName('main', null), 'main...worktree.json');
});

test('reviewFilePath skips a file that belongs to another pair, and stops at one it cannot read', async () => {
  const root = tempDir();
  try {
    const dir = path.join(root, '.prereview');
    fs.mkdirSync(dir);
    const occupied = path.join(dir, 'main...feature-foo.json');
    fs.writeFileSync(occupied, '{');
    await assert.rejects(reviewFilePath(root, 'main', 'feature-foo'), /main\.\.\.feature-foo\.json can't be read/);
    fs.writeFileSync(occupied, '{ "base": "main", "target": "feature-foo", "threads": [ }');
    assert.strictEqual(path.basename(await reviewFilePath(root, 'main', 'feature-foo')), 'main...feature-foo.json');
    fs.writeFileSync(occupied, JSON.stringify({ base: 'main', target: 'feature/foo' }));
    assert.strictEqual(path.basename(await reviewFilePath(root, 'main', 'feature-foo')), 'main...feature-foo-2.json');
    assert.strictEqual(path.basename(await reviewFilePath(root, 'main', 'feature/foo')), 'main...feature-foo.json');
  } finally {
    removeDir(root);
  }
});

test('readPair finds what a review compares in a file that is not valid JSON', () => {
  assert.deepStrictEqual(readPair('{"base": "main", "target": "feat/\\"x\\"", "threads": [,]}'), { base: 'main', target: 'feat/"x"' });
  assert.deepStrictEqual(readPair('{"base": "origin/main", "target": null, oops'), { base: 'origin/main', target: null });
  assert.strictEqual(readPair('{"title": "x"'), undefined);
});

test('ReviewDocument writes back what it does not understand and keeps ids stable', () => {
  const text = JSON.stringify({
    base: 'main',
    target: null,
    extra: { kept: true },
    threads: [
      { file: 'a.ts', startLine: 2, resolved: false, note: 'agent field', comments: [{ author: 'agent', text: 'aliased' }, { author: 'agent', emoji: '+1' }] },
      { id: 'gone', comments: [] },
      { id: 'abs', file: '/repo/wt/src/b.ts', startLine: 1, comments: [{ author: 'agent', body: 'absolute' }] },
    ],
  });
  const doc = new ReviewDocument(text, { roots: ['/repo/wt', '/repo'] });
  const [first, abs] = doc.data.threads;
  assert.deepStrictEqual([first.comments.map((c) => c.body), first.unreadable, doc.data.unreadable], [['aliased'], 1, 1]);
  assert.deepStrictEqual([abs.file, abs.startLine], ['src/b.ts', 1]);
  doc.addComment(first.id, { id: 'c1', author: REVIEWER, body: 'reply' });
  const written = JSON.parse(doc.toString());
  assert.deepStrictEqual(Object.keys(written), ['agentInstructions', 'title', 'description', 'base', 'target', 'threads', 'extra']);
  assert.deepStrictEqual(written.extra, { kept: true });
  assert.deepStrictEqual(written.threads[0], {
    id: first.id,
    file: 'a.ts',
    startLine: 2,
    resolved: false,
    note: 'agent field',
    comments: [{ id: first.comments[0].id, author: 'agent', body: 'aliased' }, { author: 'agent', emoji: '+1' }, { id: 'c1', author: REVIEWER, body: 'reply' }],
  });
  assert.deepStrictEqual(written.threads[1], { id: 'gone', comments: [] });
  assert.strictEqual(written.threads[2].file, 'src/b.ts');
  // Ids read back the same, so a later edit finds the same comment
  assert.deepStrictEqual(parseReview(doc.toString()).threads[0].comments.map((c) => c.id), [first.comments[0].id, 'c1']);
});

test('ReviewDocument edits and deletes comments by id', () => {
  const text = JSON.stringify({
    base: 'main',
    threads: [{ id: 't', resolved: false, comments: [{ id: 'a', author: REVIEWER, body: 'one' }, { id: 'b', author: 'agent', body: 'two' }] }],
  });
  const doc = new ReviewDocument(text);
  doc.deleteComment('t', 'a');
  assert.throws(() => doc.editComment('t', 'a', 'x'), /no longer in the review file/);
  doc.editComment('t', 'b', 'changed');
  assert.deepStrictEqual(parseReview(doc.toString()).threads[0].comments.map((c) => [c.id, c.body]), [['b', 'changed']]);
  doc.deleteComment('t', 'b');
  assert.deepStrictEqual(parseReview(doc.toString()).threads, []);
});

test('follow keeps a span above a change and shifts one below it', () => {
  const before = ['a', 'b', 'c', 'd', 'e'];
  assert.deepStrictEqual(follow(before, ['a', 'b', 'c', 'd', 'E', 'f'], { start: 2, end: 3 }), { start: 2, end: 3, lost: false });
  assert.deepStrictEqual(follow(before, ['c', 'd', 'e'], { start: 4, end: 4 }), { start: 2, end: 2, lost: false });
  assert.deepStrictEqual(follow(before, ['x', 'y', 'a', 'b', 'c', 'd', 'e'], { start: 5, end: 5 }), { start: 7, end: 7, lost: false });
});

test('follow tells identical lines apart by their neighbours', () => {
  const before = ['function f(a) {', '  if (a) {', '    return 1;', '  }', '  return 2;', '}'];
  // A guard with its own closing brace goes in above the commented one, and the function gets a new first line
  const after = ['function f(a) {', '  log(a);', '  if (!a) {', '    throw new Error();', '  }', '  if (a) {', '    return 1;', '  }', '  return 3;', '}'];
  assert.deepStrictEqual(follow(before, after, { start: 4, end: 4 }), { start: 8, end: 8, lost: false });
});

test('follow marks a span whose lines changed as lost, and finds them again when they come back', () => {
  const before = ['a', 'b', 'c'];
  assert.deepStrictEqual(follow(before, ['a', 'B', 'c'], { start: 2, end: 2 }, ['b']), { start: 2, end: 2, lost: true });
  // An outdated thread follows the lines it is on now, and its own code when it reappears
  assert.deepStrictEqual(follow(['a', 'B', 'c'], ['x', 'a', 'B', 'c'], { start: 2, end: 2 }, ['b']), { start: 3, end: 3, lost: false });
  assert.deepStrictEqual(follow(['a', 'B', 'c'], ['a', 'b', 'c'], { start: 2, end: 2 }, ['b']), { start: 2, end: 2, lost: false });
});

test('stretch carries an entry past lines added around it, takes in lines added or changed inside it, and keeps its place when its lines are gone', () => {
  const before = ['a', 'b', 'c', 'd', 'e'];
  const span = { start: 3, end: 4 };
  assert.deepStrictEqual(stretch(before, ['x', 'y', 'a', 'b', 'c', 'd', 'e'], span), { start: 5, end: 6, lost: false, changed: false });
  // Lines added just outside it stay outside, the safe direction
  assert.deepStrictEqual(stretch(before, ['a', 'b', 'x', 'c', 'd', 'y', 'e'], span), { start: 4, end: 5, lost: false, changed: false });
  assert.deepStrictEqual(stretch(before, ['a', 'b', 'c', 'x', 'd', 'e'], span), { start: 3, end: 5, lost: false, changed: true });
  // A changed line at its edge stays in it, a removed one doesn't
  assert.deepStrictEqual(stretch(before, ['a', 'b', 'C', 'd', 'e'], span), { start: 3, end: 4, lost: false, changed: true });
  assert.deepStrictEqual(stretch(before, ['a', 'b', 'c', 'D', 'e'], span), { start: 3, end: 4, lost: false, changed: true });
  assert.deepStrictEqual(stretch(before, ['a', 'b', 'd', 'e'], span), { start: 3, end: 3, lost: false, changed: true });
  // Without any of its lines, it goes where they were, at most as long as it was
  assert.deepStrictEqual(stretch(before, ['a', 'b', 'X', 'Y', 'Z', 'e'], span), { start: 3, end: 4, lost: true, changed: true });
  assert.deepStrictEqual(stretch(before, ['a', 'b', 'e'], span), { start: 3, end: 3, lost: true, changed: true });
  assert.deepStrictEqual(stretch(before, ['x'], span), { start: 1, end: 1, lost: true, changed: true });
  // Lines past the end held no code to change
  assert.deepStrictEqual(stretch(before, ['x', ...before], { start: 7, end: 8 }), { start: 7, end: 8, lost: false, changed: false });
});

test('fileError points at where a review file stops being valid JSON', () => {
  const at = (text: string) => {
    try {
      parseReview(text);
    } catch (e) {
      const { line, column } = fileError(e as Error, text);
      return [line, column];
    }
  };
  assert.deepStrictEqual(at('{\n  "base": "main",\n  "threads": [\n  }\n}'), [4, 3]);
  assert.deepStrictEqual(at('{"base": "main",}'), [1, 17]);
  assert.deepStrictEqual(at('{"base": "a\nb"}'), [1, 12]);
  assert.deepStrictEqual(at('{"base": "main", "threads": ['), [1, 30]);
  assert.deepStrictEqual(fileError(new Error('missing "base"'), '{}'), { message: 'missing "base"' });
});

test('follow keeps a thread on its own code when one write changes several places', () => {
  const before = ['function f(a) {', '  if (a) {', '    return 1;', '  }', '  return 2;', '}', 'function g() {', '  if (x) {', '    return 3;', '  }', '}'];
  // The commented brace goes away with its if, and g changes too: the thread stays in f, outdated
  const after = ['function f(a) {', '  return a ? 1 : 2;', '}', 'function g() {', '  if (x) {', '    return 4;', '  }', '}'];
  assert.deepStrictEqual(follow(before, after, { start: 4, end: 4 }, ['  }']), { start: 2, end: 2, lost: true });
  // Imports added above and the commented line itself changed: outdated, where the line is now
  const code = ['import a', '', 'const x = 1;', 'use(x);', 'end()'];
  const changed = ['import a', 'import b', 'import c', '', 'const x = 1;', 'use(x, 2);', 'end()'];
  assert.deepStrictEqual(follow(code, changed, { start: 4, end: 4 }, ['use(x);']), { start: 6, end: 6, lost: true });
});

test('follow finds code that moved elsewhere in the file', () => {
  const before = ['a();', 'function x() {', '  return 1;', '}', 'b();'];
  const after = ['a();', 'b();', '', 'function x() {', '  return 1;', '}'];
  assert.deepStrictEqual(follow(before, after, { start: 3, end: 3 }, ['  return 1;']), { start: 5, end: 5, lost: false });
});

test('reviewMarkdown writes a review out with the lines its threads are on', () => {
  const data = parseReview(
    JSON.stringify({
      title: 'Add caching',
      description: 'Caches results.',
      base: 'main',
      target: 'feat',
      threads: [
        { id: 'a', file: 'src/a.ts', startLine: 3, endLine: 4, snippet: 'x()\ny()', resolved: true, comments: [{ author: REVIEWER, body: 'Why?' }, { author: 'agent', body: '```ts\nz()\n```\nFaster.' }] },
        { id: 'b', comments: [{ author: REVIEWER, body: 'Add tests.' }] },
      ],
    }),
  );
  assert.strictEqual(
    reviewMarkdown(data, (t) => (t.id === 'a' ? { start: 5, end: 6 } : undefined), { summary: 'Nothing reported yet', rows: [] }),
    [
      '# Add caching',
      '',
      'main ↔ feat',
      '',
      'Caches results.',
      '',
      '## `src/a.ts:5-6` · Resolved',
      '',
      '```ts',
      'x()',
      'y()',
      '```',
      '',
      '**You:**',
      '',
      'Why?',
      '',
      '**Agent:**',
      '',
      '```ts',
      'z()',
      '```',
      'Faster.',
      '',
      '## General comment · Awaiting agent',
      '',
      '**You:**',
      '',
      'Add tests.',
      '',
    ].join('\n'),
  );
});

test('reviewMarkdown lists the checks as the Checks card shows them, their agent text shown as written', () => {
  const data = parseReview(JSON.stringify({ title: 'T', base: 'main', target: null, threads: [], checks: [{ name: 'Tests', result: 'passed' }, { result: 'passed' }] }));
  const rows = [
    { name: 'Tests', command: 'npm test', status: 'Your run failed on this code · exit 1 · agent reported passed', note: '212 tests' },
    { name: 'E2E', command: 'npm run e2e', status: 'Not run here', note: 'Needs a *token* <b>[x](y)</b> \\n' },
    { name: '**Big** [win](https://x)', status: 'Not tried' },
    { name: 'Tick', command: 'echo `a``b`', status: 'Pending' },
    { name: 'Snap', command: 'npm run snap', status: 'Files changed during the run', changed: [{ label: 'a.snap' }, { label: 'b`.snap' }] },
  ];
  assert.strictEqual(
    reviewMarkdown(data, () => undefined, { summary: '1 failing · 1 not run · 3 other', rows }),
    [
      '# T',
      '',
      'main ↔ working tree',
      '',
      '## Checks · 1 failing · 1 not run · 3 other',
      '',
      '- **`Tests`** `npm test` · Your run failed on this code · exit 1 · agent reported passed',
      '  `212 tests`',
      '- **`E2E`** `npm run e2e` · Not run here',
      '  `Needs a *token* <b>[x](y)</b> \\n`',
      '- **`**Big** [win](https://x)`** · Not tried',
      '- **`Tick`** ``` echo `a``b` ``` · Pending',
      '- **`Snap`** `npm run snap` · Files changed during the run',
      '  `a.snap`, ``b`.snap``',
      "- 1 check in the review file can't be read",
      '',
    ].join('\n'),
  );
  // Without rows or unreadable entries there is no Checks section
  assert.doesNotMatch(reviewMarkdown({ ...data, unreadableChecks: 0 }, () => undefined, { summary: 'Nothing reported yet', rows: [] }), /Checks/);
});

test('reviewMarkdown puts the walkthrough after the description and before the checks, its agent text in code spans and blocks', () => {
  const walkthrough = {
    steps: [
      {
        id: 'cart',
        title: 'The cart @team #12',
        body: 'Uses `total()`:\n\n```ts\nx()\n```\nSee https://example.com',
        attention: 'Rounded once,\n\nafter tax',
        code: [{ file: 'src/cart.ts', startLine: 40, endLine: 96, note: 'applyDiscount() for @someone' }, 'src/pricing.ts:12', 'test/cart.test.ts', { file: 'x.ts', lines: '1-2' }],
      },
      { mechanical: true, code: ['src/money.ts'] },
      'not a step',
    ],
  };
  const data = parseReview(JSON.stringify({ title: 'T', description: 'D', base: 'main', target: null, threads: [], walkthrough, checks: [{ name: 'Tests', result: 'passed' }] }));
  const rows = [{ name: 'Tests', status: 'Reported passed by the agent' }];
  const uncovered = [
    { file: 'src/legacy/promo.ts', lines: [] },
    { file: 'src/api/checkout.ts', lines: [{ start: 140, end: 141 }, { start: 150, end: 150 }] },
  ];
  const placed = (data.walkthrough as Walkthrough).steps.map((s, i) => (i ? s : { ...s, code: [{ ...s.code[0], startLine: 42, endLine: 98 }, ...s.code.slice(1)] }));
  assert.strictEqual(
    reviewMarkdown(data, () => undefined, { summary: '1 reported', rows }, { steps: placed, uncovered }),
    [
      '# T',
      '',
      'main ↔ working tree',
      '',
      'D',
      '',
      '## Walkthrough · 2 steps',
      '',
      '### 1 · `The cart @team #12`',
      '',
      '````markdown',
      'Uses `total()`:',
      '',
      '```ts',
      'x()',
      '```',
      'See https://example.com',
      '````',
      '',
      'Look closely: `Rounded once, after tax`',
      '',
      // Entries where their code is now
      '- `src/cart.ts:42-98` · `applyDiscount() for @someone`',
      '- `src/pricing.ts:12`',
      '- `test/cart.test.ts`',
      "- 1 entry can't be read",
      '',
      // A step without a title goes by its number
      '### 2 · Mechanical',
      '',
      '- `src/money.ts`',
      '',
      "1 step in the review file can't be read",
      '',
      '### Not in the walkthrough',
      '',
      '- `src/legacy/promo.ts`',
      '- `src/api/checkout.ts:140-141`, `src/api/checkout.ts:150`',
      '',
      '## Checks · 1 reported',
      '',
      '- **`Tests`** · Reported passed by the agent',
      '',
    ].join('\n'),
  );
  // A review that isn't open gives its steps as written, and nothing about the changes
  const closed = reviewMarkdown(data, () => undefined, { summary: '', rows: [] });
  assert.match(closed, /`src\/cart\.ts:40-96`/);
  assert.doesNotMatch(closed, /Not in the walkthrough/);
  const unreadable = parseReview(JSON.stringify({ title: 'T', base: 'main', target: null, threads: [], walkthrough: [] }));
  assert.match(reviewMarkdown(unreadable, () => undefined, { summary: '', rows: [] }), /## Walkthrough\n\nThe walkthrough in the review file can't be read\./);
  // The empty walkthrough the prompt adds has no section
  const empty = parseReview(JSON.stringify({ title: 'T', base: 'main', target: null, threads: [], walkthrough: { steps: [] } }));
  assert.doesNotMatch(reviewMarkdown(empty, () => undefined, { summary: '', rows: [] }), /Walkthrough/);
  // Text that is only whitespace leaves no empty code span behind
  const blank = parseReview(JSON.stringify({ base: 'main', target: null, threads: [], walkthrough: { steps: [{ id: 's', title: ' ', attention: '  ', code: [{ file: 'a.ts', note: '  ' }] }] } }), { roots: ['/repo'] });
  const text = reviewMarkdown(blank, () => undefined, { summary: '', rows: [] });
  assert.match(text, /### 1\n\n- `a\.ts`\n/);
  assert.doesNotMatch(text, /``/);
});

test('commentKind reads a nit:, question: or blocking: prefix', () => {
  assert.deepStrictEqual(['nit: rename', 'Question: why?', ' blocking: leaks', 'nitpick', 'a nit: no'].map(commentKind), ['nit', 'question', 'blocking', undefined, undefined]);
});

test('suggestions reads the replacement code of suggestion blocks, also an empty one and one with Windows line breaks', () => {
  const body = 'Simpler:\n```suggestion\nconst x = 1;\nconst y = 2;\n```\nand drop this:\n````suggestion\n````\n```ts\nnot one\n```';
  assert.deepStrictEqual(suggestions(body), ['const x = 1;\nconst y = 2;', '']);
  assert.deepStrictEqual(suggestions('```suggestion\r\nx\r\n```'), ['x']);
  // Only the first block is shown as a suggested change, so the others stay in the text
  assert.strictEqual(withoutSuggestion(body), 'Simpler:\n\nand drop this:\n````suggestion\n````\n```ts\nnot one\n```');
});

test('agentPrompt puts the review path in the prompt', () => {
  assert.strictEqual(agentPrompt('Address ${path} now. (${path})', '/r/.prereview/x.json'), 'Address /r/.prereview/x.json now. (/r/.prereview/x.json)');
  assert.strictEqual(agentPrompt('Review this:', '/x.json'), 'Review this: /x.json');
});

test('agentPrompt refuses a review path with a control character, which a terminal would act on', () => {
  for (const c of ['\r', '\n', '\x1b', '\x7f', '\x9b']) assert.throws(() => agentPrompt('Address ${path}', `/r/.prereview/${c}echo hi${c}.json`), /control character/);
  assert.ok(hasControlCharacter('Address\tthis'));
  assert.ok(!hasControlCharacter('Address /r/.prereview/ünïcode ✓.json'));
});

test('unlinked breaks command links in text shown in a notification', () => {
  const text = unlinked('bad revision x[Open](command:workbench.action.reloadWindow)');
  assert.ok(!/\]\(command:/.test(text));
  assert.strictEqual(text.replace(/\u200b/g, ''), 'bad revision x[Open](command:workbench.action.reloadWindow)');
});

const walkthroughOf = (steps: unknown[], extra: object = {}) =>
  parseReview(JSON.stringify({ base: 'main', threads: [], walkthrough: { steps }, ...extra }), { roots: ['/repo'] }).walkthrough as Walkthrough;

test('parseReview reads a walkthrough in the documented forms, with line 0 as 1', () => {
  const [step] = walkthroughOf([
    {
      id: 'cart',
      title: 'The cart applies one code',
      body: 'How and why',
      attention: 'Rounding',
      mechanical: true,
      code: [
        'src/cart.ts',
        'src/pricing.ts:12',
        'src/pricing.ts:20-41',
        '/repo/src/abs.ts:3-4',
        'src/top.ts:0',
        { file: 'package.json', startLine: '24', note: 'Adds decimal.js' },
        { file: 'src/cart.ts', startLine: 40, endLine: 96, side: 'new' },
        { file: 'test/cart.test.ts' },
      ],
    },
  ]).steps;
  assert.deepStrictEqual([step.id, step.title, step.body, step.attention, step.mechanical, step.unreadable], ['cart', 'The cart applies one code', 'How and why', 'Rounding', true, undefined]);
  assert.deepStrictEqual(
    step.code.map((c) => [c.file, c.startLine, c.endLine, c.note]),
    [
      ['src/cart.ts', undefined, undefined, undefined],
      ['src/pricing.ts', 12, 12, undefined],
      ['src/pricing.ts', 20, 41, undefined],
      ['src/abs.ts', 3, 4, undefined],
      ['src/top.ts', 1, 1, undefined],
      ['package.json', 24, 24, 'Adds decimal.js'],
      ['src/cart.ts', 40, 96, undefined],
      ['test/cart.test.ts', undefined, undefined, undefined],
    ],
  );
});

test('walkthrough entries in another form are counted and never read as the whole file', () => {
  const walkthrough = walkthroughOf([
    {
      id: 'a',
      title: 'A',
      code: [
        { file: 'src/x.ts', startLine: '40-96' },
        { file: 'src/x.ts', lines: '40-96' },
        { file: 'src/x.ts', endLine: 9 },
        { file: 'src/x.ts', startLine: 9, endLine: 3 },
        { file: 'src/x.ts', startLine: 1, endLine: 0 },
        { file: 'src/x.ts', startLine: null },
        { file: 'src/x.ts:40-96' },
        'src/x.ts:6-0',
        'src/x.ts:L12',
        '../outside.ts',
        42,
        'src/ok.ts:1-2',
      ],
    },
    'not a step',
    { id: 'b', title: 7, body: ['x'], mechanical: 'yes', code: 'src/y.ts' },
  ]);
  const [a, b] = walkthrough.steps;
  assert.deepStrictEqual([walkthrough.unreadable, a.unreadable, a.code.map((c) => c.file)], [1, 11, ['src/ok.ts']]);
  // A malformed field drops only that field
  assert.deepStrictEqual([b.id, b.title, b.body, b.mechanical, b.code], ['b', 'Step 2', undefined, undefined, []]);
});

test('parseReview reads the flow and table a step draws, with the code of boxes and of cells that are only a reference', () => {
  const flow = {
    nodes: [
      { id: 'you', label: 'You' },
      { id: 'start', label: 'Start Review', code: 'src/controller.ts:713-720' },
      { id: 2, label: 'pickRepository()', code: { file: '/repo/src/controller.ts', startLine: 1063, endLine: '1076' } },
      { label: 'Reviews list', code: 'src/reviewsView.ts' },
    ],
    edges: [
      { from: 'you', to: 'start', label: 'clicks' },
      { from: 'start', to: 2 },
      { from: '2', to: 'Reviews list', label: '' },
    ],
  };
  const table = {
    columns: ['Setup', 'Before', 'After', 'Test'],
    rows: [
      ['Two folders', 'Only the first', 'Both', 'src/test/review.test.ts:668-700'],
      ['Git off', 1, true, null],
      ['Not only a reference', 'src/a.ts', 'src/a.ts:12 and more', ' src/b.ts:4 '],
    ],
  };
  const [step] = walkthroughOf([{ id: 'open', title: 'Opening a review', flow, table }]).steps;
  const ref = (file: string, startLine?: number, endLine?: number) => ({ file, startLine, endLine, note: undefined });
  assert.deepStrictEqual(step.flow, {
    nodes: [
      { id: 'you', label: 'You' },
      { id: 'start', label: 'Start Review', code: ref('src/controller.ts', 713, 720) },
      { id: '2', label: 'pickRepository()', code: ref('src/controller.ts', 1063, 1076) },
      { id: 'Reviews list', label: 'Reviews list', code: ref('src/reviewsView.ts') },
    ],
    edges: [
      { from: 'you', to: 'start', label: 'clicks' },
      { from: 'start', to: '2' },
      { from: '2', to: 'Reviews list' },
    ],
  });
  const read = step.table as Table;
  assert.deepStrictEqual(read.columns, table.columns);
  assert.deepStrictEqual(
    read.rows.map((r) => r.cells.map((c) => (c.code ? [c.text, c.code.file, c.code.startLine, c.code.endLine] : c.text))),
    [
      ['Two folders', 'Only the first', 'Both', ['src/test/review.test.ts:668-700', 'src/test/review.test.ts', 668, 700]],
      ['Git off', '1', 'true', ''],
      ['Not only a reference', 'src/a.ts', 'src/a.ts:12 and more', [' src/b.ts:4 ', 'src/b.ts', 4, 4]],
    ],
  );
  assert.strictEqual(read.unreadable, undefined);
  // Prereview never writes them
  const doc = new ReviewDocument(JSON.stringify({ base: 'main', threads: [], walkthrough: { steps: [{ id: 'open', title: 'T', flow, table }] } }));
  assert.deepStrictEqual(JSON.parse(doc.toString()).walkthrough.steps[0], { id: 'open', title: 'T', flow, table });
});

test('a flow marks the boxes and arrows only the code after or before the change has', () => {
  const flow = {
    nodes: [
      { id: 'start', code: 'src/controller.ts:713-720' },
      { id: 'pick', code: 'src/controller.ts:1063-1076', added: true },
      { id: 'first', code: 'src/controller.ts:700-705', removed: true },
      { id: 'list', added: 'yes' },
    ],
    edges: [
      { from: 'start', to: 'pick', added: true },
      { from: 'start', to: 'first', label: 'path', removed: true },
      { from: 'pick', to: 'list', removed: 1 },
    ],
  };
  const read = walkthroughOf([{ id: 'open', flow }]).steps[0].flow as Flow;
  assert.deepStrictEqual(
    read.nodes.map((n) => [n.id, n.change]),
    [
      ['start', undefined],
      ['pick', 'added'],
      ['first', 'removed'],
      ['list', undefined],
    ],
  );
  assert.deepStrictEqual(read.edges, [
    { from: 'start', to: 'pick', change: 'added' },
    { from: 'start', to: 'first', label: 'path', change: 'removed' },
    { from: 'pick', to: 'list' },
  ]);
  assert.strictEqual(read.unreadable, undefined);
});

test('a flow or table in another form is unreadable, and the parts of one that cannot be read are counted', () => {
  const [a, b, c, d] = walkthroughOf([
    {
      id: 'a',
      flow: {
        nodes: [{ id: 'a' }, { id: 'a', label: 'Again' }, { label: '  ' }, 'box', { id: 'b', code: 'src/x.ts:L12' }, { id: 'c', code: { file: 'src/x.ts', lines: '1-2' } }],
        edges: [{ from: 'a', to: 'b' }, { from: 'a', to: 'gone' }, ['a', 'b'], { from: 'b' }],
      },
      table: { rows: [['x', { text: 'y' }, ['z']], 'row', []] },
    },
    { id: 'b', flow: { edges: [] }, table: [['x']] },
    { id: 'c', flow: ['a'], table: { columns: 'Setup', rows: [] } },
    { id: 'd', flow: null, table: null },
  ]).steps;
  const flow = a.flow as Flow;
  // A box with the id of another, two without a name, the code of two boxes, which stay, and three arrows
  assert.deepStrictEqual(
    [flow.nodes.map((n) => [n.id, n.label, n.code]), flow.edges, flow.unreadable],
    [
      [
        ['a', 'a', undefined],
        ['b', 'b', undefined],
        ['c', 'c', undefined],
      ],
      [{ from: 'a', to: 'b' }],
      8,
    ],
  );
  const table = a.table as Table;
  assert.deepStrictEqual([table.columns, table.rows.map((r) => r.cells.map((cell) => cell.text)), table.unreadable], [[], [['x', '', ''], []], 3]);
  assert.deepStrictEqual([b.flow, b.table, c.flow, c.table], ['unreadable', 'unreadable', 'unreadable', 'unreadable']);
  assert.deepStrictEqual(['flow' in d, 'table' in d], [false, false]);
});

test('a table row can judge its case, name the test that pins it and explain it', () => {
  const table = {
    columns: ['Setup', 'After'],
    rows: [
      { cells: ['Two folders', 'Both'], verdict: 'better', test: 'src/test/smoke.ts:97-136', note: 'A new smoke test opens **two**.' },
      { cells: ['Git off', 'Nothing'], verdict: 'worse', test: null },
      ['A list', 'is a row'],
      { cells: ['Not judged'], note: ' ' },
      { cells: ['Judged in another form'], verdict: 'fine', test: 'src/x.ts:L1' },
      { cells: 'x' },
      { verdict: 'same' },
    ],
  };
  const read = walkthroughOf([{ id: 't', title: 'T', table }]).steps[0].table as Table;
  assert.deepStrictEqual(
    read.rows.map((r) => [r.cells.map((c) => c.text), r.verdict, r.test && [r.test.file, r.test.startLine, r.test.endLine], r.note]),
    [
      [['Two folders', 'Both'], 'better', ['src/test/smoke.ts', 97, 136], 'A new smoke test opens **two**.'],
      [['Git off', 'Nothing'], 'worse', undefined, undefined],
      [['A list', 'is a row'], undefined, undefined, undefined],
      [['Not judged'], undefined, undefined, undefined],
      [['Judged in another form'], undefined, undefined, undefined],
    ],
  );
  // A verdict and a test in another form, and two rows without cells
  assert.strictEqual(read.unreadable, 4);
});

test('an entry can have the values a test run held at its code, and its step the test that recorded them', () => {
  const [step] = walkthroughOf([
    {
      id: 'cart',
      title: 'T',
      recorded: 'test/cart.test.ts:11',
      code: [
        { file: 'src/cart.ts', startLine: 4, endLine: 9, values: { subtotal: '10.005', discount: { percent: 10 }, total: 9, code: null } },
        { file: 'src/cart.ts', values: { total: '9' } },
        { file: 'src/pricing.ts', startLine: 7, values: 'total: 9' },
        { file: 'src/pricing.ts', lines: '7-8', values: {} },
      ],
    },
  ]).steps;
  assert.deepStrictEqual(
    step.code.map((c) => [c.file, c.startLine, c.values]),
    [
      ['src/cart.ts', 4, { subtotal: '10.005', discount: '{"percent":10}', total: '9', code: 'null' }],
      ['src/cart.ts', undefined, { total: '9' }],
      ['src/pricing.ts', 7, undefined],
    ],
  );
  assert.deepStrictEqual([step.recorded?.file, step.recorded?.startLine, step.unreadable], ['test/cart.test.ts', 11, 1]);
  const [other] = walkthroughOf([{ id: 'a', title: 'A', recorded: 'test/cart.test.ts:L11', code: [] }]).steps;
  assert.strictEqual('recorded' in other, false);
});

test('a question for the agent to answer in the walkthrough is a thread with explain, and its answer a step that answers it', () => {
  const doc = new ReviewDocument(JSON.stringify({ base: 'main', threads: [], walkthrough: { steps: [{ id: 'cart', title: 'Cart', code: [] }] } }));
  const id = doc.addThread({ step: 'cart', explain: true }, { id: 'c', author: REVIEWER, body: 'What if the code expired?' });
  doc.addThread({ step: 'cart' }, { id: 'd', author: REVIEWER, body: 'Nit' });
  const raw = JSON.parse(doc.toString());
  assert.deepStrictEqual(
    raw.threads.map((t: any) => [t.step, t.explain]),
    [
      ['cart', true],
      ['cart', undefined],
    ],
  );
  raw.threads.push({ id: 'odd', explain: 'yes', comments: [{ body: 'Hm' }] });
  raw.walkthrough.steps.push({ id: 'expired', title: 'An expired code', answers: id, code: [] }, { id: 'other', title: 'Other', answers: 3, code: [] });
  const data = parseReview(JSON.stringify(raw));
  assert.deepStrictEqual(
    data.threads.map((t) => t.explain),
    [true, undefined, undefined],
  );
  assert.deepStrictEqual(
    (data.walkthrough as Walkthrough).steps.map((s) => s.answers),
    [undefined, id, undefined],
  );
});

test('the walkthrough can leave decisions to the reviewer, and a thread with decision holds the option chosen', () => {
  const decisions = [
    { id: 'git-off', title: 'Show nothing with Git off?', body: 'It used to work.', code: 'src/controller.ts:213', options: ['Keep', 'Fall back'] },
    { title: 'Wait for Source Control', options: ['Keep waiting', ' ', 3], code: 'src/controller.ts:L714' },
    { id: 'git-off', title: 'Again', options: ['Keep'] },
    { id: 'none', title: 'No options', options: [] },
    'decide',
  ];
  const withDecisions = (list: unknown) => parseReview(JSON.stringify({ base: 'main', threads: [], walkthrough: { steps: [], decisions: list } }), { roots: ['/repo'] }).walkthrough as Walkthrough;
  const w = withDecisions(decisions);
  assert.deepStrictEqual(
    w.decisions?.map((d) => [d.id, d.title, d.body, d.code && [d.code.file, d.code.startLine], d.options]),
    [
      ['git-off', 'Show nothing with Git off?', 'It used to work.', ['src/controller.ts', 213], ['Keep', 'Fall back']],
      ['Wait for Source Control', 'Wait for Source Control', undefined, undefined, ['Keep waiting']],
    ],
  );
  assert.strictEqual(w.unreadableDecisions, 3);
  assert.deepStrictEqual([withDecisions('decide').unreadableDecisions, 'decisions' in walkthroughOf([])], [1, false]);
  const doc = new ReviewDocument(JSON.stringify({ base: 'main', threads: [], walkthrough: { steps: [], decisions } }));
  doc.addThread({ file: 'src/controller.ts', startLine: 213, endLine: 213, decision: 'git-off' }, { id: 'c', author: REVIEWER, body: 'Fall back' });
  assert.deepStrictEqual(
    parseReview(doc.toString()).threads.map((t) => [t.file, t.decision]),
    [['src/controller.ts', 'git-off']],
  );
});

test('parseReview reads the sequence a step draws, and the cases that go through a flow or sequence', () => {
  const sequence = {
    participants: [{ id: 'vscode', label: 'VS Code' }, { id: 'ext', label: 'activate()', code: 'src/extension.ts:3-9' }, { label: 'Source Control' }],
    messages: [
      { from: 'vscode', to: 'ext', label: 'activates', code: 'src/extension.ts:3' },
      { from: 'Source Control', to: 'ext', label: 'first scan done', event: true },
      { from: 'ext', to: 'ext', event: 'yes' },
    ],
    cases: [{ label: 'Started during the scan', messages: [1, '2', 3] }],
  };
  const flow = { nodes: [{ id: 'a' }, { id: 'b' }], edges: [{ from: 'a', to: 'b' }], cases: [{ label: 'Only a', nodes: ['a'] }] };
  const [step] = walkthroughOf([{ id: 'start', sequence, flow }]).steps;
  const ref = (file: string, startLine?: number, endLine?: number) => ({ file, startLine, endLine, note: undefined });
  assert.deepStrictEqual(step.sequence, {
    participants: [
      { id: 'vscode', label: 'VS Code' },
      { id: 'ext', label: 'activate()', code: ref('src/extension.ts', 3, 9) },
      { id: 'Source Control', label: 'Source Control' },
    ],
    messages: [
      { from: 'vscode', to: 'ext', label: 'activates', code: ref('src/extension.ts', 3, 3) },
      { from: 'Source Control', to: 'ext', label: 'first scan done', event: true },
      { from: 'ext', to: 'ext' },
    ],
    cases: [{ label: 'Started during the scan', messages: [1, 2, 3] }],
  });
  assert.deepStrictEqual((step.flow as Flow).cases, [{ label: 'Only a', nodes: ['a'] }]);
  // A message to a participant that isn't there and the code of one, which stays; a case without a label, one that
  // isn't an object, and the messages of a case that aren't there, such as the one skipped, which drops the case once
  // it has none. A case numbers the messages as the agent wrote them.
  const [bad] = walkthroughOf([
    {
      id: 'x',
      sequence: {
        participants: [{ id: 'a' }],
        messages: [{ from: 'a', to: 'b' }, { from: 'a', to: 'a', code: 'x.ts:L1' }],
        cases: [{ label: 'Gone', messages: [1, 5, 0] }, { label: 'Second', messages: [2] }, { messages: [1] }, 'case'],
      },
      flow: { nodes: [{ id: 'a' }], cases: { label: 'x' } },
    },
  ]).steps;
  assert.deepStrictEqual(bad.sequence, { participants: [{ id: 'a', label: 'a' }], messages: [{ from: 'a', to: 'a' }], cases: [{ label: 'Second', messages: [1] }], unreadable: 7 });
  assert.deepStrictEqual(bad.flow, { nodes: [{ id: 'a', label: 'a' }], edges: [], unreadable: 1 });
  const [none, wrong] = walkthroughOf([
    { id: 'n', sequence: null },
    { id: 'w', sequence: { messages: [] } },
  ]).steps;
  assert.deepStrictEqual(['sequence' in none, wrong.sequence], [false, 'unreadable']);
});

test('parseReview reads numeric and duplicate step ids, fills in missing ones, and reads `step` on threads', () => {
  const data = parseReview(
    JSON.stringify({
      base: 'main',
      threads: [
        { id: 't1', step: 'cart', comments: [{ body: 'x' }] },
        { id: 't2', step: 2, comments: [{ body: 'y' }] },
        { id: 't3', comments: [{ body: 'z' }] },
      ],
      walkthrough: { steps: [{ id: 1, title: 'One' }, { id: 1, title: 'Again' }, { title: 'No id' }, { title: 'No id' }, { id: 'a' }, { id: 'a-5' }, { id: 'a' }, { id: 'x' }, { id: 'x' }, { id: 'x-9' }] },
    }),
  );
  const ids = (data.walkthrough as Walkthrough).steps.map((s) => s.id);
  assert.deepStrictEqual(ids.slice(0, 2), ['1', '1-1']);
  assert.match(ids[2], /^[0-9a-f]{8}$/);
  // A suffix never takes an id the agent wrote for a later step
  assert.deepStrictEqual(ids.slice(4), ['a', 'a-5', 'a-6', 'x', 'x-8', 'x-9']);
  assert.strictEqual(new Set(ids).size, 10);
  assert.deepStrictEqual(data.threads.map((t) => t.step), ['cart', '2', undefined]);
});

test('a walkthrough that is not an object of steps is unreadable and written back as it was', () => {
  for (const walkthrough of [[{ id: 'a' }], { steps: 'a' }, null, 'steps']) {
    const doc = new ReviewDocument(JSON.stringify({ agentInstructions: WALKTHROUGH_AGENT_INSTRUCTIONS, base: 'main', threads: [], walkthrough }));
    assert.strictEqual(doc.data.walkthrough, 'unreadable');
    assert.deepStrictEqual(JSON.parse(doc.toString()).walkthrough, walkthrough);
  }
});

test('ReviewDocument writes the walkthrough after threads, with ids filled in, and its instructions only with the key', () => {
  const steps = [{ title: 'One', code: ['a.ts'], extra: 1 }, { id: 'two', title: 'Two' }];
  const doc = new ReviewDocument(JSON.stringify({ checks: [], walkthrough: { steps, kept: true }, base: 'main', threads: [] }));
  const written = JSON.parse(doc.toString());
  assert.deepStrictEqual(Object.keys(written), ['agentInstructions', 'title', 'description', 'base', 'target', 'threads', 'walkthrough', 'checks']);
  assert.deepStrictEqual(written.agentInstructions, WALKTHROUGH_AGENT_INSTRUCTIONS);
  assert.deepStrictEqual(written.walkthrough, { steps: [{ id: (doc.data.walkthrough as Walkthrough).steps[0].id, title: 'One', code: ['a.ts'], extra: 1 }, steps[1]], kept: true });
  assert.strictEqual(new ReviewDocument(JSON.stringify({ base: 'main', threads: [] })).toString().includes('walkthrough'), false);
});

test('ReviewDocument writes an entry on new lines in the form the agent gave, past entries it cannot read', () => {
  const code = ['a.ts:L3', 'a.ts:9-11', 'a.ts:9-9', 'a.ts:25', 'a.ts:30', { file: 'a.ts', startLine: '19', note: 'n' }, { file: 'a.ts', startLine: 19, endLine: 21 }];
  const doc = new ReviewDocument(JSON.stringify({ base: 'main', threads: [], walkthrough: { steps: [{ id: 's', title: 'S', code }] } }));
  const moved = [
    { start: 12, end: 14 },
    { start: 10, end: 10 },
    { start: 26, end: 26 },
    { start: 31, end: 33 },
    { start: 20, end: 20 },
    { start: 22, end: 22 },
  ];
  moved.forEach((lines, k) => doc.setEntryLines('s', k, lines));
  assert.deepStrictEqual(JSON.parse(doc.toString()).walkthrough.steps[0].code, [
    'a.ts:L3',
    'a.ts:12-14',
    'a.ts:10-10',
    'a.ts:26',
    'a.ts:31-33',
    { file: 'a.ts', startLine: 20, note: 'n' },
    { file: 'a.ts', startLine: 22, endLine: 22 },
  ]);
  // The instructions say when Prereview updates them
  assert.match(WALKTHROUGH_AGENT_INSTRUCTIONS.join('\n'), /their line numbers included \(Prereview updates them only when the review is handed to you\)/);
});

test('the empty walkthrough is added only on request, and only to a file without one', () => {
  assert.strictEqual('walkthrough' in JSON.parse(serializeReview(parseReview(JSON.stringify({ base: 'main' })))), false);
  const doc = new ReviewDocument(JSON.stringify({ base: 'main', threads: [] }));
  doc.addWalkthrough();
  const written = JSON.parse(doc.toString());
  assert.deepStrictEqual([written.walkthrough, written.agentInstructions], [{ steps: [] }, WALKTHROUGH_AGENT_INSTRUCTIONS]);
  const existing = new ReviewDocument(JSON.stringify({ base: 'main', threads: [], walkthrough: { steps: [{ id: 'a', title: 'A' }] } }));
  existing.addWalkthrough();
  assert.deepStrictEqual(JSON.parse(existing.toString()).walkthrough, { steps: [{ id: 'a', title: 'A' }] });
});

test('a plan is a draft unless the file says it is approved, and is written after the target with the plan instructions', () => {
  const phase = (plan: unknown) => parseReview(JSON.stringify({ base: 'main', threads: [], plan })).plan;
  assert.deepStrictEqual([phase('draft'), phase('approved'), phase('Approved'), phase(true), parseReview(JSON.stringify({ base: 'main' })).plan], ['draft', 'approved', 'draft', 'draft', undefined]);
  const doc = new ReviewDocument(JSON.stringify({ threads: [], base: 'main', walkthrough: { steps: [{ id: 'a', title: 'A' }] }, notes: 1 }));
  doc.addPlan();
  const written = JSON.parse(doc.toString());
  assert.deepStrictEqual(Object.keys(written), ['agentInstructions', 'title', 'description', 'base', 'target', 'plan', 'threads', 'walkthrough', 'notes']);
  assert.deepStrictEqual([written.plan, written.agentInstructions, written.walkthrough], ['draft', PLAN_AGENT_INSTRUCTIONS, { steps: [{ id: 'a', title: 'A' }] }]);
  // Asking for a plan again keeps the phase, and setting it changes only the phase
  doc.setPlan('approved');
  doc.addPlan();
  assert.strictEqual(JSON.parse(doc.toString()).plan, 'approved');
  const empty = new ReviewDocument(JSON.stringify({ base: 'main', threads: [] }));
  empty.addPlan();
  assert.deepStrictEqual(JSON.parse(empty.toString()).walkthrough, { steps: [] });
  // The plan's instructions come before the walkthrough's, which they build on
  const from = (instructions: string[], first: string) => instructions.slice(instructions.indexOf(first));
  assert.deepStrictEqual(from(PLAN_AGENT_INSTRUCTIONS, PLAN_INSTRUCTIONS[0]), [...PLAN_INSTRUCTIONS, ...from(WALKTHROUGH_AGENT_INSTRUCTIONS, WALKTHROUGH_INSTRUCTIONS[0])]);
});

test("the instructions are written in lines that agents' tools read whole", () => {
  for (const file of [{}, { walkthrough: { steps: [] } }, { plan: 'draft', walkthrough: { steps: [] } }]) {
    const text = new ReviewDocument(JSON.stringify({ base: 'main', threads: [], ...file })).toString();
    assert.ok(text.length > 4000 && Math.max(...text.split('\n').map((l) => l.length)) < 1500);
  }
});

test('reviewMarkdown shows a plan with its phase, and how its steps hold to the plan approved in the window', () => {
  const data = parseReview(
    JSON.stringify({ title: 'T', base: 'main', target: null, plan: 'approved', threads: [], walkthrough: { steps: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C' }] } }),
  );
  const placed = { steps: (data.walkthrough as Walkthrough).steps, uncovered: [], plan: { notBuilt: ['a'], changed: ['b'], added: ['c'], dropped: ['Docs', ''] } };
  assert.match(
    reviewMarkdown(data, () => undefined, { summary: '', rows: [] }, placed),
    /## Plan · 3 steps · Approved\n\n### 1 · `A` · Not built\n\n### 2 · `B` · Changed since approved\n\n### 3 · `C` · Not in the approved plan\n\n### Dropped from the plan\n\n- `Docs`\n- Untitled step\n/,
  );
  // A draft, and a plan approved in no window open, show the phase alone
  const draft = parseReview(JSON.stringify({ base: 'main', target: null, plan: 'draft', threads: [], walkthrough: { steps: [{ id: 'a', title: 'A' }] } }));
  assert.match(reviewMarkdown(draft, () => undefined, { summary: '', rows: [] }), /## Plan · 1 step · Draft\n\n### 1 · `A`\n/);
});

test('a file needs writing again when its instructions are not the ones for it, or a step id was filled in', () => {
  const rewrite = (file: object) => !!parseReview(JSON.stringify({ base: 'main', threads: [], ...file })).rewrite;
  assert.deepStrictEqual(
    [
      rewrite({ agentInstructions: AGENT_INSTRUCTIONS }),
      rewrite({ agentInstructions: 'old' }),
      rewrite({ agentInstructions: AGENT_INSTRUCTIONS.filter((l) => !CHECKS_INSTRUCTIONS.includes(l)) }),
      rewrite({ agentInstructions: AGENT_INSTRUCTIONS, walkthrough: { steps: [] } }),
      rewrite({ agentInstructions: WALKTHROUGH_AGENT_INSTRUCTIONS, walkthrough: { steps: [{ id: 'a' }, { id: 3 }] } }),
      rewrite({ agentInstructions: WALKTHROUGH_AGENT_INSTRUCTIONS, walkthrough: { steps: [{ title: 'No id' }] } }),
      rewrite({ agentInstructions: WALKTHROUGH_AGENT_INSTRUCTIONS }),
      rewrite({ agentInstructions: WALKTHROUGH_AGENT_INSTRUCTIONS, plan: 'draft', walkthrough: { steps: [] } }),
      rewrite({ agentInstructions: PLAN_AGENT_INSTRUCTIONS, plan: 'draft', walkthrough: { steps: [] } }),
    ],
    [false, true, true, true, false, true, true, true, false],
  );
});

test('parseReview reads checks under the names agents use, and counts the entries it cannot read', () => {
  const checks = [
    { name: 'Types', command: 'npm run typecheck', result: 'passed', ranAt: '2026-11-30T10:41:52Z' },
    { command: 'npm test', status: 'FAIL', reason: '2 failing' },
    { description: 'Checkout in the browser', result: 'skipped', note: 'npm run dev' },
    { name: 'E2E', command: 'npm run e2e', result: 'not-run' },
    // A manual entry named like a command is another check than the command
    { name: 'npm test', result: 'ok' },
    { name: 'Odd', command: 'a\nb', result: 'Not Run' },
    ...['a\u2028b', 'a\u009bb', 'echo ${HOME}'].map((command) => ({ command, result: 'pass' })),
    { result: 'passed' },
    { name: 'No result', result: 'flaky' },
    { name: 'Again', command: 'npm test', result: 'passed' },
    { name: 'Wrong type', command: ['npm', 'test'], result: 'passed' },
    { name: 'Tried the UI', command: null, result: 'passed' },
    { name: 'In sub', command: 'pytest', result: 'passed', cwd: 'sub', env: { CI: '1' } },
    'npm test',
  ];
  const data = parseReview(JSON.stringify({ base: 'main', threads: [], checks }));
  assert.deepStrictEqual(data.checks, [
    { name: 'Types', command: 'npm run typecheck', result: 'passed', note: undefined, ranAt: '2026-11-30T10:41:52Z' },
    { name: 'npm test', command: 'npm test', result: 'failed', note: '2 failing', ranAt: undefined },
    { name: 'Checkout in the browser', command: undefined, result: 'not run', note: 'npm run dev', ranAt: undefined },
    { name: 'E2E', command: 'npm run e2e', result: 'not run', note: undefined, ranAt: undefined },
    { name: 'npm test', command: undefined, result: 'passed', note: undefined, ranAt: undefined },
    { name: 'Odd', command: 'a\nb', result: 'not run', note: undefined, ranAt: undefined },
    ...['a\u2028b', 'a\u009bb', 'echo ${HOME}'].map((command) => ({ name: command, command, result: 'passed', note: undefined, ranAt: undefined })),
    { name: 'Tried the UI', command: undefined, result: 'passed', note: undefined, ranAt: undefined },
    // Prereview wouldn't apply these keys, so it won't run the command
    { name: 'In sub', command: 'pytest', result: 'passed', note: undefined, ranAt: undefined, unapplied: ['cwd', 'env'] },
  ]);
  assert.strictEqual(data.unreadableChecks, 5);
  assert.strictEqual(parseReview(JSON.stringify({ base: 'main', checks: { tests: 'passed' } })).unreadableChecks, 1);
  // Only the agent writes them: Prereview's writes keep them as they are
  const doc = new ReviewDocument(JSON.stringify({ base: 'main', threads: [], checks }));
  doc.addThread({}, { id: 'c', author: REVIEWER, body: 'Hi' });
  assert.deepStrictEqual(JSON.parse(doc.toString()).checks, checks);
});

test('a check can name the lcov file it writes, inside the checkout', () => {
  const check = (coverage: unknown) => ({ name: String(coverage), command: `test ${String(coverage)}`, result: 'passed', coverage });
  const data = parseReview(JSON.stringify({ base: 'main', checks: ['coverage/lcov.info', './out/../lcov.info', '/tmp/lcov.info', '../lcov.info', ' ', 3].map(check) }));
  assert.deepStrictEqual(
    data.checks?.map((c) => c.coverage),
    ['coverage/lcov.info', 'lcov.info', undefined, undefined, undefined, undefined],
  );
  assert.strictEqual(data.unreadableChecks, undefined);
  assert.ok(!('coverage' in data.checks![2]));
});
