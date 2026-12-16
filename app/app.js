// Screens and wiring. Addresses: #/ · #/trip/<folder> · #/trip/<folder>/day/<date|unscheduled> · #/trip/<folder>/print

import { DROPBOX_APP_KEY } from './config.js';
import { choose, confirmDelete, dateText, download, formDialog, h, lines, pickFrom, toast } from './dom.js';
import { AuthError } from './errors.js';
import { costText, exportName, timeText, toMarkdown, toPrintView } from './export.js';
import { kvClear, kvDel, kvGet, kvSet } from './kv.js';
import * as M from './model.js';
import { TripRepo } from './repo.js';
import { sampleTrip } from './sample.js';
import { finishSignIn, startSignIn, DropboxStore } from './store-dropbox.js';
import { FolderStore } from './store-folder.js';
import { serverInfo, ServerStore } from './store-server.js';
import { makeZip } from './zip.js';

const main = document.getElementById('main');
const crumbs = document.getElementById('crumbs');
const statusButton = document.getElementById('status');
const hero = document.getElementById('hero');
const heroLine = document.getElementById('hero-line');
const DEMO = new URLSearchParams(location.search).has('demo');
const canPickFolder = 'showDirectoryPicker' in window;

let repo = null;
let conn = null; // { kind: 'folder', handle, space } | { kind: 'dropbox', refreshToken, space } | { kind: 'server', space } | { kind: 'demo', space }
let lastSync = 0;
let dragging = false;
let selecting = null; // the ids ticked in a day's select mode, or null outside it

/** Run a user action; failures become a message instead of a silent console error. */
const act = (fn) => async (...args) => {
  try { await fn(...args); } catch (e) {
    if (e.name === 'AbortError') return; // a closed file or folder picker
    console.error(e);
    toast(e.message, 'bad');
  }
};

// ---------- storage connection ----------

async function openRepo(store, connection) {
  conn = connection;
  repo = new TripRepo(store, connection.space, askConflict);
  repo.addEventListener('change', onRepoChange);
  repo.addEventListener('moved', ({ detail }) => {
    if (location.hash.startsWith(`#/trip/${encodeURIComponent(detail.from)}`)) go('trip', detail.to);
  });
  await repo.init();
  render();
  await sync();
}

async function sync() {
  if (!repo) return;
  lastSync = Date.now();
  await repo.sync();
}

const pickFolder = act(async () => {
  const handle = await window.showDirectoryPicker({ id: 'trips', mode: 'readwrite' });
  const old = await kvGet('connection');
  const same = old?.kind === 'folder' && await old.handle.isSameEntry(handle);
  const connection = { kind: 'folder', handle, space: same ? old.space : `folder-${M.newId()}` };
  await kvSet('connection', connection);
  await openRepo(new FolderStore(handle), connection);
});

const reconnect = act(async () => {
  if (conn.kind === 'dropbox') { await startSignIn(DROPBOX_APP_KEY); return; }
  if (await conn.handle.requestPermission({ mode: 'readwrite' }) !== 'granted') throw new AuthError('Without permission the app cannot read the folder');
  if (repo) await sync(); else await openRepo(new FolderStore(conn.handle), conn);
});

const disconnect = act(async () => {
  const body = ['Your trips stay where they are. Only this browser’s copy and sign-in are removed.'];
  if (repo?.hasUnsaved()) body.unshift('Some changes are not saved to the storage yet and will be lost.');
  if (!await confirmDelete('Disconnect this browser?', body, 'Disconnect')) return;
  await kvDel('connection');
  if (repo) { await kvClear(`trip:${repo.space}:`); await kvClear(`file:${repo.space}:`); }
  location.assign(location.pathname);
});

const resetDemo = act(async () => {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry('demo', { recursive: true }).catch(() => {});
  await kvClear('trip:demo:');
  location.assign(`${location.pathname}?demo`);
  location.reload();
});

async function start() {
  if (DEMO) {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('demo', { create: true });
    await openRepo(new FolderStore(root), { kind: 'demo', space: 'demo' });
    if (repo.state === 'ok' && !repo.trips().length) await addSample();
    return;
  }
  // Server mode: the server that delivers this page also holds the trips. When it cannot be
  // reached, the details remembered from last time open this device's copy.
  const answer = await serverInfo();
  if (answer) await kvSet('server', answer);
  if (answer === null) await kvDel('server');
  const server = answer === undefined ? await kvGet('server') : answer;
  if (server) {
    await openRepo(new ServerStore(server), { kind: 'server', space: `server-${server.id}` });
    return;
  }
  if (DROPBOX_APP_KEY) {
    try {
      const signedIn = await finishSignIn(DROPBOX_APP_KEY);
      if (signedIn) await kvSet('connection', { kind: 'dropbox', refreshToken: signedIn.refreshToken, space: `dropbox-${signedIn.accountId}` });
    } catch (e) { toast(e.message, 'bad'); }
  }
  conn = await kvGet('connection') ?? null;
  if (conn?.kind === 'dropbox') {
    await openRepo(new DropboxStore({ appKey: DROPBOX_APP_KEY, refreshToken: conn.refreshToken }), conn);
  } else if (conn && await conn.handle.queryPermission({ mode: 'readwrite' }) === 'granted') {
    await openRepo(new FolderStore(conn.handle), conn);
  } else render();
}

async function addSample() {
  const trip = sampleTrip();
  const dir = await repo.create(trip);
  await repo.settled();
  const flight = trip.activities.find((a) => a.title.startsWith('Arrive'));
  await repo.addAttachment(dir, 'activity', flight.id, new File(['Sample ticket\nLisbon, 3 May 2027\n'], 'flight-ticket.txt', { type: 'text/plain' }));
}

// ---------- conflicts ----------

function differences(mine, theirs) {
  const out = [];
  if (['name', 'destination', 'startDate', 'endDate', 'notes'].some((k) => mine[k] !== theirs[k])) out.push('Trip details differ');
  const compare = (key, id, label) => {
    const other = new Map(theirs[key].map((x) => [x[id], x]));
    for (const x of mine[key]) {
      const y = other.get(x[id]);
      other.delete(x[id]);
      if (!y) out.push(`Only in this version: ${label(x)}`);
      else if (JSON.stringify(x) !== JSON.stringify(y)) out.push(`Different: ${label(x)}`);
    }
    for (const y of other.values()) out.push(`Only in the other version: ${label(y)}`);
  };
  compare('activities', 'id', (a) => a.title);
  compare('flights', 'id', (f) => `flight ${M.flightRoute(f)}`);
  compare('stays', 'id', (s) => s.name);
  compare('dayNotes', 'date', (d) => `notes for ${M.dayDate(d.date)}`);
  compare('attachments', 'id', (a) => a.fileName);
  return out;
}

const savedAt = (trip) => new Date(trip.updatedAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

function askConflict(mine, theirs) {
  if (!theirs) {
    return choose(`"${mine.name}" was deleted elsewhere`, 'You changed this trip here, but it was deleted on another device.', [
      { value: 'theirs', label: 'Delete it here too', class: 'danger' }, { value: 'mine', label: 'Keep my version', class: '' },
    ], { dismissable: false });
  }
  const diff = differences(mine, theirs);
  return choose(`"${mine.name}" was also changed elsewhere`, [
    `This version: ${savedAt(mine)}. The other version: ${savedAt(theirs)}.`,
    h('ul', { class: 'diff' }, diff.slice(0, 12).map((d) => h('li', {}, d)), diff.length > 12 && h('li', {}, `and ${diff.length - 12} more`)),
    'The version you do not choose is kept in the trip’s "conflicts" folder.',
  ], [{ value: 'theirs', label: 'Use the other version' }, { value: 'mine', label: 'Keep this version', class: '' }], { wide: true, dismissable: false });
}

// ---------- routing and rendering ----------

const href = (...parts) => `#/${parts.map(encodeURIComponent).join('/')}`;
const go = (...parts) => { location.hash = href(...parts); };
const route = () => location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });

let shownRoute = null;
let shownTrip = null;

function render() {
  if (dragging) return;
  const focused = document.activeElement?.dataset?.key;
  const [section, dir, page, arg] = route();
  const trip = section === 'trip' && repo ? repo.get(dir) : null;
  const printing = Boolean(trip) && page === 'print';
  document.body.classList.toggle('printing', printing);
  // While printing, the title is the file name the browser suggests for the PDF.
  document.title = trip ? (printing ? M.safeFileName(`${trip.name} ${M.dateRange(trip.startDate, trip.endDate)}`) : trip.name) : 'Odisea';

  let view;
  if (!repo) view = startScreen();
  else if (trip && page === 'day') view = dayScreen(dir, trip, arg);
  else if (printing) view = printScreen(dir, trip);
  else if (trip) view = tripScreen(dir, trip);
  else if (section === 'trip') view = missingScreen();
  else view = listScreen();
  crumbs.replaceChildren(...(trip ? [h('span', { class: 'sep' }, '›'), h('a', { href: href('trip', dir) }, trip.name)] : []));
  main.replaceChildren(...[view].flat());
  const home = !repo || section !== 'trip';
  document.body.classList.toggle('home', home);
  hero.hidden = !home;
  if (home) heroLine.replaceChildren(...nextTrip());
  renderStatus();

  if (location.hash !== shownRoute) window.scrollTo(0, 0);
  else if (focused) main.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
  shownRoute = location.hash;
  shownTrip = trip;
}

function onRepoChange() {
  const [section, dir] = route();
  // Only the status changes while saving; leave the page alone unless its data did.
  if (section === 'trip' && shownTrip && repo.get(dir) === shownTrip) renderStatus();
  else render();
}

function renderStatus() {
  statusButton.hidden = !repo;
  if (!repo) return;
  const where = { demo: 'Demo, only in this browser', folder: `Saved in ${repo.store.label}`, server: `Saved on ${repo.store.label}`, dropbox: 'Saved in Dropbox' }[conn.kind];
  const waiting = repo.hasUnsaved();
  const text = {
    loading: 'Loading…', saving: 'Saving…', ok: where,
    offline: waiting ? 'Offline, changes waiting' : 'Offline copy',
    auth: 'Access needed', error: waiting ? 'Not saved' : 'Problem',
  }[repo.state];
  statusButton.textContent = text;
  statusButton.className = `status ${repo.state}`;
}

const showStorage = act(async () => {
  const about = {
    demo: 'This is a demo trip. It is kept only in this browser and is not saved to Dropbox.',
    folder: `Trips are saved as files in the folder "${repo.store.label}". The Dropbox app uploads them if the folder is inside your Dropbox.`,
    server: `Trips are saved as files on ${repo.store.label}, in the folder "${repo.store.folder}". This device keeps a copy for when ${repo.store.label} cannot be reached.`,
    dropbox: 'Trips are saved as files in your Dropbox, in the app’s own folder.',
  }[conn.kind];
  const pick = await choose('Storage', [about, repo.message && h('p', { class: 'form-error' }, repo.message)].filter(Boolean), [
    ...(conn.kind === 'demo' ? [{ value: 'reset', label: 'Reset demo' }, { value: 'leave', label: 'Leave demo' }] : []),
    ...(conn.kind === 'folder' || conn.kind === 'dropbox' ? [{ value: 'disconnect', label: 'Disconnect' }] : []),
    repo.state === 'auth' ? { value: 'reconnect', label: 'Reconnect', class: '' } : { value: 'sync', label: 'Check for changes', class: '' },
  ]);
  if (pick === 'sync') await sync();
  if (pick === 'reconnect') await reconnect();
  if (pick === 'disconnect') await disconnect();
  if (pick === 'reset') await resetDemo();
  if (pick === 'leave') location.assign(location.pathname);
});

// ---------- start ----------

function startScreen() {
  const waiting = conn?.kind === 'folder';
  return h('section', { class: 'start' },
    waiting
      ? [h('p', {}, `The browser asks once more before the app may use the folder "${conn.handle.name}".`), h('button', { onclick: reconnect }, 'Open my trips')]
      : h('p', {}, 'Every trip is saved as plain files in a folder you choose.'),
    canPickFolder && h('div', { class: 'choice' },
      h('button', { class: waiting ? 'secondary' : '', onclick: pickFolder }, waiting ? 'Choose another folder' : 'Choose a folder'),
      h('p', { class: 'muted' }, 'On this computer. Pick a folder inside your Dropbox to have it uploaded.')),
    DROPBOX_APP_KEY && h('div', { class: 'choice' },
      h('button', { class: canPickFolder ? 'secondary' : '', onclick: act(() => startSignIn(DROPBOX_APP_KEY)) }, 'Sign in to Dropbox'),
      h('p', { class: 'muted' }, 'For the phone, or a computer without the Dropbox app.')),
    !canPickFolder && !DROPBOX_APP_KEY && h('p', { class: 'form-error' }, 'This browser cannot open folders. Use Chrome or Edge on a computer.'),
    h('div', { class: 'choice' }, h('a', { href: `${location.pathname}?demo` }, 'Try it with a sample trip')));
}

const missingScreen = () => h('section', { class: 'empty' }, h('p', {}, repo.state === 'loading' ? 'Loading…' : 'This trip is not here. It may have been deleted.'), h('a', { href: '#/' }, 'All trips'));

// ---------- trip list ----------

/** The line under the name on the landing page: the trip under way, else the next one. */
function nextTrip() {
  const today = M.today();
  const next = (repo?.trips() ?? []).filter(({ trip }) => trip.endDate >= today)
    .sort((a, b) => a.trip.startDate.localeCompare(b.trip.startDate))[0];
  if (!next) return ['Plan each trip day by day.'];
  const { dir, trip } = next;
  const days = M.daysBetween(today, trip.startDate);
  const when = days > 1 ? `in ${days} days` : days === 1 ? 'tomorrow' : `day ${1 - days} of ${M.tripDays(trip).length}`;
  return [h('a', { href: days > 0 ? href('trip', dir) : href('trip', dir, 'day', today) }, trip.name), ` ${when}`];
}

const tripFields = [
  { name: 'name', label: 'Name' },
  { name: 'destination', label: 'Destination' },
  { name: 'startDate', label: 'Start date', type: 'date', half: true },
  { name: 'endDate', label: 'End date', type: 'date', half: true, dayAfter: 'startDate' },
  { name: 'notes', label: 'Notes', type: 'textarea' },
];

const addTrip = act(async () => {
  const values = await formDialog({ title: 'New trip', fields: tripFields, check: M.checkTrip, saveLabel: 'Create trip' });
  if (values) go('trip', await repo.create(M.newTrip(values)));
});

const importTrip = act(async (file) => {
  const trip = M.parseTrip(await file.text());
  const lost = trip.attachments.length;
  const now = new Date().toISOString();
  Object.assign(trip, { id: M.newId(), attachments: [], createdAt: trip.createdAt || now, updatedAt: now });
  go('trip', await repo.create(trip));
  toast(lost ? `Imported without its ${lost} attached file${lost > 1 ? 's' : ''}: a trip.json holds only their names.` : 'Trip imported');
});

async function deleteTrip(dir, trip) {
  if (!await confirmDelete(`Delete "${trip.name}"?`, 'The trip and its attachments move to the ".trash" folder in your storage.')) return;
  await repo.remove(dir);
  toast(`"${trip.name}" moved to .trash`);
  if (route()[0]) go();
}

function listScreen() {
  const trips = repo.trips();
  const today = M.today();
  const past = trips.filter(({ trip }) => trip.endDate < today).reverse();
  const upcoming = trips.filter(({ trip }) => trip.endDate >= today);
  const card = ({ dir, trip, dirty }) => h('li', { class: 'card trip-card' },
    h('a', { href: href('trip', dir), 'data-key': dir },
      h('strong', {}, trip.name),
      h('span', {}, M.dateRange(trip.startDate, trip.endDate)),
      h('span', { class: 'muted' }, trip.destination || `${M.tripDays(trip).length} days`),
      dirty && h('span', { class: 'badge' }, 'Not uploaded yet')),
    h('button', { class: 'small secondary', 'aria-label': `Delete ${trip.name}`, onclick: act(() => deleteTrip(dir, trip)) }, 'Delete'));
  const picker = h('input', { type: 'file', accept: '.json,application/json', hidden: true, onchange: () => { if (picker.files[0]) importTrip(picker.files[0]); picker.value = ''; } });

  return [
    h('div', { class: 'page-head' }, h('h2', {}, 'Trips'), h('span', { class: 'spacer' }),
      h('button', { class: 'secondary', onclick: () => picker.click() }, 'Import'), picker,
      h('button', { onclick: addTrip }, 'New trip')),
    repo.problems.length > 0 && h('div', { class: 'notice' }, h('strong', {}, 'Needs attention'), h('ul', {}, repo.problems.map((p) => h('li', {}, h('code', {}, p.where), ` ${p.reason}`)))),
    !trips.length && h('div', { class: 'empty' }, repo.state === 'loading'
      ? h('p', {}, 'Loading trips…')
      : [h('p', {}, 'No trips yet. Create one with its dates, then fill in each day.'), h('button', { onclick: addTrip }, 'New trip')]),
    upcoming.length > 0 && h('ul', { class: 'cards' }, upcoming.map(card)),
    past.length > 0 && [h('h2', {}, 'Past trips'), h('ul', { class: 'cards' }, past.map(card))],
  ].flat().filter(Boolean);
}

// ---------- attachments ----------

// Types a browser shows without running anything from the file. Everything else is downloaded.
const VIEWABLE = /^(application\/pdf|image\/(png|jpeg|gif|webp|avif|bmp)|text\/plain)$/;

const openAttachment = (dir, a) => act(async () => {
  const viewable = VIEWABLE.test(a.mimeType);
  const tab = viewable ? window.open('', '_blank') : null; // before any await, or the pop-up is blocked
  try {
    const blob = await repo.readAttachment(dir, a);
    if (!tab) { download(a.fileName, blob); return; }
    const url = URL.createObjectURL(new Blob([blob], { type: a.mimeType === 'text/plain' ? 'text/plain;charset=utf-8' : a.mimeType }));
    tab.location.href = url;
    setTimeout(() => URL.revokeObjectURL(url), 600000);
  } catch (e) { tab?.close(); throw e; }
})();

async function addFiles(dir, ownerType, ownerId, files) {
  for (const file of files) {
    try { await repo.addAttachment(dir, ownerType, ownerId, file); } catch (e) { console.error(e); toast(`${file.name} was not attached: ${e.message}`, 'bad'); }
  }
  render();
}

async function removeFiles(dir, ids) {
  const gone = repo.get(dir).attachments.filter((a) => ids.includes(a.id));
  if (!gone.length) return;
  await repo.edit(dir, (t) => { t.attachments = t.attachments.filter((a) => !ids.includes(a.id)); });
  await repo.settled();
  await repo.trashFiles(dir, gone.map((a) => a.path));
}

const fileLinks = (dir, files) => files.length > 0 && h('p', { class: 'file-links' }, files.map((a) => h('button', { class: 'link', title: `Open (${M.fileSize(a.size ?? 0)})`, onclick: () => openAttachment(dir, a) }, a.fileName)));

/** The attachments of a trip or a day: open, download, remove, add. */
function filesPanel(dir, trip, ownerType, ownerId) {
  const files = M.attachmentsOf(trip, ownerType, ownerId);
  const picker = h('input', { type: 'file', multiple: true, hidden: true, onchange: () => addFiles(dir, ownerType, ownerId, [...picker.files]) });
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, 'Attachments'), h('button', { class: 'small secondary', onclick: () => picker.click() }, 'Add files'), picker),
    files.length
      ? h('ul', { class: 'files' }, files.map((a) => h('li', {},
        h('button', { class: 'link file-name', onclick: () => openAttachment(dir, a) }, a.fileName),
        h('span', { class: 'muted' }, M.fileSize(a.size ?? 0)),
        h('button', { class: 'small secondary', 'aria-label': `Download ${a.fileName}`, onclick: act(async () => download(a.fileName, await repo.readAttachment(dir, a))) }, 'Download'),
        h('button', { class: 'small secondary', 'aria-label': `Remove ${a.fileName}`, onclick: act(async () => {
          if (!await confirmDelete(`Remove "${a.fileName}"?`, 'The file moves to the ".trash" folder in your storage.', 'Remove')) return;
          await removeFiles(dir, [a.id]);
          render();
        }) }, 'Remove'))))
      : h('p', { class: 'muted' }, 'Tickets, bookings or photos, up to 10 MB each.'));
}

// ---------- edit panels ----------

/** Shared by activities, flights and stays: show the form, then save, delete, and store the files. */
async function editItem(dir, type, item, { title, fields, values, check, prepare, put, what }) {
  const isNew = !item.id;
  const existing = isNew ? [] : M.attachmentsOf(repo.get(dir), type, item.id);
  const result = await formDialog({
    title, values, check: (v) => check(prepare(v)), deleteLabel: isNew ? null : 'Delete',
    fields: [...fields, { name: 'files', label: 'Attachments', type: 'files', existing }],
  });
  if (!result) return;
  if (result === 'delete') {
    if (!await confirmDelete(`Delete "${what}"?`, existing.length ? 'Its attachments move to the ".trash" folder.' : 'This cannot be undone.')) return;
    const paths = await repo.edit(dir, (t) => M.removeItem(t, type, item.id));
    render();
    await repo.settled();
    await repo.trashFiles(dir, paths);
    return;
  }
  const { newFiles, removedFiles, ...rest } = result;
  const id = item.id ?? M.newId();
  await repo.edit(dir, (t) => put(t, { ...prepare(rest), id }));
  render();
  if (removedFiles.length) await removeFiles(dir, removedFiles);
  if (newFiles.length) await addFiles(dir, type, id, newFiles);
}

const editActivity = act(async (dir, activity) => {
  const trip = repo.get(dir);
  const before = M.places(trip);
  const lastCurrency = trip.activities.findLast((a) => a.currency)?.currency ?? 'EUR';
  const days = M.tripDays(trip).map(({ n, date }) => ({ value: date, label: `Day ${n}, ${M.dayDate(date)}`, class: M.isSunday(date) ? 'sunday' : '' }));
  const outside = activity.date && !M.inTrip(trip, activity.date);
  await editItem(dir, 'activity', activity, {
    title: activity.id ? 'Edit activity' : 'New activity',
    what: activity.title,
    values: { ...activity, date: activity.date ?? '', currency: activity.currency || lastCurrency },
    fields: [
      { name: 'title', label: 'Title' },
      { name: 'date', label: 'Day', type: 'select', options: [...days, outside && { value: activity.date, label: `Unscheduled (was ${M.dayDate(activity.date)})` }, { value: '', label: 'Unscheduled' }].filter(Boolean) },
      { name: 'startTime', label: 'Start', type: 'time', half: true },
      { name: 'endTime', label: 'End', type: 'time', half: true },
      { name: 'place', label: 'Place' },
      { name: 'url', label: 'Link', type: 'url' },
      { name: 'cost', label: 'Cost', inputmode: 'decimal', half: true },
      { name: 'currency', label: 'Currency', half: true },
      { name: 'notes', label: 'Notes', type: 'textarea' },
    ],
    prepare: (v) => ({ ...v, date: v.date || null, url: M.tidyUrl(v.url), currency: v.cost ? v.currency : '' }),
    check: M.checkActivity,
    put: M.putActivity,
  });
  const now = repo.get(dir).activities.find((a) => a.id === activity.id);
  if (now && now.date !== before.get(now.id)?.date) offerUndo(dir, `"${now.title}" moved to ${dayName(dir, now.date)}.`, (t) => M.restorePlaces(t, before));
});

const editStay = act(async (dir, stay) => {
  await editItem(dir, 'stay', stay, {
    title: stay.id ? 'Edit stay' : 'New stay',
    what: stay.name,
    values: stay,
    fields: [
      { name: 'name', label: 'Name' },
      { name: 'checkIn', label: 'Check-in', type: 'date', half: true },
      { name: 'checkOut', label: 'Check-out', type: 'date', half: true, dayAfter: 'checkIn' },
      { name: 'address', label: 'Address' },
      { name: 'bookingRef', label: 'Booking reference', half: true },
      { name: 'phone', label: 'Phone', type: 'tel', half: true },
      { name: 'url', label: 'Link', type: 'url' },
      { name: 'notes', label: 'Notes', type: 'textarea' },
    ],
    prepare: (v) => ({ ...v, url: M.tidyUrl(v.url) }),
    check: M.checkStay,
    put: M.putStay,
  });
});

const editFlight = act(async (dir, flight) => {
  await editItem(dir, 'flight', flight, {
    title: flight.id ? 'Edit flight' : 'New flight',
    what: flight.id && M.flightRoute(flight),
    values: flight,
    fields: [
      { name: 'from', label: 'From', placeholder: 'City or airport', half: true },
      { name: 'to', label: 'To', placeholder: 'City or airport', half: true },
      { name: 'departDate', label: 'Departure date', type: 'date', half: true },
      { name: 'departTime', label: 'Departure, local time', type: 'time', half: true },
      { name: 'arriveDate', label: 'Arrival date', type: 'date', half: true, sameDay: 'departDate' },
      { name: 'arriveTime', label: 'Arrival, local time', type: 'time', half: true },
      { name: 'airline', label: 'Airline', half: true },
      { name: 'number', label: 'Flight number', half: true },
      { name: 'seat', label: 'Seat', half: true },
      { name: 'bookingRef', label: 'Booking reference', half: true },
      { name: 'url', label: 'Link', type: 'url' },
      { name: 'notes', label: 'Notes', type: 'textarea' },
    ],
    prepare: (v) => ({ ...v, url: M.tidyUrl(v.url) }),
    check: M.checkFlight,
    put: M.putFlight,
  });
});

/** The first flight is usually on the first day, and the next one the flight home. */
function newFlight(trip, date = trip.flights.length ? trip.endDate : trip.startDate) {
  return { departDate: date, arriveDate: date };
}

/** A new stay starts where the last one ends. */
function newStay(trip, from) {
  const last = M.sortedStays(trip).at(-1);
  const checkIn = from ?? (last && last.checkOut < trip.endDate ? last.checkOut : trip.startDate);
  return { checkIn, checkOut: checkIn < trip.endDate ? trip.endDate : M.addDays(checkIn, 1) };
}

const editTrip = act(async (dir) => {
  const values = await formDialog({ title: 'Edit trip', fields: tripFields, values: repo.get(dir), check: M.checkTrip });
  if (!values) return;
  const before = M.unscheduled(repo.get(dir)).length;
  await repo.edit(dir, (t) => { Object.assign(t, values); });
  render();
  const moved = M.unscheduled(repo.get(dir)).length - before;
  if (moved > 0) toast(`${moved} ${moved === 1 ? 'activity is' : 'activities are'} outside the new dates and now under Unscheduled.`);
});

const editDayNote = act(async (dir, date) => {
  const values = await formDialog({
    title: dateText(date), values: M.dayNote(repo.get(dir), date),
    fields: [{ name: 'title', label: 'Title' }, { name: 'notes', label: 'Notes', type: 'textarea' }],
  });
  if (!values) return;
  await repo.edit(dir, (t) => M.putDayNote(t, date, values));
  render();
});

// ---------- trip overview ----------

const PLANE = '\u2708\ufe0e'; // the plane sign as text, not as a coloured emoji

/** One month of the trip. The overview shows every month the trip touches, so no trip day is ever hidden. */
function calendar(dir, trip, month) {
  const today = M.today();

  const cell = (date) => {
    if (date.slice(0, 7) !== month) return h('td', { class: 'other' });
    const number = h('span', { class: M.isSunday(date) ? 'num sunday' : 'num' }, Number(date.slice(8)));
    const classes = [date === today && 'today'];
    const stays = M.staysOnNight(trip, date);
    if (stays.length) classes.push('night');
    if (!M.inTrip(trip, date)) return h('td', { class: classes.filter(Boolean).join(' ') }, h('div', {}, number));
    const activities = M.activitiesOn(trip, date);
    const flights = M.flightsOn(trip, date);
    const items = [
      ...flights.map((f) => `${PLANE} ${f.to}`),
      ...activities.map((a) => a.title),
    ];
    classes.push('trip-day');
    const label = [M.dayDate(date), ...flights.map((f) => `flight ${M.flightRoute(f)}`), `${activities.length} activities`, ...stays.map((s) => `staying at ${s.name}`)].join(', ');
    return h('td', { class: classes.filter(Boolean).join(' ') },
      h('a', { href: href('trip', dir, 'day', date), 'aria-label': label, 'data-key': `cal-${date}` }, number,
        items.slice(0, 2).map((text) => h('span', { class: 'item' }, text)),
        items.length > 2 && h('span', { class: 'item muted' }, `+${items.length - 2} more`),
        items.length > 0 && h('span', { class: 'dot' }, [flights.length > 0 && PLANE, activities.length > 0 && activities.length].filter(Boolean).join(' ')),
        stays.length > 0 && h('span', { class: 'night-bar' }, stays.some((s) => s.checkIn === date) || date.endsWith('-01') || M.weekdayIndex(date) === 0 ? stays.map((s) => s.name).join(', ') : '')));
  };

  return h('section', { class: 'card calendar' },
    h('div', { class: 'card-head' }, h('h2', {}, M.monthName(month))),
    h('table', {},
      h('thead', {}, h('tr', {}, M.WEEKDAYS.map((d) => h('th', { scope: 'col', class: d === 'Sun' ? 'sunday' : '' }, d)))),
      h('tbody', {}, M.monthGrid(month).map((week) => h('tr', {}, week.map(cell))))));
}

function dayList(dir, trip) {
  const loose = M.unscheduled(trip).length;
  return h('section', { class: 'card' }, h('h2', {}, 'Days'),
    h('ol', { class: 'day-list' },
      M.tripDays(trip).map(({ n, date }) => {
        const activities = M.activitiesOn(trip, date);
        const summary = [
          ...M.flightsOn(trip, date).map((f) => (f.departDate === date ? `Flight to ${f.to}` : `Arrive in ${f.to}`)),
          M.dayNote(trip, date).title || activities.map((a) => a.title).join(', '),
        ].filter(Boolean).join(', ');
        return h('li', { class: date === M.today() ? 'today' : '' }, h('a', { href: href('trip', dir, 'day', date) },
          h('strong', {}, `Day ${n}`), h('span', { class: 'when' }, dateText(date)), h('span', { class: summary ? 'summary' : 'summary muted' }, summary || 'Nothing planned')));
      }),
      h('li', {}, h('a', { href: href('trip', dir, 'day', 'unscheduled') }, h('strong', {}, 'Unscheduled'), h('span', { class: 'when' }), h('span', { class: 'summary muted' }, loose ? `${loose} ${loose === 1 ? 'activity' : 'activities'}` : 'Ideas without a day')))));
}

const stayDates = (s) => [dateText(s.checkIn), ' to ', dateText(s.checkOut)];

function stayRow(dir, trip, s) {
  return h('li', { class: 'stay' },
    h('div', { class: 'grow' },
      h('button', { class: 'link title', 'data-key': s.id, onclick: () => editStay(dir, s) }, s.name),
      h('p', { class: 'muted' }, stayDates(s)),
      s.address && h('p', {}, s.address),
      (s.bookingRef || s.phone) && h('p', {}, [s.bookingRef && `Booking ${s.bookingRef}`, s.phone].filter(Boolean).join(' · ')),
      M.safeUrl(s.url) && h('p', {}, h('a', { href: M.safeUrl(s.url), target: '_blank', rel: 'noopener noreferrer' }, 'Open link')),
      s.notes && h('p', { class: 'notes' }, lines(s.notes)),
      fileLinks(dir, M.attachmentsOf(trip, 'stay', s.id))));
}

// ---------- moving activities between days ----------

const dayName = (dir, date) => (date && M.inTrip(repo.get(dir), date) ? `Day ${M.daysBetween(repo.get(dir).startDate, date) + 1}, ${M.dayDate(date)}` : 'Unscheduled');
const count = (n) => `${n} ${n === 1 ? 'activity' : 'activities'}`;

function offerUndo(dir, message, undo) {
  toast(message, 'info', { label: 'Undo', run: act(async () => {
    await repo.edit(dir, undo);
    render();
    toast('Undone.');
  }) });
}

/** Ask for one of the trip's days, showing what each already holds. Resolves to a date, 'unscheduled' or null. */
function pickDay(dir, { title, body, except, unscheduled = false }) {
  const trip = repo.get(dir);
  const items = M.tripDays(trip).filter(({ date }) => date !== except).map(({ n, date }) => {
    const there = M.activitiesOn(trip, date).length;
    return { value: date, label: [`Day ${n}, `, dateText(date)], detail: [M.dayNote(trip, date).title, there ? count(there) : 'No activities'].filter(Boolean).join(', ') };
  });
  if (unscheduled) items.push({ value: 'unscheduled', label: 'Unscheduled', detail: 'Keep for later, without a day' });
  return pickFrom(title, body, items);
}

const moveSelected = act(async (dir, from, copy) => {
  const ids = [...selecting];
  const to = await pickDay(dir, {
    title: `${copy ? 'Copy' : 'Move'} ${count(ids.length)} to`, except: from, unscheduled: !copy && Boolean(from),
    body: copy ? 'Times stay the same. Attachments stay with the original.' : 'Times, notes and attachments stay the same.',
  });
  if (!to) return;
  const date = to === 'unscheduled' ? null : to;
  const { before, created } = await repo.edit(dir, (t) => {
    const places = M.places(t);
    return { before: places, created: copy ? M.copyActivities(t, ids, date) : (M.moveActivities(t, ids, date), []) };
  });
  selecting = null;
  render();
  offerUndo(dir, `${count(ids.length)} ${copy ? 'copied' : 'moved'} to ${dayName(dir, date)}.`, (t) => {
    created.forEach((id) => M.removeItem(t, 'activity', id));
    M.restorePlaces(t, before);
  });
});

const swapDay = act(async (dir, date) => {
  const other = await pickDay(dir, { title: `Swap ${dayName(dir, date)} with`, except: date, body: 'The two days exchange their activities and notes. Flights, stays and files attached to the day itself stay where they are.' });
  if (!other) return;
  const before = await repo.edit(dir, (t) => { const places = M.places(t); M.swapDays(t, date, other); return places; });
  render();
  offerUndo(dir, `Swapped with ${dayName(dir, other)}.`, (t) => { M.restorePlaces(t, before); M.swapNotes(t, date, other); });
});

/** The activities of a day as a list to tick. The whole row is the target, which is easier on a phone. */
function selectPanel(dir, date, activities) {
  for (const id of selecting) if (!activities.some((a) => a.id === id)) selecting.delete(id); // removed on another device
  const all = selecting.size === activities.length;
  const none = !selecting.size;
  const toggle = (id) => { if (!selecting.delete(id)) selecting.add(id); render(); };
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', { 'aria-live': 'polite' }, none ? 'Select activities' : `${selecting.size} selected`),
      h('button', { class: 'small secondary', 'data-key': 'select-all', onclick: () => { selecting = new Set(all ? [] : activities.map((a) => a.id)); render(); } }, all ? 'Select none' : 'Select all')),
    h('ul', { class: 'rows' }, activities.map((a) => h('li', {}, h('label', { class: 'pick' },
      h('input', { type: 'checkbox', checked: selecting.has(a.id), 'data-key': `pick-${a.id}`, onchange: () => toggle(a.id) }),
      h('span', { class: 'time' }, timeText(a)),
      h('span', { class: 'grow' }, h('strong', {}, a.title), a.place && h('span', { class: 'muted' }, ` · ${a.place}`)))))),
    h('div', { class: 'actions select-bar' },
      h('button', { disabled: none, onclick: () => moveSelected(dir, date, false) }, 'Move to…'),
      h('button', { class: 'secondary', disabled: none, onclick: () => moveSelected(dir, date, true) }, 'Copy to…'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'secondary', onclick: () => { selecting = null; render(); } }, 'Cancel')));
}

/** A flight as two lines, departure and arrival. On a day's page only the other day's date is shown. */
function flightRow(dir, trip, f, day = null) {
  const line = (what, place, date, time) => h('p', { class: 'leg' },
    h('span', { class: 'time' }, date !== day && [dateText(date), ' '], time || (date === day && 'Time open')),
    h('span', {}, h('span', { class: 'muted' }, `${what} `), place));
  const outside = !day && !M.inTrip(trip, f.departDate) && !M.inTrip(trip, f.arriveDate);
  return h('li', { class: 'flight' },
    h('div', { class: 'grow' },
      h('button', { class: 'link title', 'data-key': f.id, onclick: () => editFlight(dir, f) }, M.flightRoute(f)),
      line('Departs', f.from, f.departDate, f.departTime),
      line('Arrives', f.to, f.arriveDate, f.arriveTime),
      (f.airline || f.number || f.seat || f.bookingRef) && h('p', { class: 'muted' }, [M.flightCode(f), f.seat && `Seat ${f.seat}`, f.bookingRef && `Booking ${f.bookingRef}`].filter(Boolean).join(' · ')),
      outside && h('p', { class: 'muted' }, 'Outside the trip dates'),
      M.safeUrl(f.url) && h('p', {}, h('a', { href: M.safeUrl(f.url), target: '_blank', rel: 'noopener noreferrer' }, 'Open link')),
      f.notes && h('p', { class: 'notes' }, lines(f.notes)),
      fileLinks(dir, M.attachmentsOf(trip, 'flight', f.id))));
}

const exporters = {
  md: async (dir, trip) => {
    const name = `${exportName(trip)}.md`;
    const text = toMarkdown(trip);
    download(name, new Blob([text], { type: 'text/markdown' }));
    await repo.writeExport(dir, name, text);
    toast(`Downloaded ${name}. A copy is in the trip’s exports folder.`);
  },
  zip: async (dir, trip) => {
    const files = [{ name: `${exportName(trip)}.md`, data: toMarkdown(trip, { linkFiles: true }) }];
    for (const a of trip.attachments) files.push({ name: a.path, data: await repo.readAttachment(dir, a) });
    download(`${exportName(trip)}.zip`, await makeZip(files));
  },
  pdf: async (dir) => {
    go('trip', dir, 'print');
    await new Promise((r) => { window.addEventListener('hashchange', () => setTimeout(r, 100), { once: true }); });
    window.print();
  },
};

function tripScreen(dir, trip) {
  const stays = M.sortedStays(trip);
  const flights = M.sortedFlights(trip);
  const exportButton = (kind, label) => h('button', { class: 'secondary', onclick: act(() => exporters[kind](dir, repo.get(dir))) }, label);
  return h('div', { class: 'overview' },
    h('div', { class: 'col' }, M.tripMonths(trip).map((month) => calendar(dir, trip, month)), dayList(dir, trip)),
    h('div', { class: 'col' },
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h1', {}, trip.name), h('button', { class: 'small secondary', onclick: () => editTrip(dir) }, 'Edit')),
        h('p', {}, M.dateRange(trip.startDate, trip.endDate), trip.destination && ` · ${trip.destination}`),
        trip.notes && h('p', { class: 'notes' }, lines(trip.notes))),
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', {}, 'Flights'), h('button', { class: 'small secondary', onclick: () => editFlight(dir, newFlight(trip)) }, 'Add flight')),
        flights.length ? h('ul', { class: 'rows' }, flights.map((f) => flightRow(dir, trip, f))) : h('p', { class: 'muted' }, 'No flights yet.')),
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', {}, 'Stays'), h('button', { class: 'small secondary', onclick: () => editStay(dir, newStay(trip)) }, 'Add stay')),
        stays.length ? h('ul', { class: 'rows' }, stays.map((s) => stayRow(dir, trip, s))) : h('p', { class: 'muted' }, 'No accommodation yet.')),
      filesPanel(dir, trip, 'trip', trip.id),
      h('section', { class: 'card' }, h('h2', {}, 'Export'),
        h('div', { class: 'actions' }, exportButton('pdf', 'PDF'), exportButton('md', 'Markdown'), exportButton('zip', 'Markdown + files (.zip)')),
        h('p', { class: 'muted' }, 'For PDF, choose "Save as PDF" in the print window. ', h('a', { href: href('trip', dir, 'print') }, 'Preview'))),
      h('button', { class: 'danger', onclick: act(() => deleteTrip(dir, trip)) }, 'Delete trip')));
}

// ---------- day ----------

function dayScreen(dir, trip, arg) {
  const isDay = M.inTrip(trip, arg);
  const date = isDay ? arg : null;
  const activities = isDay ? M.activitiesOn(trip, date) : M.unscheduled(trip);
  const flights = isDay ? M.flightsOn(trip, date) : [];
  const onBoard = isDay ? M.flightsOnNight(trip, date) : [];
  const note = M.dayNote(trip, date);
  const step = (n, label, name) => {
    const to = date && M.addDays(date, n);
    return to && M.inTrip(trip, to) ? h('a', { class: 'button secondary', href: href('trip', dir, 'day', to), 'aria-label': name, 'data-key': `step${n}` }, label) : h('span', { class: 'button secondary off', 'aria-hidden': 'true' }, label);
  };
  const add = () => editActivity(dir, { date });

  const list = h('ul', { class: 'rows activities' }, activities.map((a) => h('li', { class: 'activity', 'data-id': a.id },
    isDay && activities.length > 1 && h('button', { class: 'handle', 'data-key': `handle-${a.id}`, 'aria-label': `Move ${a.title}. Use the up and down arrow keys.`, title: 'Drag to reorder' }, '⠿'),
    h('span', { class: 'time' }, timeText(a)),
    h('div', { class: 'grow' },
      h('button', { class: 'link title', 'data-key': a.id, onclick: () => editActivity(dir, a) }, a.title),
      a.date && !isDay && h('p', { class: 'muted' }, 'Was on ', dateText(a.date), ', outside the trip dates'),
      (a.place || a.cost) && h('p', { class: 'muted' }, [a.place, costText(a)].filter(Boolean).join(' · ')),
      M.safeUrl(a.url) && h('p', {}, h('a', { href: M.safeUrl(a.url), target: '_blank', rel: 'noopener noreferrer' }, 'Open link')),
      a.notes && h('p', { class: 'notes' }, lines(a.notes)),
      fileLinks(dir, M.attachmentsOf(trip, 'activity', a.id))))));
  if (isDay) makeSortable(list, act(async (ids) => { await repo.edit(dir, (t) => M.reorderDay(t, date, ids)); render(); }));

  const inOrder = activities.every((a, i) => !i || (activities[i - 1].startTime || '99') <= (a.startTime || '99'));
  const n = date && M.daysBetween(trip.startDate, date) + 1;
  return h('div', { class: 'day' },
    h('div', { class: 'page-head' },
      h('div', {},
        h('h1', {}, isDay ? [`Day ${n}, `, dateText(date)] : 'Unscheduled'),
        note.title && h('p', { class: 'day-title' }, note.title)),
      h('span', { class: 'spacer' }),
      isDay && [step(-1, '‹', 'Previous day'), step(1, '›', 'Next day')]),
    isDay && h('section', { class: 'tonight' },
      M.checkOutsOn(trip, date).map((s) => h('p', {}, h('span', { class: 'muted' }, 'Check out: '), s.name)),
      M.staysOnNight(trip, date).map((s) => h('p', {}, h('span', { class: 'muted' }, s.checkIn === date ? 'Check in: ' : 'Tonight: '), h('button', { class: 'link', onclick: () => editStay(dir, s) }, s.name), s.address && h('span', { class: 'muted' }, ` · ${s.address}`))),
      onBoard.map((f) => h('p', {}, h('span', { class: 'muted' }, 'Tonight: '), `on the flight to ${f.to}`)),
      !M.staysOnNight(trip, date).length && !onBoard.length && date < trip.endDate && h('p', { class: 'muted' }, 'No accommodation for this night. ', h('button', { class: 'link', onclick: () => editStay(dir, newStay(trip, date)) }, 'Add stay'))),
    flights.length > 0 && h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, flights.length > 1 ? 'Flights' : 'Flight')),
      h('ul', { class: 'rows' }, flights.map((f) => flightRow(dir, trip, f, date)))),
    selecting && activities.length ? selectPanel(dir, date, activities) : h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Activities'),
        isDay && !inOrder && h('button', { class: 'small secondary', onclick: act(async () => { await repo.edit(dir, (t) => M.sortDayByTime(t, date)); render(); }) }, 'Sort by time'),
        isDay && h('button', { class: 'small secondary', onclick: () => editFlight(dir, newFlight(trip, date)) }, 'Add flight'),
        h('button', { class: 'small', onclick: add }, 'Add activity')),
      activities.length ? list : h('p', { class: 'muted' }, isDay ? 'Nothing planned for this day yet.' : 'Keep ideas here until you know the day. Activities outside the trip dates show up here too.'),
      h('div', { class: 'actions day-tools' },
        activities.length > 0 && h('button', { class: 'small secondary', onclick: () => { selecting = new Set(); render(); } }, 'Select'),
        isDay && trip.startDate < trip.endDate && h('button', { class: 'small secondary', onclick: () => swapDay(dir, date) }, 'Swap with…'))),
    isDay && h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Notes'), h('button', { class: 'small secondary', onclick: () => editDayNote(dir, date) }, 'Edit')),
      note.notes ? h('p', { class: 'notes' }, lines(note.notes)) : h('p', { class: 'muted' }, 'A title and notes for the whole day.')),
    isDay && filesPanel(dir, trip, 'day', date));
}

/** Reorder the rows of a list by dragging .handle (mouse, touch or pen) or with the arrow keys. */
function makeSortable(list, onOrder) {
  const ids = () => [...list.children].map((li) => li.dataset.id);
  list.addEventListener('keydown', (e) => {
    const row = e.target.closest('.handle')?.closest('li');
    const other = e.key === 'ArrowUp' ? row?.previousElementSibling : e.key === 'ArrowDown' ? row?.nextElementSibling : null;
    if (!row || !other) return;
    e.preventDefault();
    if (e.key === 'ArrowUp') other.before(row); else other.after(row);
    e.target.focus();
    onOrder(ids());
  });
  list.addEventListener('pointerdown', (e) => {
    const handle = e.target.closest('.handle');
    if (!handle || e.button !== 0) return;
    e.preventDefault();
    const row = handle.closest('li');
    const before = ids().join();
    dragging = true;
    row.classList.add('dragged');
    // Listen on the window: moving the row in the page would drop a pointer capture.
    const onMove = (ev) => {
      ev.preventDefault();
      if (ev.clientY < 60) window.scrollBy(0, -12);
      else if (ev.clientY > window.innerHeight - 60) window.scrollBy(0, 12);
      const next = [...list.children].find((li) => li !== row && ev.clientY < li.getBoundingClientRect().top + li.offsetHeight / 2) ?? null;
      if (next !== row.nextElementSibling) list.insertBefore(row, next);
    };
    const onEnd = (ev) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      dragging = false;
      row.classList.remove('dragged');
      if (ev.type === 'pointerup' && ids().join() !== before) onOrder(ids()); else render();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  });
}

// ---------- print preview ----------

let dayPerPage = true;

function printScreen(dir, trip) {
  const view = toPrintView(trip);
  view.classList.toggle('day-per-page', dayPerPage);
  const box = h('input', { type: 'checkbox', checked: dayPerPage, onchange: () => { dayPerPage = box.checked; view.classList.toggle('day-per-page', dayPerPage); } });
  return [
    h('div', { class: 'print-bar' }, h('a', { class: 'button secondary', href: href('trip', dir) }, 'Back'), h('label', {}, box, ' Start each day on a new page'), h('span', { class: 'spacer' }), h('button', { onclick: () => window.print() }, 'Print or save as PDF')),
    view,
  ];
}

// ---------- events ----------

window.addEventListener('hashchange', () => { selecting = null; render(); });
statusButton.addEventListener('click', () => (repo.state === 'auth' ? reconnect() : showStorage()));

// Pick up changes from other devices when coming back to the page, and retry what is waiting.
const syncIfIdle = (age) => { if (repo && !document.querySelector('dialog') && Date.now() - lastSync > age) sync(); };
window.addEventListener('focus', () => syncIfIdle(5000));
document.addEventListener('visibilitychange', () => { if (!document.hidden) syncIfIdle(5000); });
window.addEventListener('online', () => syncIfIdle(0));
setInterval(() => { if (repo?.state === 'offline' || repo?.hasUnsaved()) syncIfIdle(20000); }, 30000);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch((e) => console.warn('No offline start:', e));

start().catch((e) => { console.error(e); toast(e.message, 'bad'); });
