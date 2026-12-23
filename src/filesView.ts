import * as path from 'path';
import * as vscode from 'vscode';
import { FileNode, FolderNode, TreeNode, buildTree, flatten } from './fileTree';
import { ChangedFile, REPOSITORY, Status } from './git';
import { Review } from './review';
import { FileInSteps, filesInSteps, stepFiles, uncoveredChanges } from './walkthrough';

export const DECORATION_SCHEME = 'prereview-file';

const STATUS: Record<Status, [label: string, color: string]> = {
  A: ['Added', 'gitDecoration.addedResourceForeground'],
  M: ['Modified', 'gitDecoration.modifiedResourceForeground'],
  D: ['Deleted', 'gitDecoration.deletedResourceForeground'],
  R: ['Renamed', 'gitDecoration.renamedResourceForeground'],
};

export type FileItem = FileNode<ChangedFile>;

const GENERATED = 'Generated and lock files';

// How Changed Files groups the files: in their folders, or under the walkthrough's steps
export type Grouping = 'folder' | 'step';

// A group at the top of the tree that isn't a folder: a step, the changes no step claims, or lock and generated files
interface Group {
  // For a group whose files can be in other groups too, its id, which goes in front of theirs
  id?: string;
  // The step's id, null for the changes no step claims
  step?: string | null;
  icon: string;
  tooltip: string;
  collapsed?: boolean;
}

export class FilesView implements vscode.TreeDataProvider<TreeNode<ChangedFile>>, vscode.FileDecorationProvider {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private roots: TreeNode<ChangedFile>[] = [];
  private parents = new Map<TreeNode<ChangedFile>, TreeNode<ChangedFile>>();
  private groups = new Map<TreeNode<ChangedFile>, Group>();
  private ids = new Map<TreeNode<ChangedFile>, string>();
  // Each file's nodes: grouped by step, a file is under every step naming it
  private nodes = new Map<string, FileItem[]>();
  private inSteps = new Map<string, FileInSteps>();
  review?: Review;
  hideViewed = false;
  grouping: Grouping = 'folder';
  // Whether the walkthrough tour is on: the current step's notes show, V goes to the next stop on its current one, and a
  // click on a file leaves it
  touring = false;

  // What the tree shows, so a refresh that changes nothing on screen isn't sent to VS Code
  private shown?: string;

  // Builds the tree again, and has VS Code show it if anything on it changed
  refresh(): void {
    const review = this.review;
    const files = review ? review.files.filter((f) => !this.hideViewed || review.viewState(f) !== 'viewed') : [];
    const generated = files.filter((f) => f.generated);
    const covered = review?.progress.coverage();
    const list = review?.progress.placedSteps() ?? [];
    const inSteps = review ? filesInSteps(list, review.files, covered) : new Map<string, FileInSteps>();
    const groups = new Map<TreeNode<ChangedFile>, Group>();
    const group = (name: string, children: TreeNode<ChangedFile>[], info: Group): FolderNode<ChangedFile> => {
      const node: FolderNode<ChangedFile> = { kind: 'folder', name, path: info.id ?? name, children };
      groups.set(node, info);
      return node;
    };
    let roots: TreeNode<ChangedFile>[];
    if (this.grouping === 'step' && list.length) {
      const steps = list.flatMap((step, i) => {
        const own = stepFiles(step, files);
        const name = `Step ${i + 1}${step.untitled ? '' : ` · ${step.title}`}`;
        return own.length ? [group(name, buildTree(own), { id: `step:${JSON.stringify(step.id)}`, step: step.id, icon: 'list-ordered', tooltip: name })] : [];
      });
      const unclaimed = new Set(uncoveredChanges(list, review!.files, covered).map((u) => u.file));
      const rest = files.filter((f) => !f.generated && unclaimed.has(f.path));
      const tooltip = 'Files with changes no step explains';
      roots = [...steps, ...(rest.length ? [group('Not in the walkthrough', buildTree(rest), { id: 'uncovered', step: null, icon: 'warning', tooltip })] : [])];
    } else {
      roots = buildTree(files.filter((f) => !f.generated));
    }
    // Lock files and generated files go in one group at the end, closed, so they don't get in the way
    if (generated.length) {
      const tooltip = 'Lock files, and files .gitattributes marks as linguist-generated';
      roots.push(group(GENERATED, generated.map((file) => ({ kind: 'file', file })), { icon: 'lock', tooltip, collapsed: true }));
    }
    // Everything getTreeItem reads, node by node
    const open = new Map<string, number>();
    for (const t of review?.data.threads ?? []) if (t.file && !t.resolved) open.set(t.file, (open.get(t.file) ?? 0) + 1);
    const shown = (nodes: TreeNode<ChangedFile>[]): unknown[] =>
      nodes.map((n) =>
        n.kind === 'file'
          ? [n.file, review!.viewState(n.file), open.get(n.file.path), inSteps.get(n.file.path), review!.diffUris(n.file), review!.diffTitle(n.file)]
          : [n.name, n.path, groups.get(n), shown(n.children)],
      );
    const key = JSON.stringify([this.touring, shown(roots)]);
    if (key === this.shown) return;
    this.shown = key;
    this.roots = roots;
    this.groups = groups;
    this.inSteps = inSteps;
    this.parents.clear();
    this.ids.clear();
    this.nodes.clear();
    const index = (nodes: TreeNode<ChangedFile>[], parent?: TreeNode<ChangedFile>, prefix = '') => {
      for (const node of nodes) {
        if (parent) this.parents.set(node, parent);
        const own = this.groups.get(node)?.id;
        this.ids.set(node, own ?? `${prefix}${node.kind === 'file' ? `file:${node.file.path}` : `folder:${node.path}`}`);
        if (node.kind === 'file') this.nodes.set(node.file.path, [...(this.nodes.get(node.file.path) ?? []), node]);
        else index(node.children, node, own ? `${own}/` : prefix);
      }
    };
    index(this.roots);
    this.changed.fire();
  }

  // Shows the tree again even if nothing on it changed, such as after a click on a checkbox that didn't take
  redraw(): void {
    this.shown = undefined;
    this.refresh();
  }

  // A file's node, under the given step if it is there, or for null, under the changes no step claims
  nodeOf(file: string, step?: string | null): FileItem | undefined {
    const nodes = this.nodes.get(file) ?? [];
    return nodes.find((n) => step !== undefined && this.stepOf(n) === step) ?? nodes[0];
  }

  private stepOf(node: TreeNode<ChangedFile>): string | null | undefined {
    let top = node;
    for (let up = this.parents.get(top); up; up = this.parents.get(top)) top = up;
    return this.groups.get(top)?.step;
  }

  getParent(node: TreeNode<ChangedFile>): TreeNode<ChangedFile> | undefined {
    return this.parents.get(node);
  }

  getChildren(node?: TreeNode<ChangedFile>): TreeNode<ChangedFile>[] {
    if (!node) return this.roots;
    return node.kind === 'folder' ? node.children : [];
  }

  getTreeItem(node: TreeNode<ChangedFile>): vscode.TreeItem {
    if (node.kind === 'folder') {
      const group = this.groups.get(node);
      const item = new vscode.TreeItem(node.name, group?.collapsed ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
      item.id = this.ids.get(node);
      if (group) {
        item.description = `${flatten(node.children).length}`;
        item.tooltip = group.tooltip;
        item.iconPath = new vscode.ThemeIcon(group.icon);
      } else {
        item.resourceUri = vscode.Uri.from({ scheme: DECORATION_SCHEME, path: '/' + node.path });
        item.iconPath = vscode.ThemeIcon.Folder;
      }
      // A step's files are ticked one by one or with the step, as a file can have changes in other steps too; so are
      // the folders in it
      if (group?.id || /^(step:|uncovered\/)/.test(this.ids.get(node) ?? '')) return item;
      const viewed = flatten(node.children).every((f) => this.review!.viewState(f) === 'viewed');
      item.checkboxState = {
        state: viewed ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked,
        tooltip: viewed ? 'Mark folder as not viewed' : 'Mark folder as viewed',
      };
      return item;
    }
    const review = this.review!;
    const file = node.file;
    const state = review.viewState(file);
    const open = review.data.threads.filter((t) => t.file === file.path && !t.resolved).length;
    const uncounted = file.mode === REPOSITORY ? 'git repository' : 'binary';
    const stats = file.added === undefined ? uncounted : [file.added && `+${file.added}`, file.deleted && `−${file.deleted}`].filter(Boolean).join(' ');
    const item = new vscode.TreeItem(path.posix.basename(file.path));
    item.id = this.ids.get(node);
    item.resourceUri = vscode.Uri.from({ scheme: DECORATION_SCHEME, path: '/' + file.path, query: file.status });
    const inSteps = this.inSteps.get(file.path);
    // Keep the steps and their notes together in the tooltip.
    item.description = [state === 'updated' ? 'changed since viewed' : '', stats, open ? `${open} open` : '', inSteps?.label, inSteps?.moved]
      .filter(Boolean)
      .join(' · ');
    const tooltip = [
      `${file.path} (${STATUS[file.status][0]}${file.status === 'R' ? ` from ${file.oldPath}` : ''})`,
      open ? `${open} open thread${open === 1 ? '' : 's'}` : '',
      state === 'updated' ? 'Changed since you marked it as viewed' : '',
      inSteps?.label ?? '',
      inSteps?.moved ?? '',
      ...(inSteps?.entries ?? []),
    ].filter(Boolean);
    if (inSteps?.entries.length) {
      // Step titles and notes are the agent's, so they are added as text, not Markdown
      const markdown = new vscode.MarkdownString();
      for (const line of tooltip) markdown.appendText(line).appendMarkdown('\n\n');
      item.tooltip = markdown;
    } else {
      item.tooltip = tooltip.join('\n');
    }
    item.checkboxState = state === 'viewed' ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
    item.contextValue = file.status === 'D' ? 'file-deleted' : state === 'updated' ? 'file-updated' : 'file';
    // Outside the tour, one of VS Code's own commands, which the window runs itself, so a click opens the diff without a
    // round trip to the extension host
    item.command = this.touring
      ? { command: 'prereview.openDiff', title: 'Open Diff', arguments: [node] }
      : { command: 'vscode.diff', title: 'Open Diff', arguments: [...review.diffUris(file), review.diffTitle(file), { preview: true }] };
    return item;
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== DECORATION_SCHEME || !(uri.query in STATUS)) return undefined;
    const [label, color] = STATUS[uri.query as Status];
    return { badge: uri.query, color: new vscode.ThemeColor(color), tooltip: label };
  }
}
