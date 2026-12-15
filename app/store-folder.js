// Storage backend on a FileSystemDirectoryHandle: the local copy of the Dropbox folder.
// The same code runs on Chrome's origin-private file system (the tests and the demo trip).
//
// Backend interface (paths are relative to the chosen folder):
//   listTrips()                 → [{ dir, rev, conflicts: [file names] }]; rev null = no trip.json
//   read(path)                  → { blob, rev }, or null when there is no such file
//   write(path, data, { rev })  → { rev }. rev: string = only over that version,
//                                 null = only as a new file, undefined = always
//   trash(path, name)           → move a file or folder to .trash/name
//   kind, label, remote         → remote: files are kept in the browser too, for use without a connection

import { AuthError, ConflictError } from './errors.js';

// Errors Chrome reports while Dropbox or a virus scanner has the file open. They pass.
const BUSY = new Set(['InvalidStateError', 'NoModificationAllowedError', 'NotReadableError', 'InvalidModificationError']);
const RETRY_MS = [250, 750, 2000];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const revOf = (file) => `${file.lastModified}-${file.size}`;
const isMissing = (e) => e.name === 'NotFoundError';

async function guard(fn) {
  try { return await fn(); } catch (e) {
    if (e.name === 'NotAllowedError' || e.name === 'SecurityError') throw new AuthError('The browser needs your permission for the folder again');
    throw e;
  }
}

async function writeHandle(handle, data) {
  for (let attempt = 0; ; attempt++) {
    let w;
    try {
      w = await handle.createWritable();
      await w.write(data);
      await w.close();
      return;
    } catch (e) {
      try { await w?.abort(); } catch { /* already closed */ }
      if (!BUSY.has(e.name) || attempt >= RETRY_MS.length) throw e;
      await sleep(RETRY_MS[attempt]);
    }
  }
}

async function copyDir(from, to) {
  for await (const [name, h] of from.entries()) {
    if (h.kind === 'directory') await copyDir(h, await to.getDirectoryHandle(name, { create: true }));
    else await writeHandle(await to.getFileHandle(name, { create: true }), await h.getFile());
  }
}

export class FolderStore {
  constructor(root) { this.root = root; this.kind = 'folder'; this.label = root.name; }

  async #dir(segments, create = false) {
    let dir = this.root;
    for (const s of segments) dir = await dir.getDirectoryHandle(s, { create });
    return dir;
  }

  async #file(path) {
    const seg = path.split('/');
    const name = seg.pop();
    try { return await (await this.#dir(seg)).getFileHandle(name); } catch (e) {
      if (isMissing(e)) return null;
      throw e;
    }
  }

  listTrips() {
    return guard(async () => {
      await this.root.keys().next(); // a folder that is gone must not look like "no trips"
      let trips;
      try { trips = await this.#dir(['trips']); } catch (e) { if (isMissing(e)) return []; throw e; }
      const out = [];
      for await (const [dir, handle] of trips.entries()) {
        if (handle.kind !== 'directory' || dir.startsWith('.')) continue;
        let rev = null;
        const conflicts = [];
        for await (const [name, h] of handle.entries()) {
          if (h.kind !== 'file') continue;
          if (name === 'trip.json') rev = revOf(await h.getFile());
          else if (/conflicted copy/i.test(name)) conflicts.push(name);
        }
        if (rev || conflicts.length) out.push({ dir, rev, conflicts });
      }
      return out;
    });
  }

  read(path) {
    return guard(async () => {
      const file = await (await this.#file(path))?.getFile();
      return file ? { blob: file, rev: revOf(file) } : null;
    });
  }

  write(path, data, { rev } = {}) {
    return guard(async () => {
      const existing = await this.#file(path);
      if (rev !== undefined) {
        const now = existing ? revOf(await existing.getFile()) : null;
        if (now !== rev) throw new ConflictError();
      }
      const seg = path.split('/');
      const name = seg.pop();
      const handle = existing ?? await (await this.#dir(seg, true)).getFileHandle(name, { create: true });
      try {
        await writeHandle(handle, data);
      } catch (e) {
        if (!existing) await this.#dir(seg).then((d) => d.removeEntry(name)).catch(() => {}); // no empty leftovers
        throw e;
      }
      return { rev: revOf(await handle.getFile()) };
    });
  }

  /** Copies first and removes the original last, so a failure never loses a file. */
  trash(path, wanted) {
    return guard(async () => {
      const seg = path.split('/');
      const name = seg.pop();
      let handle = null;
      let parent;
      try {
        parent = await this.#dir(seg);
        for await (const [key, h] of parent.entries()) if (key === name) handle = h;
      } catch (e) { if (!isMissing(e)) throw e; }
      if (!handle) return;

      const bin = await this.#dir(['.trash'], true);
      const taken = new Set();
      for await (const key of bin.keys()) taken.add(key.toLowerCase());
      let target = wanted;
      for (let n = 2; taken.has(target.toLowerCase()); n++) target = `${n}-${wanted}`;

      if (handle.kind === 'file') await writeHandle(await bin.getFileHandle(target, { create: true }), await handle.getFile());
      else await copyDir(handle, await bin.getDirectoryHandle(target, { create: true }));
      await parent.removeEntry(name, { recursive: true });
    });
  }
}
