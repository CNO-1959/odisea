// Storage backend on Odisea's own server (serve.py --root). Same interface as store-folder.js.

import { ConflictError, OfflineError } from './errors.js';

const HEADERS = { 'X-Odisea': '1' }; // the server refuses requests without it

/** A failed request, or one that Tailscale answers because the server is down, means "try later". */
async function call(path, options = {}, timeoutMs = 60000) {
  let res;
  try {
    res = await fetch(path, { ...options, headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  } catch { throw new OfflineError('The server cannot be reached'); }
  if (res.ok || res.status === 404) return res;
  if (res.status === 409) throw new ConflictError();
  if (res.status >= 502 && res.status <= 504) throw new OfflineError('The server cannot be reached');
  const { error } = await res.json().catch(() => ({}));
  throw new Error(error ?? `The server refused the request (${res.status})`);
}

/**
 * What this page's server offers: its details in server mode, null when it only delivers the
 * app, undefined when it cannot be reached.
 */
export async function serverInfo() {
  try {
    const res = await call('api/info', {}, 5000);
    const info = res.ok ? await res.json().catch(() => null) : null;
    return info?.app === 'odisea' ? info : null;
  } catch (e) { return e instanceof OfflineError ? undefined : null; }
}

const query = (fields) => new URLSearchParams(fields);

export class ServerStore {
  constructor(info) { Object.assign(this, { kind: 'server', remote: true, label: info.computer, folder: info.folder }); }

  async listTrips() {
    const res = await call('api/trips');
    if (!res.ok) throw new OfflineError('The server no longer offers a trips folder'); // keep the copies we have
    return res.json();
  }

  async read(path) {
    const res = await call(`api/file?${query({ path })}`);
    if (!res.ok) return null;
    try { return { blob: await res.blob(), rev: res.headers.get('X-Rev') }; } catch { throw new OfflineError(); }
  }

  async write(path, data, { rev } = {}) {
    const res = await call(`api/file?${query({ path, rev: rev === undefined ? 'any' : rev ?? 'new' })}`, { method: 'PUT', body: data });
    if (!res.ok) throw new OfflineError('The server no longer offers a trips folder');
    return res.json();
  }

  async trash(path, name) {
    const res = await call(`api/trash?${query({ path, name })}`, { method: 'POST', body: '' });
    if (!res.ok) throw new OfflineError('The server no longer offers a trips folder');
  }
}
