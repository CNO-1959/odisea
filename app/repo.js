// The trips in memory, their offline copy in the browser, and saving them to the storage backend.
//
// Every edit goes to the offline copy first and is then pushed to the backend. While the
// backend cannot be reached the trip stays marked "dirty" and is pushed by a later sync.

import { kvAll, kvClear, kvDel, kvGet, kvSet } from './kv.js';
import { AuthError, ConflictError, OfflineError } from './errors.js';
import { attachmentPath, MAX_ATTACHMENT_BYTES, newId, parseTrip, safeFileName, serializeTrip, tripDir } from './model.js';

const stamp = () => new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
const tripFile = (dir) => `trips/${dir}/trip.json`;

export class TripRepo extends EventTarget {
  // dir → { dir, trip, text, rev, base, dirty }. base is the stored text that rev stands for.
  #entries = new Map();
  #queue = Promise.resolve();

  /**
   * space separates the offline copies of different folders.
   * askConflict(mine, theirs) decides a conflict: resolves to 'mine' or 'theirs';
   * theirs is null when the trip was deleted elsewhere.
   */
  constructor(store, space, askConflict) {
    super();
    Object.assign(this, { store, space, askConflict });
    this.problems = []; // [{ where, reason }]
    this.state = 'loading'; // loading | saving | ok | offline | auth | error
    this.message = '';
  }

  #key(dir) { return `trip:${this.space}:${dir}`; }
  #fileKey(dir, path = '') { return `file:${this.space}:${dir}/${path}`; }

  #changed(state = this.state, message = '') {
    this.state = state;
    this.message = message;
    this.dispatchEvent(new Event('change'));
  }

  #failed(e) {
    if (e instanceof OfflineError) this.#changed('offline', e.message);
    else if (e instanceof AuthError) this.#changed('auth', e.message);
    else { console.error(e); this.#changed('error', e.message); }
  }

  /** Storage work runs one job at a time, so a sync never overlaps a save. */
  #run(job) {
    const result = this.#queue.then(job);
    this.#queue = result.catch(() => {});
    return result;
  }

  #set(dir, text, rev, { dirty = false, base = text, trip = parseTrip(text) } = {}) {
    const entry = { dir, trip, text, rev, base, dirty };
    this.#entries.set(dir, entry);
    return this.#cache(entry);
  }

  async #cache({ dir, text, rev, base, dirty }) {
    await kvSet(this.#key(dir), { dir, text, rev, base, dirty });
  }

  async #forget(dir) {
    this.#entries.delete(dir);
    await kvDel(this.#key(dir));
    await kvClear(this.#fileKey(dir));
  }

  /** Load the offline copy, so trips show at once and without a connection. */
  async init() {
    for (const c of await kvAll(`trip:${this.space}:`)) {
      try { this.#entries.set(c.dir, { ...c, trip: parseTrip(c.text) }); } catch (e) { console.error(c.dir, e); }
    }
  }

  trips() {
    return [...this.#entries.values()].map(({ dir, trip, dirty }) => ({ dir, trip, dirty }))
      .sort((a, b) => a.trip.startDate.localeCompare(b.trip.startDate) || a.trip.name.localeCompare(b.trip.name));
  }
  get(dir) { return this.#entries.get(dir)?.trip ?? null; }
  hasUnsaved() { return [...this.#entries.values()].some((e) => e.dirty); }

  // ---------- sync ----------

  /** Fetch what changed in the storage and push what changed here. Never throws. */
  sync() {
    return this.#run(async () => {
      try {
        const listed = await this.store.listTrips();
        const problems = [];
        await inBatches(listed, 6, async ({ dir, rev, conflicts }) => {
          for (const name of conflicts) problems.push({ where: `trips/${dir}/${name}`, reason: 'Dropbox kept two versions of this file. Compare them and delete the one you do not need.' });
          const entry = this.#entries.get(dir);
          if (!rev || entry?.dirty || entry?.rev === rev) return;
          try {
            const file = await this.store.read(tripFile(dir));
            if (!file) return;
            const text = await file.blob.text();
            const trip = parseTrip(text);
            if (!this.#entries.get(dir)?.dirty) await this.#set(dir, text, file.rev, { trip }); // not edited meanwhile
          } catch (e) {
            if (e.name !== 'FormatError') throw e;
            problems.push({ where: tripFile(dir), reason: e.message });
          }
        });
        const present = new Set(listed.filter((t) => t.rev).map((t) => t.dir));
        for (const { dir, dirty } of [...this.#entries.values()]) if (!dirty && !present.has(dir)) await this.#forget(dir);
        this.problems = problems;
        await this.#pushAll();
        this.#changed('ok');
      } catch (e) { this.#failed(e); }
    });
  }

  #save() {
    this.#changed('saving');
    return this.#run(async () => {
      try { await this.#pushAll(); this.#changed('ok'); } catch (e) { this.#failed(e); }
    });
  }

  async #pushAll() {
    for (const entry of [...this.#entries.values()]) await this.#push(entry);
  }

  async #push(entry) {
    while (entry.dirty) {
      const text = entry.text; // the user may edit again while this is being written
      try {
        entry.rev = (await this.store.write(tripFile(entry.dir), text, { rev: entry.rev })).rev;
        entry.base = text;
        entry.dirty = entry.text !== text;
        await this.#cache(entry);
      } catch (e) {
        if (!(e instanceof ConflictError)) throw e;
        await this.#resolve(entry);
      }
    }
  }

  async #resolve(entry) {
    const file = await this.store.read(tripFile(entry.dir));
    const theirs = file ? await file.blob.text() : null;

    // Same content under another version (a save whose answer got lost, or only the date was touched).
    if (file && (theirs === entry.base || theirs === entry.text)) {
      entry.rev = file.rev;
      return;
    }
    let trip = null;
    if (file) { try { trip = parseTrip(theirs); } catch (e) { throw new Error(`${tripFile(entry.dir)}: ${e.message}`); } }

    // A trip created here offline whose folder name was taken by a different trip meanwhile.
    if (entry.rev === null && trip && trip.id !== entry.trip.id) {
      const old = entry.dir;
      const listed = (await this.store.listTrips()).map((t) => t.dir);
      entry.dir = tripDir(entry.trip, [...listed, ...this.#entries.keys()]);
      this.#entries.delete(old);
      this.#entries.set(entry.dir, entry);
      await this.#cache(entry);
      await this.#set(old, theirs, file.rev, { trip });
      this.dispatchEvent(new CustomEvent('moved', { detail: { from: old, to: entry.dir } }));
      return;
    }

    const choice = await this.askConflict(entry.trip, trip);
    // The version that loses is kept next to trip.json, so no choice here is final.
    const keep = (text) => this.store.write(`trips/${entry.dir}/conflicts/trip-${stamp()}.json`, text);
    if (choice === 'mine') {
      if (file) await keep(theirs);
      entry.rev = file?.rev ?? null;
      return;
    }
    if (!file) {
      await this.store.write(`.trash/${entry.dir}-${stamp()}.json`, entry.text);
      entry.dirty = false;
      await this.#forget(entry.dir);
      return;
    }
    await keep(entry.text);
    Object.assign(entry, { trip, text: theirs, base: theirs, rev: file.rev, dirty: false });
    await this.#cache(entry);
  }

  // ---------- trips ----------

  /** Change a trip: fn edits a copy; returns what fn returns once the offline copy is stored. */
  async edit(dir, fn) {
    const entry = this.#entries.get(dir);
    if (!entry) throw new Error('This trip no longer exists');
    const trip = structuredClone(entry.trip);
    const result = fn(trip);
    trip.updatedAt = new Date().toISOString();
    entry.trip = trip;
    entry.text = serializeTrip(trip);
    entry.dirty = true;
    await this.#cache(entry);
    this.#save();
    return result;
  }

  /** Store a new trip. Returns its folder name. */
  async create(trip) {
    const dir = tripDir(trip, this.#entries.keys());
    await this.#set(dir, serializeTrip(trip), null, { dirty: true, base: null });
    this.#save();
    return dir;
  }

  /** Move a trip's folder to .trash/. */
  remove(dir) {
    return this.#run(async () => {
      await this.store.trash(`trips/${dir}`, dir);
      await this.#forget(dir);
      this.#changed('ok');
    });
  }

  /** Resolves when everything queued so far is done. */
  settled() { return this.#run(() => {}); }

  // ---------- attachments and exports ----------

  async addAttachment(dir, ownerType, ownerId, file) {
    if (file.size > MAX_ATTACHMENT_BYTES) throw new Error(`"${file.name}" is larger than 10 MB`);
    if (this.#entries.get(dir)?.rev === null) { // the trip itself must be stored before its files
      await this.settled();
      if (this.#entries.get(dir)?.rev === null) throw new OfflineError('Attachments need a connection');
    }
    const id = newId();
    const path = attachmentPath(id, file.name);
    await this.store.write(`trips/${dir}/${path}`, file, { rev: null });
    if (this.store.kind === 'dropbox') await kvSet(this.#fileKey(dir, path), file).catch(() => {});
    const record = { id, ownerType, ownerId, fileName: safeFileName(file.name), mimeType: file.type, size: file.size, path };
    await this.edit(dir, (t) => { t.attachments.push(record); });
    return record;
  }

  /** The attachment as a Blob. Files opened from Dropbox stay available offline. */
  async readAttachment(dir, attachment) {
    const key = this.#fileKey(dir, attachment.path);
    const cached = this.store.kind === 'dropbox' ? await kvGet(key) : null;
    if (cached) return cached;
    const file = await this.store.read(`trips/${dir}/${attachment.path}`);
    if (!file) throw new Error(`"${attachment.fileName}" is missing from the trip's attachments folder`);
    if (this.store.kind === 'dropbox') await kvSet(key, file.blob).catch(() => {});
    return file.blob;
  }

  /** Move attachment files to .trash/ after their records are gone. A failure only leaves a spare file. */
  async trashFiles(dir, paths) {
    for (const path of paths) {
      try { await this.store.trash(`trips/${dir}/${path}`, `${dir}-${path.split('/')[1]}`); } catch (e) { console.warn('Not moved to trash:', path, e); }
      await kvDel(this.#fileKey(dir, path));
    }
  }

  writeExport(dir, name, data) { return this.store.write(`trips/${dir}/exports/${name}`, data); }
}

async function inBatches(list, size, fn) {
  for (let i = 0; i < list.length; i += size) await Promise.all(list.slice(i, i + size).map(fn));
}
