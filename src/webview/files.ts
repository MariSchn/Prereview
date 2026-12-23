// The Files tab

type FileView = import('./protocol').FileView;

const FILE_STATUS = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed' };

const VIEWED: Record<FileView['viewed'], [Icon, string]> = {
  unviewed: ['circle', 'Mark as viewed'],
  viewed: ['resolved', 'Mark as not viewed'],
  updated: ['awaitingYou', 'Changed since you viewed it. Mark as viewed'],
};

function filesCard(): HTMLElement | null {
  if (!state.files.length) return null;
  const list = part('files', 0, () => {
    const list = h('ul', { class: 'card file-list', 'aria-label': 'Changed files' });
    list.addEventListener('keydown', moveInFiles);
    list.addEventListener('focusin', (event) => {
      filesFocus = (event.target as HTMLElement).dataset.key ?? filesFocus;
      updateFileStops();
    });
    return list;
  });
  list.classList.toggle('has-updated', state.files.some((f) => f.viewed === 'updated'));
  return place(
    list,
    state.files.map((f) => part(`file:${f.path}`, f, () => fileRow(f))),
  );
}

// The file list is one Tab stop: up and down move between files, left and right between a file's controls
function moveInFiles(event: KeyboardEvent): void {
  const rows = [...(event.currentTarget as HTMLElement).children];
  const row = rows.find((r) => r.contains(document.activeElement));
  if (!row) return;
  const controls = (r: Element) => [...r.querySelectorAll('button')];
  const column = controls(row).indexOf(document.activeElement as HTMLButtonElement);
  const step = ({ ArrowDown: 1, ArrowUp: -1 } as Record<string, number>)[event.key];
  let next;
  if (step) {
    const other = rows[rows.indexOf(row) + step];
    next = other && controls(other)[Math.min(column, controls(other).length - 1)];
  } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
    next = controls(row)[column + (event.key === 'ArrowRight' ? 1 : -1)];
  } else if (event.key === 'Home' || event.key === 'End') {
    next = controls(rows[event.key === 'Home' ? 0 : rows.length - 1])[0];
  }
  if (!next) return;
  event.preventDefault();
  next.focus();
}

function updateFileStops(): void {
  const buttons = [...app.querySelectorAll<HTMLElement>('.file-list button')];
  const current = buttons.find((b) => b.dataset.key === filesFocus) ?? buttons.find((b) => b.classList.contains('file-link'));
  for (const b of buttons) b.tabIndex = b === current ? 0 : -1;
}

function fileRow(f: FileView): HTMLElement {
  const [iconName, title] = VIEWED[f.viewed];
  const slash = f.path.lastIndexOf('/');
  const steps = f.steps?.length ? `Step${f.steps.length === 1 ? '' : 's'} ${f.steps.join(', ')}` : '';
  const label = `Viewed: ${f.path}${f.viewed === 'updated' ? ', changed since you viewed it' : ''}`;
  return h(
    'li',
    { class: `file-row ${f.viewed}` },
    h(
      'button',
      {
        class: 'view-toggle',
        type: 'button',
        title,
        'aria-label': label,
        'aria-pressed': f.viewed === 'viewed' ? 'true' : 'false',
        'data-key': `viewed:${f.path}`,
        onclick: () => click({ type: 'viewed', path: f.path, viewed: f.viewed !== 'viewed' }),
      },
      icon(iconName),
    ),
    h(
      'button',
      {
        class: 'plain file-link',
        type: 'button',
        title: f.status === 'R' ? `${f.oldPath} → ${f.path}` : f.path,
        'aria-label': `${f.path}, ${FILE_STATUS[f.status].toLowerCase()}${f.open ? `, ${plural(f.open, 'open thread')}` : ''}`,
        'data-key': `file:${f.path}`,
        onclick: () => post({ type: 'openFile', path: f.path }),
      },
      h(
        'span',
        { class: 'file-path' },
        slash >= 0 ? h('span', { class: 'file-dir' }, f.path.slice(0, slash + 1)) : null,
        h('span', { class: `file-name ${f.status}` }, f.path.slice(slash + 1)),
        steps ? h('span', { class: 'file-steps', title: steps }, steps) : null,
      ),
      h('span', { class: 'file-threads', title: f.open ? plural(f.open, 'open thread') : undefined }, f.open ? [icon('comment'), f.open] : null),
      h('span', { class: 'added' }, f.added ? `+${f.added}` : ''),
      h('span', { class: 'deleted' }, f.deleted ? `−${f.deleted}` : ''),
      h('span', { class: `file-status ${f.status}`, title: FILE_STATUS[f.status] }, f.status),
    ),
    f.viewed === 'updated'
      ? iconButton('history', 'Open changes since viewed', () => post({ type: 'sinceViewed', path: f.path }), 'since-viewed-file', `since:${f.path}`)
      : h('span', {}),
  );
}
