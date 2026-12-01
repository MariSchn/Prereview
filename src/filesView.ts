import * as path from 'path';
import * as vscode from 'vscode';
import { FileNode, TreeNode, buildTree, flatten } from './fileTree';
import { ChangedFile, Status } from './git';
import { Review } from './review';
import { FileInSteps, filesInSteps } from './walkthrough';

export const DECORATION_SCHEME = 'prereview-file';

const STATUS: Record<Status, [label: string, color: string]> = {
  A: ['Added', 'gitDecoration.addedResourceForeground'],
  M: ['Modified', 'gitDecoration.modifiedResourceForeground'],
  D: ['Deleted', 'gitDecoration.deletedResourceForeground'],
  R: ['Renamed', 'gitDecoration.renamedResourceForeground'],
};

export type FileItem = FileNode<ChangedFile>;

// The group's path, which stays when its name changes
const GENERATED = 'Generated and lock files';

export class FilesView implements vscode.TreeDataProvider<TreeNode<ChangedFile>>, vscode.FileDecorationProvider {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private roots: TreeNode<ChangedFile>[] = [];
  private parents = new Map<TreeNode<ChangedFile>, TreeNode<ChangedFile>>();
  private nodes = new Map<string, FileItem>();
  private inSteps = new Map<string, FileInSteps>();
  review?: Review;
  hideViewed = false;

  refresh(): void {
    const review = this.review;
    const files = review ? review.files.filter((f) => !this.hideViewed || review.viewState(f) !== 'viewed') : [];
    const covered = review?.coverage();
    const grouped = (f: ChangedFile) => f.generated || !!covered?.confirmed.has(f.path);
    const generated = files.filter(grouped);
    this.inSteps = review ? filesInSteps(review.placedSteps(), review.files, covered && new Set(covered.uncovered.map((u) => u.file.path)), covered?.checked) : new Map();
    this.roots = buildTree(files.filter((f) => !grouped(f)));
    // Lock files, generated files and files of mechanical steps whose every change Prereview confirmed go in one group at
    // the end, closed, so they don't get in the way
    if (generated.length) {
      const name = generated.some((f) => !f.generated) ? 'Confirmed mechanical, generated and lock files' : GENERATED;
      this.roots.push({ kind: 'folder', name, path: GENERATED, children: generated.map((file) => ({ kind: 'file', file })) });
    }
    this.parents.clear();
    this.nodes.clear();
    const index = (nodes: TreeNode<ChangedFile>[], parent?: TreeNode<ChangedFile>) => {
      for (const node of nodes) {
        if (parent) this.parents.set(node, parent);
        if (node.kind === 'file') this.nodes.set(node.file.path, node);
        else index(node.children, node);
      }
    };
    index(this.roots);
    this.changed.fire();
  }

  nodeOf(file: string): FileItem | undefined {
    return this.nodes.get(file);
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
      const group = node.path === GENERATED;
      const item = new vscode.TreeItem(node.name, group ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
      item.id = `folder:${node.path}`;
      if (group) {
        item.description = `${node.children.length}`;
        item.tooltip = 'Lock files, files .gitattributes marks as linguist-generated, and files of mechanical steps whose every change Prereview confirmed';
        item.iconPath = new vscode.ThemeIcon('lock');
      } else {
        item.resourceUri = vscode.Uri.from({ scheme: DECORATION_SCHEME, path: '/' + node.path });
        item.iconPath = vscode.ThemeIcon.Folder;
      }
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
    const stats = file.added === undefined ? 'binary' : `+${file.added} −${file.deleted}`;
    const item = new vscode.TreeItem(path.posix.basename(file.path));
    item.id = `file:${file.path}`;
    item.resourceUri = vscode.Uri.from({ scheme: DECORATION_SCHEME, path: '/' + file.path, query: file.status });
    const inSteps = this.inSteps.get(file.path);
    // Step numbers first and the agent's note last, so a narrow view cuts the note first
    item.description = [inSteps?.steps.join(', '), inSteps?.label, state === 'updated' ? 'changed since viewed' : '', stats, open ? `${open} open` : '', inSteps?.note]
      .filter(Boolean)
      .join(' · ');
    const tooltip = [
      `${file.path} (${STATUS[file.status][0]}${file.status === 'R' ? ` from ${file.oldPath}` : ''})`,
      open ? `${open} open thread${open === 1 ? '' : 's'}` : '',
      state === 'updated' ? 'Changed since you marked it as viewed' : '',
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
    item.command = { command: 'prereview.openDiff', title: 'Open Diff', arguments: [node] };
    return item;
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== DECORATION_SCHEME || !(uri.query in STATUS)) return undefined;
    const [label, color] = STATUS[uri.query as Status];
    return { badge: uri.query, color: new vscode.ThemeColor(color), tooltip: label };
  }
}
