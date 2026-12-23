import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { test } from 'node:test';
import { AGENT_PROMPT, REVIEW_AGENT_PROMPT } from '../model';

const root = path.join(__dirname, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const source = fs
  .readdirSync(path.join(root, 'src'))
  .filter((name) => name.endsWith('.ts'))
  .map((name) => fs.readFileSync(path.join(root, 'src', name), 'utf8'))
  .join('\n');
const declared = new Set<string>(pkg.contributes.commands.map((c: { command: string }) => c.command));
const menuItems: { command: string; when?: string }[] = Object.values(pkg.contributes.menus).flat() as any;
const builtIn = new Set(['editor.action.insertSnippet', 'vscode.openFolder', 'workbench.view.scm']);

test('every command the manifest uses is declared, and every declared command is registered', () => {
  const registered = new Set([...source.matchAll(/(?:command|submit)\('(prereview\.\w+)'/g)].map((m) => m[1]));
  assert.deepStrictEqual([...declared].filter((c) => !registered.has(c)), []);
  assert.deepStrictEqual([...registered].filter((c) => !declared.has(c)), []);
  const links = pkg.contributes.viewsWelcome.flatMap((w: { contents: string }) => [...w.contents.matchAll(/\(command:([\w.]+)\)/g)].map((m) => m[1]));
  const used = [...menuItems.map((m) => m.command), ...pkg.contributes.keybindings.map((k: { command: string }) => k.command), ...links];
  assert.deepStrictEqual(used.filter((c) => !declared.has(c) && !builtIn.has(c)), []);
});

test('every Prereview context key a when clause reads is set by the extension', () => {
  const whens = [...menuItems, ...pkg.contributes.keybindings, ...pkg.contributes.viewsWelcome].map((m) => m.when ?? '');
  const views = new Set(Object.values(pkg.contributes.views).flat().map((v: any) => v.id));
  const keys = new Set(whens.flatMap((w) => [...w.matchAll(/\bprereview\.\w+/g)].map((m) => m[0])).filter((k) => !views.has(k)));
  const set = new Set([...source.matchAll(/setContext'?[,(]\s*'(prereview\.\w+)'/g)].map((m) => m[1]));
  assert.ok(set.size > 5, 'found where context keys are set');
  assert.deepStrictEqual([...keys].filter((k) => !set.has(k)), []);
});

test('the prompt settings default to the prompts the extension falls back to', () => {
  const settings = pkg.contributes.configuration.properties;
  assert.deepStrictEqual([settings['prereview.agentPrompt'].default, settings['prereview.reviewAgentPrompt'].default], [AGENT_PROMPT, REVIEW_AGENT_PROMPT]);
});

test('the task type checks run as is declared, with the properties that tell two checks apart', () => {
  const definition = pkg.contributes.taskDefinitions.find((d: { type: string }) => d.type === 'prereview');
  assert.deepStrictEqual(definition.required, ['review', 'command']);
  assert.deepStrictEqual([definition.properties.review.type, definition.properties.command.type], ['string', 'string']);
  assert.ok(source.includes('{ type: TASK_TYPE, review: filePath, command }') && source.includes("const TASK_TYPE = 'prereview'"));
});

test("Next and Previous Stop show only on the current stop's note, as they move from the current stop", () => {
  const notes = pkg.contributes.menus['comments/commentThread/title'].filter((m: { command: string }) => ['prereview.nextStop', 'prereview.previousStop'].includes(m.command));
  assert.deepStrictEqual(notes.map((m: { when: string }) => m.when), Array(2).fill('commentController == prereview-walkthrough && commentThread == current'));
});
