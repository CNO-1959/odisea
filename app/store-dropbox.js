// Storage backend on the Dropbox HTTP API ("App folder" access), plus the browser sign-in.
// Same interface as store-folder.js. Paths are relative to Dropbox/Apps/<app name>/.

import { AuthError, ConflictError, OfflineError } from './errors.js';

const API = 'https://api.dropboxapi.com';
const CONTENT = 'https://content.dropboxapi.com';

// ---------- sign-in (OAuth code flow with PKCE; no secret, no server) ----------

const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = () => base64url(crypto.getRandomValues(new Uint8Array(48)));
const redirectUri = () => location.origin + location.pathname;

/** Leaves the page for Dropbox's consent screen; finishSignIn runs when it comes back. */
export async function startSignIn(appKey) {
  const verifier = random();
  const state = random();
  sessionStorage.setItem('dropbox-signin', JSON.stringify({ verifier, state }));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  location.assign(`https://www.dropbox.com/oauth2/authorize?${new URLSearchParams({
    client_id: appKey, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256',
    token_access_type: 'offline', redirect_uri: redirectUri(), state,
  })}`);
}

/** Exchange the ?code=… Dropbox sent back. Returns { refreshToken, accountId }, or null when there is no code. */
export async function finishSignIn(appKey) {
  const params = new URLSearchParams(location.search);
  if (!params.has('state') || !(params.has('code') || params.has('error'))) return null;
  const saved = JSON.parse(sessionStorage.getItem('dropbox-signin') ?? 'null');
  sessionStorage.removeItem('dropbox-signin');
  history.replaceState(null, '', location.pathname + location.hash);
  if (!saved || saved.state !== params.get('state')) throw new AuthError('The Dropbox sign-in did not match this page. Please try again.');
  if (params.has('error')) throw new AuthError('The Dropbox sign-in was cancelled.');
  const token = await tokenRequest({
    grant_type: 'authorization_code', code: params.get('code'), client_id: appKey, code_verifier: saved.verifier, redirect_uri: redirectUri(),
  });
  return { refreshToken: token.refresh_token, accountId: token.account_id };
}

async function tryFetch(fetchFn, url, options) {
  try { return await fetchFn(url, options); } catch { throw new OfflineError(); }
}

async function tokenRequest(fields, fetchFn = (...a) => fetch(...a)) {
  const res = await tryFetch(fetchFn, `${API}/oauth2/token`, { method: 'POST', body: new URLSearchParams(fields) });
  if (res.status === 400 || res.status === 401) throw new AuthError('Please sign in to Dropbox again');
  if (!res.ok) throw new OfflineError('Dropbox is not available');
  return res.json();
}

// ---------- files ----------

/** JSON for an HTTP header: everything outside ASCII escaped, as Dropbox asks. */
export const headerJson = (value) => JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

export class DropboxStore {
  #token = null;
  #expires = 0;
  #refreshing = null;

  constructor({ appKey, refreshToken, fetchFn = (...a) => fetch(...a) }) {
    Object.assign(this, { appKey, refreshToken, fetchFn, kind: 'dropbox', remote: true, label: 'Dropbox' });
  }

  async #accessToken() {
    if (this.#token && Date.now() < this.#expires) return this.#token;
    this.#refreshing ??= tokenRequest({ grant_type: 'refresh_token', refresh_token: this.refreshToken, client_id: this.appKey }, this.fetchFn)
      .then((t) => { this.#token = t.access_token; this.#expires = Date.now() + (t.expires_in - 120) * 1000; })
      .finally(() => { this.#refreshing = null; });
    await this.#refreshing;
    return this.#token;
  }

  /** One API call. Returns the Response, or { failure } with Dropbox's error summary for a 409. */
  async #call(url, options, retry = true) {
    const token = await this.#accessToken();
    const res = await tryFetch(this.fetchFn, url, { method: 'POST', ...options, headers: { ...options.headers, Authorization: `Bearer ${token}` } });
    if (res.ok) return res;
    if (res.status === 401) {
      this.#token = null;
      if (retry) return this.#call(url, options, false);
      throw new AuthError('Please sign in to Dropbox again');
    }
    if (res.status === 409) return { failure: (await res.json().catch(() => ({}))).error_summary ?? 'unknown error' };
    if (res.status === 429 || res.status >= 500) throw new OfflineError('Dropbox is busy');
    throw new Error(`Dropbox refused the request (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }

  #rpc(endpoint, arg) {
    return this.#call(`${API}/2/${endpoint}`, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(arg) });
  }

  async listTrips() {
    const entries = [];
    let res = await this.#rpc('files/list_folder', { path: '/trips', recursive: true, limit: 2000 });
    if (res.failure?.includes('not_found')) return [];
    for (;;) {
      if (res.failure) throw new Error(`Dropbox: ${res.failure}`);
      const page = await res.json();
      entries.push(...page.entries);
      if (!page.has_more) break;
      res = await this.#rpc('files/list_folder/continue', { cursor: page.cursor });
    }
    const trips = new Map();
    for (const e of entries) {
      const m = e['.tag'] === 'file' && /^\/trips\/([^/.][^/]*)\/([^/]+)$/i.exec(e.path_display);
      if (!m) continue;
      const isTrip = m[2] === 'trip.json';
      if (!isTrip && !/conflicted copy/i.test(m[2])) continue;
      if (!trips.has(m[1])) trips.set(m[1], { dir: m[1], rev: null, conflicts: [] });
      if (isTrip) trips.get(m[1]).rev = e.rev;
      else trips.get(m[1]).conflicts.push(m[2]);
    }
    return [...trips.values()];
  }

  async read(path) {
    const res = await this.#call(`${CONTENT}/2/files/download`, { headers: { 'Dropbox-API-Arg': headerJson({ path: `/${path}` }) } });
    if (res.failure?.includes('not_found')) return null;
    if (res.failure) throw new Error(`Dropbox: ${res.failure}`);
    const { rev } = JSON.parse(res.headers.get('dropbox-api-result'));
    return { blob: await res.blob(), rev };
  }

  async write(path, data, { rev } = {}) {
    const mode = rev === undefined ? 'overwrite' : rev === null ? 'add' : { '.tag': 'update', update: rev };
    const res = await this.#call(`${CONTENT}/2/files/upload`, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': headerJson({ path: `/${path}`, mode, autorename: false, mute: true, strict_conflict: rev !== undefined }),
      },
      body: data,
    });
    if (res.failure?.includes('conflict')) throw new ConflictError();
    if (res.failure?.includes('insufficient_space')) throw new Error('Your Dropbox is full');
    if (res.failure) throw new Error(`Dropbox: ${res.failure}`);
    return { rev: (await res.json()).rev };
  }

  async trash(path, name) {
    const res = await this.#rpc('files/move_v2', { from_path: `/${path}`, to_path: `/.trash/${name}`, autorename: true });
    if (res.failure && !res.failure.includes('not_found')) throw new Error(`Dropbox: ${res.failure}`);
  }
}
