import * as vscode from 'vscode';
import { ChangedFile, Hunk, blobIds } from './git';
import { CodeRef, ReviewData, Span, Step, hasControlCharacter, stretch } from './model';
import { Review } from './review';
import { stepsKey, tourKey } from './state';
import {
  Coverage,
  StepChange,
  StepMark,
  StepRecord,
  StepState,
  Stop,
  TourStep,
  changedFileOf,
  completedFiles,
  coverage,
  entryLines,
  followedRecord,
  hunkKey,
  isStopOf,
  stepChange,
  stepFiles,
  stepHash,
  stepState,
  steps,
  stopKeys,
  tourSteps,
  uncoveredStops,
  writtenEntries,
} from './walkthrough';

// A walkthrough entry Prereview followed to other lines than the agent wrote, unless none of them are left
const movedEntry = (c: CodeRef) => !!c.written && !c.lost && (c.startLine !== c.written.start || c.endLine !== c.written.end);

// The tour's current stop, by its key and its step and entry, and the stops it visited
export interface TourState {
  stop?: string;
  step?: string;
  entry?: number;
  visited: string[];
}

// A review's walkthrough as the reviewer goes through it: its steps with their entries on the lines their code is on
// now, the steps marked reviewed and the tour
export class Progress {
  // The steps the reviewer marked reviewed, by id
  private marks: Record<string, StepMark>;
  private tourState: TourState;
  // The tour's stop keys each write of entry lines changed, so an undo gives back visits to the stops they are on now
  private keyChanges: Map<string, string>[] = [];
  private covered?: { steps: Step[]; files: ChangedFile[]; hunks: Map<string, Hunk[]>; coverage: Coverage };
  // The steps of the review's `data` with their entries on the lines their code is on now, and by step id, the files where
  // code under them changed since the step's record, and since the mark it was worked out for
  private placement?: {
    data: ReviewData;
    written: string;
    key: string;
    steps: Step[];
    stale: Record<string, string[]>;
    marked: Record<string, { mark: StepMark; files: string[]; followed?: StepMark }>;
  };

  constructor(private readonly review: Review) {
    const { state, filePath } = review;
    this.marks = state.get(stepsKey(filePath)) ?? {};
    this.tourState = state.get(tourKey(filePath)) ?? { visited: [] };
  }

  // What the views show of it, to tell whether that changed
  get shown(): unknown {
    return [this.marks, this.tourState, this.placement?.key];
  }

  // Which hunks the walkthrough's steps claim, once the hunks are worked out
  coverage(): Coverage | undefined {
    const { files, hunks } = this.review;
    if (!hunks) return undefined;
    const list = this.placedSteps();
    if (this.covered?.steps !== list || this.covered.files !== files || this.covered.hunks !== hunks) {
      this.covered = { steps: list, files, hunks, coverage: coverage(list, files, hunks) };
    }
    return this.covered.coverage;
  }

  // The walkthrough's steps with their entries on the lines their code is on now
  placedSteps(): Step[] {
    const { placement } = this;
    const { data } = this.review;
    if (!placement) return steps(data);
    // A refresh reads the review file before it places the steps again, so steps as they were keep their places meanwhile
    if (placement.data !== data) {
      if (JSON.stringify(steps(data)) !== placement.written) return steps(data);
      placement.data = data;
    }
    return placement.steps;
  }

  // Whether the agent rewrote a step since its record, or left it as it was while code under its entries changed
  stepChange(step: Step): StepChange | undefined {
    return stepChange(step, this.review.handoff.record(step.id), this.placement?.stale[step.id] ?? []);
  }

  // Whether every changed file a step names is viewed, or the reviewer marked it and it is as it was then
  stepState(step: Step): StepState {
    return stepState(step, stepFiles(step, this.review.files), this.marks[step.id], this.sinceMark(step), (f) => this.review.viewState(f) === 'viewed');
  }

  // The files of a step where code under it changed since the reviewer marked it, while the mark no longer matches
  sinceReviewed(step: Step): ChangedFile[] {
    if (!this.marks[step.id] || this.stepState(step) !== 'changed') return [];
    return stepFiles(step, this.review.files).filter(this.sinceMark(step));
  }

  // Whether code under a step's entries in a file changed since its mark: as worked out for that mark, or until then,
  // whether the file changed
  private sinceMark(step: Step): (file: ChangedFile) => boolean {
    const mark = this.marks[step.id];
    const checked = this.placement?.marked[step.id];
    if (checked && checked.mark === mark) return (f) => checked.files.includes(f.path);
    return (f) => mark?.blobs[f.path] !== this.review.blobs.get(f.path) || !!mark?.changed?.includes(f.path);
  }

  // A file as it was when the reviewer marked the step, next to the current one
  sinceReviewedUris(step: Step, file: ChangedFile): [vscode.Uri, vscode.Uri] {
    const mark = this.marks[step.id];
    return this.review.sinceUris(file.path, (mark?.marked ?? mark?.blobs)?.[file.path]);
  }

  // Marks a step reviewed, with its files as they are now, and ticks the files that leaves nothing unread in; or takes
  // the mark back and unticks its files. Either way the tour's visits to the step are forgotten, so a tour of it
  // after the mark no longer matches, or is taken back, visits each stop again. Undo takes back all at once.
  async setStepReviewed(step: Step, reviewed: boolean): Promise<void> {
    const { review } = this;
    const mine = stepFiles(step, review.files);
    const versions = reviewed
      ? await review.enqueue(async () => {
          const ids = await review.noteVersions(mine);
          // Placed again from the files as just noted, so the mark's lines are in the versions it keeps
          await review.reanchor();
          return { ...(await this.unchangedBlobs([step])), ...Object.fromEntries(mine.map((f) => [f.path, ids.get(f.path) ?? ''])) };
        })
      : {};
    // Taken after the wait, so a mark set meanwhile isn't lost
    const before = this.marks[step.id];
    const marks = { ...this.marks };
    if (reviewed) {
      const placed = this.placedSteps().find((s) => s.id === step.id) ?? step;
      marks[step.id] = { hash: stepHash(step), blobs: this.namedBlobs(step, versions), lines: entryLines(placed) };
    } else delete marks[step.id];
    await this.saveMarks(marks);
    const ticks = await review.applyViewed(reviewed ? this.completed(mine) : mine.filter((f) => review.viewState(f) !== 'unviewed'), reviewed);
    const visits = this.tourState.visited.filter((k) => isStopOf(step, k));
    if (visits.length) await this.setTour({ ...this.tourState, visited: this.tourState.visited.filter((k) => !isStopOf(step, k)) });
    if (!reviewed && !before && !ticks && !visits.length) return;
    const since = this.keyChanges.length;
    review.undoable(async () => {
      const marks = { ...this.marks };
      if (before) marks[step.id] = before;
      else delete marks[step.id];
      await this.saveMarks(marks);
      if (ticks) await review.restoreViewed(ticks);
      const now = visits.map((key) => this.keyChanges.slice(since).reduce((k, changed) => changed.get(k) ?? k, key));
      if (visits.length) await this.setTour({ ...this.tourState, visited: [...new Set([...this.tourState.visited, ...now])] });
    });
  }

  // Notes these stops of the changes no step claims visited, and ticks the files that leaves nothing unread in. Undo
  // takes back both at once.
  async visitStops(stops: Stop[]): Promise<void> {
    const { review } = this;
    const added = stops.map((s) => s.key).filter((k) => !this.tourState.visited.includes(k));
    if (added.length) await this.setTour({ ...this.tourState, visited: [...this.tourState.visited, ...added] });
    const ticks = await review.applyViewed(this.completed(review.files.filter((f) => stops.some((s) => s.file === f.path))), true);
    if (!added.length && !ticks) return;
    review.undoable(async () => {
      await this.setTour({ ...this.tourState, visited: this.tourState.visited.filter((k) => !added.includes(k)) });
      if (ticks) await review.restoreViewed(ticks);
    });
  }

  // Of these files, the ones not yet viewed that every step naming them is reviewed for, with each hunk no step claims visited
  private completed(files: ChangedFile[]): ChangedFile[] {
    const { hunks } = this.review;
    if (!hunks) return [];
    const visited = new Set(this.tourState.visited);
    const list = this.placedSteps();
    const done = completedFiles(list, (s) => this.stepState(s) === 'reviewed', files, hunks, (file, h) => visited.has(hunkKey(file, hunks.get(file)!, h)));
    return done.filter((f) => this.review.viewState(f) !== 'viewed');
  }

  private async saveMarks(marks: Record<string, StepMark>): Promise<void> {
    const { review } = this;
    this.marks = marks;
    void review.state.update(stepsKey(review.filePath), marks);
    await review.enqueue(() => review.reanchor(new Set()));
    review.announce(false);
  }

  get tour(): TourState {
    return this.tourState;
  }

  async setTour(tour: TourState): Promise<void> {
    this.tourState = tour;
    // VS Code takes the value at once and stores it after, so the tour doesn't wait for that
    void this.review.state.update(tourKey(this.review.filePath), tour);
    this.review.announce(false);
  }

  // The tour's steps and their stops
  async tourSteps(present?: Set<string>): Promise<TourStep[]> {
    const { files, hunks, plan } = this.review;
    // A draft plan has no code to tour yet, and touring it would mark its steps reviewed
    if (plan.phase === 'draft') return [];
    const list = this.placedSteps();
    present ??= await this.review.filesAt(list.flatMap((s) => s.code.map((c) => c.file)).filter((p) => !changedFileOf(p, files)));
    const visited = new Set(this.tourState.visited);
    return tourSteps(list, files, hunks, {
      present,
      visited,
      reviewed: (s) => this.stepState(s) === 'reviewed',
      covered: this.coverage(),
      since: (s) => {
        const files = this.sinceReviewed(s);
        return files.length ? files.map((f) => f.path) : undefined;
      },
    });
  }

  // How many of the steps that count are reviewed: those with changed files, and while there are changes no step
  // claims, those, once the tour visited each
  counts(): { reviewed: number; total: number } {
    const { files, hunks } = this.review;
    const list = this.placedSteps();
    if (!list.length) return { reviewed: 0, total: 0 };
    const counted = list.filter((s) => stepFiles(s, files).length);
    const reviewed = counted.filter((s) => this.stepState(s) === 'reviewed').length;
    const rest = uncoveredStops(list, files, hunks, this.coverage());
    if (!rest.length) return { reviewed, total: counted.length };
    const visited = new Set(this.tourState.visited);
    return { reviewed: reviewed + (rest.every((s) => visited.has(s.key)) ? 1 : 0), total: counted.length + 1 };
  }

  // What each step says and where its entries are at a hand-off, given the version of each changed file, to follow and
  // check them from until the next. A step keeps its record while it says and points at the same, followed from where its
  // entries are now, with the files where code under them changed and the entries lost so far; else it gets a new one.
  async records(changed: Record<string, string>): Promise<Record<string, StepRecord>> {
    const { review } = this;
    // Placed again from the files as just noted, so a record's lines are in the version it keeps
    await review.enqueue(() => review.reanchor());
    if (!review.fileError && this.placedSteps().some((s) => s.code.some(movedEntry))) await this.writeEntryLines();
    const list = steps(review.data);
    const placed = this.placedSteps();
    const versions = { ...(await this.unchangedBlobs(placed)), ...changed };
    const record = (s: Step, i: number): StepRecord => {
      const kept = followedRecord(review.handoff.record(s.id));
      const now = { lines: entryLines(placed[i]), blobs: this.namedBlobs(s, versions) };
      if (kept && kept.hash === stepHash(s) && kept.written === writtenEntries(s)) {
        const lost = placed[i].code.flatMap((c, k) => (c.lost ? [k] : []));
        return { ...kept, ...now, stale: this.placement?.stale[s.id] ?? [], lost };
      }
      return { hash: stepHash(s), title: s.title, written: writtenEntries(s), ...now, described: now.blobs, stale: [], lost: [] };
    };
    return Object.fromEntries(list.map((s, i) => [s.id, record(s, i)]));
  }

  // Follows each mark at a hand-off the same way, while the step says the same as when it was marked
  followMarks(): Promise<void> {
    const followed = (id: string, mark: StepMark) => {
      const checked = this.placement?.marked[id];
      return checked?.mark === mark && checked.followed ? checked.followed : mark;
    };
    return this.saveMarks(Object.fromEntries(Object.entries(this.marks).map(([id, mark]) => [id, followed(id, mark)])));
  }

  // Writes the review file with the lines walkthrough entries are on now, where Prereview followed their code elsewhere,
  // in the form the agent wrote them in, and goes on following their steps from their records. Only before an agent
  // reads the file, as other writes would race the agent's edits of its walkthrough.
  async writeEntryLines(): Promise<void> {
    // The tour's stops by their keys before and after, which hold the lines as written, and the lines now written,
    // kept in the record only once the file is written
    const keys = new Map<string, string>();
    const written = new Map<string, string>();
    await this.review.update((doc) => {
      const placed = new Map(this.placedSteps().map((s) => [s.id, s]));
      for (const step of steps(doc.data)) {
        const at = placed.get(step.id);
        // Only entries the file still has as Prereview placed them
        if (!at || writtenEntries(at) !== writtenEntries(step) || !at.code.some(movedEntry)) continue;
        const code = at.code.map((c, k) => {
          if (!movedEntry(c)) return c;
          doc.setEntryLines(step.id, k, { start: c.startLine!, end: c.endLine! });
          return { ...c, written: undefined };
        });
        const next = { ...at, code };
        written.set(step.id, writtenEntries(next));
        const now = stopKeys(next);
        stopKeys(at).forEach((key, k) => keys.set(key, now[k]));
      }
    });
    if (!keys.size) return;
    this.review.handoff.rewritten(written);
    this.keyChanges.push(keys);
    const { stop, visited } = this.tourState;
    await this.setTour({ ...this.tourState, stop: stop && (keys.get(stop) ?? stop), visited: visited.map((k) => keys.get(k) ?? k) });
  }

  // Puts each step's entries on the lines their code is on now, followed from the step's record while the agent hasn't
  // changed them since, and notes the files where code under them changed since that record and since the mark. `text`
  // gives the lines of a file. Returns whether any of that changed.
  async place(text: (file: string) => Promise<string[] | undefined>): Promise<boolean> {
    const { review } = this;
    const { data, files } = review;
    const placed: Step[] = [];
    const stale: Record<string, string[]> = {};
    const marked: Record<string, { mark: StepMark; files: string[]; followed?: StepMark }> = {};
    const sinceHandoff = new Set(review.handoff.changedFiles().map((f) => f.path));
    // Where code at these lines of a version of a file is now, and whether it changed since; without lines, whether the
    // file did. A version git can't show, such as one pruned since, counts as changed unless the file is that version.
    const moved = async (blob: string, file: string, span: Span | null): Promise<{ span?: Span & { lost: boolean }; changed: boolean }> => {
      if (blob === review.blobs.get(file)) return { span: span ? { ...span, lost: false } : undefined, changed: false };
      const versions = await review.compared(blob, file, text);
      if (!versions) return { changed: true };
      const { before, after, map } = versions;
      if (!span) return { changed: before.length !== after.length || before.some((line, i) => line !== after[i]) };
      const now = stretch(before, after, span, map);
      return { span: now, changed: now.changed };
    };
    const kept = steps(data).flatMap((step) => [followedRecord(review.handoff.record(step.id)), this.marks[step.id]]);
    await review.fetch(kept.flatMap((k) => Object.entries(k?.blobs ?? {})));
    for (const step of steps(data)) {
      const record = followedRecord(review.handoff.record(step.id));
      const follows = record?.written === writtenEntries(step);
      // While only its line numbers differ from the record's, its entries are as written, but code under it is still
      // checked from the record's lines, until the next hand-off takes a new one
      const checked = follows || record?.hash === stepHash(step);
      const mark = this.marks[step.id];
      // A mark's lines are those of the entries as they were then, which only line up while the step says the same
      const markLines = mark?.hash === stepHash(step) ? mark.lines : undefined;
      const named = new Set(stepFiles(step, files).map((f) => f.path));
      const changed = new Set<string>();
      const sinceMark = new Set<string>();
      // The mark taken again from the files' versions now, for the next hand-off to keep
      const follow = mark?.hash === stepHash(step) ? { blobs: { ...mark.blobs }, lines: markLines && [...markLines] } : undefined;
      const code: CodeRef[] = [];
      for (const [k, ref] of step.code.entries()) {
        const file = changedFileOf(ref.file, files)?.path ?? ref.file;
        let at = ref;
        if (checked) {
          const blob = record!.blobs[file];
          // A file the record has no version of, as it wasn't there then, counts as changed when it changed since the hand-off
          const now = blob === undefined ? { changed: sinceHandoff.has(file) } : await moved(blob, file, record!.lines[k]);
          if (now.changed || record!.stale.includes(file)) changed.add(file);
          if (follows && now.span && ref.startLine !== undefined) {
            const { start, end } = now.span;
            const lost = now.span.lost || record!.lost.includes(k);
            at = { ...ref, startLine: start, endLine: end, written: { start: ref.startLine, end: ref.endLine ?? ref.startLine }, ...(lost ? { lost } : {}) };
          }
        }
        if (mark && named.has(file)) {
          const blob = mark.blobs[file];
          const now = blob === undefined ? { changed: true } : await moved(blob, file, markLines?.[k] ?? null);
          if (now.changed || mark.changed?.includes(file)) sinceMark.add(file);
          const current = review.blobs.get(file);
          if (follow && blob !== undefined && current !== undefined) {
            follow.blobs[file] = current;
            if (follow.lines && now.span) follow.lines[k] = { start: now.span.start, end: now.span.end };
          }
        }
        code.push(at);
      }
      placed.push({ ...step, code });
      if (changed.size) stale[step.id] = [...changed];
      const followed = follow && { ...mark!, ...follow, marked: mark!.marked ?? mark!.blobs, changed: [...sinceMark] };
      if (mark) marked[step.id] = { mark, files: [...sinceMark], ...(followed ? { followed } : {}) };
    }
    const key = JSON.stringify([placed, stale, marked]);
    const same = key === this.placement?.key;
    // Unchanged steps keep their identity, so what was worked out from them, such as the coverage, is reused
    this.placement = { data, written: JSON.stringify(steps(data)), key, steps: same ? this.placement!.steps : placed, stale, marked };
    return !same;
  }

  // The versions of the unchanged files the steps name, which are as at the base
  private async unchangedBlobs(list: Step[]): Promise<Record<string, string>> {
    const { root, baseSha, files } = this.review;
    const paths = [...new Set(list.flatMap((s) => s.code.map((c) => c.file)))].filter((p) => !changedFileOf(p, files) && !hasControlCharacter(p));
    const ids = await blobIds(root, baseSha, paths);
    return Object.fromEntries(paths.flatMap((p, i) => (ids[i] ? [[p, ids[i]!]] : [])));
  }

  // Of these versions, those of the files a step names
  private namedBlobs(step: Step, versions: Record<string, string>): Record<string, string> {
    const named = step.code.map((c) => changedFileOf(c.file, this.review.files)?.path ?? c.file);
    return Object.fromEntries(named.flatMap((file) => (versions[file] ? [[file, versions[file]]] : [])));
  }
}
