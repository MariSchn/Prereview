import * as assert from 'assert';
import { test } from 'node:test';
import { TreeNode, buildTree, flatten, orderFiles } from '../fileTree';

const names = (nodes: TreeNode<{ path: string }>[]): unknown[] =>
  nodes.map((n) => (n.kind === 'file' ? n.file.path : { [n.name]: names(n.children) }));

test('buildTree nests folders, compacts single-folder chains and lists folders first', () => {
  const tree = buildTree([{ path: 'z.md' }, { path: 'src/a/b/x.ts' }, { path: 'src/a/b/y.ts' }, { path: 'src/c.ts' }, { path: 'docs/guide/intro.md' }]);
  assert.deepStrictEqual(names(tree), [
    { 'docs/guide': ['docs/guide/intro.md'] },
    { src: [{ 'a/b': ['src/a/b/x.ts', 'src/a/b/y.ts'] }, 'src/c.ts'] },
    'z.md',
  ]);
  assert.deepStrictEqual(
    flatten(tree).map((f) => f.path),
    ['docs/guide/intro.md', 'src/a/b/x.ts', 'src/a/b/y.ts', 'src/c.ts', 'z.md'],
  );
});

test('orderFiles puts generated files last, and files by rank first, keeping tree order within a rank', () => {
  const files = [{ path: 'z.ts' }, { path: 'yarn.lock', generated: true }, { path: 'src/b.ts' }, { path: 'src/a.ts' }, { path: 'c.ts' }];
  assert.deepStrictEqual(orderFiles(files).map((f) => f.path), ['src/a.ts', 'src/b.ts', 'c.ts', 'z.ts', 'yarn.lock']);
  const rank = (f: { path: string; generated?: boolean }) => (f.generated ? 3 : f.path === 'z.ts' ? 0 : f.path === 'c.ts' ? 2 : 1);
  assert.deepStrictEqual(orderFiles(files, rank).map((f) => f.path), ['z.ts', 'src/a.ts', 'src/b.ts', 'c.ts', 'yarn.lock']);
});
