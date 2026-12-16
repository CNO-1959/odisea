// Browser tests: open /tests.html. They use a scratch area of browser storage and a fake Dropbox,
// never a real folder or account. The server is tested too, but only when it was started on a
// scratch folder with --test (its own tests are in test_serve.py).

import * as M from './model.js';
import { ConflictError, OfflineError, AuthError } from './errors.js';
import { flightText, itinerary, toMarkdown, toPrintView } from './export.js';
import { kvClear } from './kv.js';
import { formDialog, lines } from './dom.js';
import { TripRepo } from './repo.js';
import { sampleTrip } from './sample.js';
import { DropboxStore, headerJson } from './store-dropbox.js';
import { FolderStore } from './store-folder.js';
import { serverInfo, ServerStore } from './store-server.js';
import { crc32, makeZip } from './zip.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
function eq(actual, expected, msg = '') {
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== e) throw new Error(`${msg}\n  expected ${e}\n  actual   ${a}`);
}
const ok = (cond, msg) => { if (!cond) throw new Error(msg); };
async function throws(fn, type, msg = '') {
  try { await fn(); } catch (e) { if (e instanceof type) return e; throw new Error(`${msg}: wrong error ${e.name}: ${e.message}`); }
  throw new Error(`${msg}: did not throw`);
}
const titles = (list) => list.map((a) => a.title);

// ---------- model ----------

test('dates: validity, arithmetic across month, leap day and clock changes', () => {
  eq(['2027-02-29', '2028-02-29', '2027-13-01', '', null].map(M.isDate), [false, true, false, false, false]);
  eq(M.addDays('2027-12-31', 1), '2028-01-01');
  eq(M.addDays('2027-03-27', 2), '2027-03-29'); // European clock change
  eq(M.daysBetween('2027-05-03', '2027-05-07'), 4);
});

test('dates: ranges as text', () => {
  eq(M.dateRange('2027-05-03', '2027-05-07'), '3-7 May 2027');
  eq(M.dateRange('2027-04-28', '2027-05-03'), '28 Apr - 3 May 2027');
  eq(M.dateRange('2026-12-30', '2027-01-02'), '30 Dec 2026 - 2 Jan 2027');
  eq(M.dateRange('2027-05-03', '2027-05-03'), '3 May 2027');
  eq(M.dayDate('2027-05-03'), 'Mon 3 May');
});

test('calendar: grid covers the whole month from Monday', () => {
  const g = M.monthGrid('2027-05'); // 1 May 2027 is a Saturday
  eq([g[0][0], g.at(-1)[6], g.length], ['2027-04-26', '2027-06-06', 6]);
  eq(M.monthGrid('2027-02').length, 4); // 1 Feb 2027 is a Monday, 28 days
});

test('calendar: a trip extended past the end of a month or year shows every month', () => {
  const t = M.newTrip({ name: 'T', startDate: '2027-05-28', endDate: '2027-05-31' });
  eq(M.tripMonths(t), ['2027-05']);
  t.endDate = '2027-06-02';
  eq(M.tripMonths(t), ['2027-05', '2027-06']);
  Object.assign(t, { startDate: '2027-12-31', endDate: '2028-02-01' });
  eq(M.tripMonths(t), ['2027-12', '2028-01', '2028-02']);
});

test('new trip: the end date follows the start date until it is set by hand', async () => {
  const fields = [{ name: 'a', label: 'a', type: 'date' }, { name: 'b', label: 'b', type: 'date', dayAfter: 'a' }];
  const run = async (values, steps) => {
    const done = formDialog({ title: 'x', fields, values });
    const seen = steps.map(([name, value]) => {
      const el = document.getElementById(`f-${name}`);
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return document.getElementById('f-b').value;
    });
    document.querySelector('dialog').close();
    await done;
    return seen;
  };
  eq(await run({}, [['a', '2027-05-31'], ['a', '2027-06-10'], ['b', '2027-06-15'], ['a', '2027-06-12'], ['a', '2027-06-20']]),
    ['2027-06-01', '2027-06-11', '2027-06-15', '2027-06-15', '2027-06-21']);
  eq(await run({ a: '2027-05-03', b: '2027-05-07' }, [['a', '2027-05-01']]), ['2027-05-07'], 'an existing end date stays');
  fields[1] = { name: 'b', label: 'b', type: 'date', sameDay: 'a' };
  eq(await run({ a: '2027-05-03', b: '2027-05-03' }, [['a', '2027-05-04'], ['b', '2027-05-05'], ['a', '2027-05-03']]), ['2027-05-04', '2027-05-05', '2027-05-05'], 'a flight lands the same day until set by hand');
});

test('Sundays are marked', () => {
  eq(['2027-05-08', '2027-05-09', '2027-05-10'].map(M.isSunday), [false, true, false]);
  const t = M.newTrip({ name: 'T', startDate: '2027-05-08', endDate: '2027-05-10' });
  eq([...toPrintView(t).querySelectorAll('.sunday')].map((x) => x.textContent), ['Sun 9 May']);
});

test('trip: checks', () => {
  eq(M.checkTrip({ name: 'A', startDate: '2027-05-03', endDate: '2027-05-03' }), null);
  ok(M.checkTrip({ name: ' ', startDate: '2027-05-03', endDate: '2027-05-03' }), 'blank name');
  ok(M.checkTrip({ name: 'A', startDate: '2027-05-03', endDate: '2027-05-02' }), 'end before start');
  ok(M.checkTrip({ name: 'A', startDate: '2027-05-03', endDate: '2127-05-02' }), 'far too long');
});

test('trip: JSON round trip keeps everything, including unknown fields', () => {
  const t = { ...sampleTrip(), future: { x: 1 } };
  t.activities[0].extra = 'kept';
  eq(M.parseTrip(M.serializeTrip(t)), t);
});

test('trip: damaged or newer files are refused', async () => {
  for (const bad of ['{', '[]', '{"name":"x"}', '{"format":2,"name":"x","startDate":"2027-01-01","endDate":"2027-01-01"}',
    '{"name":"x","startDate":"2027-01-01","endDate":"2027-01-01","activities":{}}']) await throws(() => M.parseTrip(bad), M.FormatError, bad);
});

test('activities: new ones go in time order, untimed ones last', () => {
  const t = M.newTrip({ name: 'T', startDate: '2027-05-03', endDate: '2027-05-04' });
  for (const [title, startTime] of [['b', '12:00'], ['x', ''], ['a', '09:00'], ['c', '15:00']]) M.putActivity(t, { date: '2027-05-03', title, startTime });
  eq(titles(M.activitiesOn(t, '2027-05-03')), ['a', 'b', 'c', 'x']);
});

test('activities: manual order stays through an edit, and sort by time restores it', () => {
  const t = M.newTrip({ name: 'T', startDate: '2027-05-03', endDate: '2027-05-04' });
  const [a, b, c] = ['09:00', '10:00', '11:00'].map((startTime, i) => M.putActivity(t, { date: '2027-05-03', title: 'abc'[i], startTime }));
  M.reorderDay(t, '2027-05-03', [c.id, a.id, b.id]);
  M.putActivity(t, { ...a, title: 'A' });
  eq(titles(M.activitiesOn(t, '2027-05-03')), ['c', 'A', 'b']);
  M.sortDayByTime(t, '2027-05-03');
  eq(titles(M.activitiesOn(t, '2027-05-03')), ['A', 'b', 'c']);
  M.putActivity(t, { ...b, date: '2027-05-04' });
  eq([titles(M.activitiesOn(t, '2027-05-03')), titles(M.activitiesOn(t, '2027-05-04'))], [['A', 'c'], ['b']]);
});

test('moving a group keeps times and order, and undo puts everything back', () => {
  const t = M.newTrip({ name: 'T', startDate: '2027-05-03', endDate: '2027-05-06' });
  const put = (date, title, startTime = '') => M.putActivity(t, { date, title, startTime }).id;
  const [a, lunch, b] = [put('2027-05-03', 'a', '09:00'), put('2027-05-03', 'lunch'), put('2027-05-03', 'b', '15:00')];
  M.reorderDay(t, '2027-05-03', [a, lunch, b]);
  put('2027-05-04', 'x', '08:00'); put('2027-05-04', 'y', '16:00'); put('2027-05-04', 'z');
  const on = (d) => titles(M.activitiesOn(t, d));
  const start = M.serializeTrip(t);
  const before = M.places(t);
  M.moveActivities(t, [b, a, lunch], '2027-05-04');
  eq([on('2027-05-03'), on('2027-05-04')], [[], ['x', 'a', 'lunch', 'b', 'y', 'z']], 'into a day with a plan');
  M.restorePlaces(t, before);
  eq(M.serializeTrip(t), start, 'undo');
  M.reorderDay(t, '2027-05-03', [b, lunch, a]);
  M.moveActivities(t, [a, lunch, b], '2027-05-05');
  eq(on('2027-05-05'), ['b', 'lunch', 'a'], 'the order by hand stays in an empty day');
  M.moveActivities(t, [lunch], null);
  eq([on('2027-05-05'), titles(M.unscheduled(t))], [['b', 'a'], ['lunch']]);
});

test('copying leaves the original and its attachments alone', () => {
  const t = sampleTrip();
  const [first] = M.activitiesOn(t, '2027-05-03');
  t.attachments.push({ id: '1', ownerType: 'activity', ownerId: first.id, path: 'attachments/1-a' });
  const original = JSON.stringify(first);
  const ids = M.copyActivities(t, M.activitiesOn(t, '2027-05-03').map((a) => a.id), '2027-05-06');
  eq([titles(M.activitiesOn(t, '2027-05-03')), titles(M.activitiesOn(t, '2027-05-06'))], [['Arrive LIS, taxi to hotel', 'Walk in Alfama'], ['Arrive LIS, taxi to hotel', 'Walk in Alfama']]);
  eq([JSON.stringify(first), M.attachmentsOf(t, 'activity', ids[0]).length, new Set(t.activities.map((a) => a.id)).size], [original, 0, t.activities.length]);
});

test('swapping two days exchanges activities and notes, and twice is no change', () => {
  const t = sampleTrip();
  const start = M.serializeTrip(t);
  const [four, five] = ['2027-05-04', '2027-05-05'].map((d) => titles(M.activitiesOn(t, d)));
  M.swapDays(t, '2027-05-04', '2027-05-05');
  eq([titles(M.activitiesOn(t, '2027-05-04')), titles(M.activitiesOn(t, '2027-05-05'))], [five, four]);
  eq([M.dayNote(t, '2027-05-04').title, M.dayNote(t, '2027-05-05').title, t.stays[0].checkOut], ['Sintra', '', '2027-05-05']);
  M.swapDays(t, '2027-05-05', '2027-05-04');
  eq(M.serializeTrip(t), start);
});

test('changing the dates moves activities to Unscheduled and back, losing none', () => {
  const t = sampleTrip();
  const before = t.activities.length;
  eq(M.unscheduled(t).length, 1);
  t.endDate = '2027-05-04';
  eq(M.unscheduled(t).length, 3);
  t.endDate = '2027-05-07';
  eq([M.unscheduled(t).length, t.activities.length], [1, before]);
});

test('stays: shown on their nights, not on the check-out day', () => {
  const t = sampleTrip();
  const on = (d) => M.staysOnNight(t, d).map((s) => s.name);
  eq(['2027-05-03', '2027-05-04', '2027-05-05', '2027-05-07'].map(on), [['Hotel Alfama'], ['Hotel Alfama'], ['Pensão Central'], []]);
  eq(M.checkOutsOn(t, '2027-05-05').map((s) => s.name), ['Hotel Alfama']);
  ok(M.checkStay({ name: 'x', checkIn: '2027-05-03', checkOut: '2027-05-03' }), 'zero nights refused');
});

test('flights: shown on the days they leave and land, in time order', () => {
  const t = M.newTrip({ name: 'T', startDate: '2027-05-03', endDate: '2027-05-07' });
  M.putFlight(t, { from: 'B', to: 'C', departDate: '2027-05-04', departTime: '09:00', arriveDate: '2027-05-04', arriveTime: '10:00' });
  const long = M.putFlight(t, { from: 'A', to: 'B', departDate: '2027-05-03', departTime: '22:10', arriveDate: '2027-05-04', arriveTime: '07:30' });
  const on = (d) => M.flightsOn(t, d).map(M.flightRoute);
  eq(['2027-05-03', '2027-05-04', '2027-05-05'].map(on), [['A to B'], ['A to B', 'B to C'], []]);
  eq(['2027-05-03', '2027-05-04'].map((d) => M.flightsOnNight(t, d).length), [1, 0]);
  eq(['2027-05-03', '2027-05-04'].map((d) => flightText(long, d)),
    ['departs A 22:10, arrives B Tue 4 May 07:30', 'departs A Mon 3 May 22:10, arrives B 07:30']);
  t.attachments.push({ id: '1', ownerType: 'flight', ownerId: long.id, path: 'attachments/1-a' });
  eq([M.removeItem(t, 'flight', long.id), t.flights.length, t.attachments.length], [['attachments/1-a'], 1, 0]);
});

test('flights: checks, and trips saved before flights existed', () => {
  const f = { from: 'A', to: 'B', departDate: '2027-05-03', departTime: '', arriveDate: '2027-05-03', arriveTime: '' };
  eq(M.checkFlight(f), null);
  eq(M.checkFlight({ ...f, departTime: '10:00', arriveTime: '09:50' }), null, 'local times may run backwards');
  eq(M.checkFlight({ ...f, arriveDate: '2027-05-02' }), null, 'over the date line');
  ok(M.checkFlight({ ...f, to: ' ' }), 'no destination');
  ok(M.checkFlight({ ...f, arriveDate: '2027-05-01' }), 'arrives two days early');
  ok(M.checkFlight({ ...f, arriveDate: '' }), 'no arrival date');
  const old = sampleTrip();
  delete old.flights;
  eq(M.parseTrip(M.serializeTrip(old)).flights, []);
});

test('flights: table in the Markdown and on the print page', () => {
  const t = sampleTrip();
  ok(toMarkdown(t).includes('| Madrid (MAD) | 3 May 08:40 | Lisbon (LIS) | 3 May 09:05 | Sample Air SA 101 | QWE123 | 12A |'), toMarkdown(t));
  ok(toPrintView(t).textContent.includes('Flight Sample Air SA 102: departs Lisbon (LIS) 18:45, arrives Madrid (MAD) 21:05'), 'print day');
});

test('deleting an activity takes only its own attachments', () => {
  const t = sampleTrip();
  const [a, b] = t.activities;
  t.attachments.push({ id: '1', ownerType: 'activity', ownerId: a.id, path: 'attachments/1-a' }, { id: '2', ownerType: 'activity', ownerId: b.id, path: 'attachments/2-b' });
  eq(M.removeItem(t, 'activity', a.id), ['attachments/1-a']);
  eq(t.attachments.map((x) => x.id), ['2']);
});

test('names: folders, files and links', () => {
  const t = M.newTrip({ name: 'São Paulo & Río!', startDate: '2027-05-03', endDate: '2027-05-04' });
  eq(M.tripDir(t, []), '2027-05-sao-paulo-rio');
  eq(M.tripDir(t, ['2027-05-Sao-paulo-rio', '2027-05-sao-paulo-rio-2']), '2027-05-sao-paulo-rio-3');
  eq(M.slug('東京'), 'trip');
  eq(M.safeFileName('a/b:c?.pdf'), 'a_b_c_.pdf');
  eq(M.safeFileName(' Boarding pass  2 .pdf'), 'Boarding_pass_2_.pdf');
  eq(M.safeFileName(`${'x'.repeat(200)}.pdf`).length, 120);
  eq(['attachments/a.pdf', 'attachments/../trip.json', '../x', 'attachments/..', 'attachments/a\\b'].map(M.isAttachmentPath), [true, false, false, false, false]);
  eq([M.safeUrl('javascript:alert(1)'), M.tidyUrl('booking.com/x'), M.tidyUrl('')], [null, 'https://booking.com/x', '']);
});

test('links in notes: only web addresses, text kept', () => {
  const el = document.createElement('p');
  el.append(...lines('See https://a.test/x?b=1. <b>no</b>\njavascript:alert(1)').filter(Boolean));
  eq([el.querySelectorAll('a').length, el.querySelector('a').getAttribute('href'), el.querySelectorAll('b').length, el.querySelectorAll('br').length], [1, 'https://a.test/x?b=1', 0, 1]);
});

// ---------- export ----------

test('Markdown: whole trip in day order', () => {
  const t = sampleTrip();
  const flight = t.activities.find((a) => a.title.startsWith('Arrive'));
  t.attachments.push({ id: 'f', ownerType: 'activity', ownerId: flight.id, fileName: 'flight (1).pdf', path: 'attachments/f-flight (1).pdf' });
  const text = toMarkdown(t);
  ok(text.startsWith('# Lisbon, 3-7 May 2027\n\nDestination: Lisbon, Portugal\n'), text.slice(0, 80));
  ok(text.includes('| Hotel Alfama | 3 May | 5 May | ABC123 | Rua dos Remédios 1, Lisbon |'), 'stays table');
  ok(text.includes('## Day 1, Mon 3 May\n\nFlight Sample Air SA 101: departs Madrid (MAD) 08:40, arrives Lisbon (LIS) 09:05  \nStay: Hotel Alfama\n\n- 10:00 Arrive LIS, taxi to hotel\n  - Cost: EUR 20\n  - Attachments: flight (1).pdf\n- 15:00-17:00 Walk in Alfama\n'), text);
  ok(text.includes('## Day 3, Wed 5 May: Sintra\n\nCheck out: Hotel Alfama  \nStay: Pensão Central\n\nWear good shoes.\n'), 'day title, check-out and notes');
  ok(text.includes('\n\n  Trains leave often.\n  Sit on the right.\n'), 'multi-line notes stay inside their activity');
  ok(text.trimEnd().endsWith('- Day trip to Cascais, if the weather is good'), 'unscheduled at the end');
  const order = [...text.matchAll(/^## Day (\d)/gm)].map((m) => m[1]).join('');
  eq(order, '12345');
  ok(toMarkdown(t, { linkFiles: true }).includes('[flight (1).pdf](attachments/f-flight%20%281%29.pdf)'), 'zip links');
});

test('Markdown: special characters in names do not break the table or the text', () => {
  const t = sampleTrip();
  t.stays[0].name = 'A | B *x*\nnew';
  ok(toMarkdown(t).includes('| A \\| B \\*x\\* new | 3 May'), toMarkdown(t));
});

test('print page holds the same days and activities as the Markdown', () => {
  const t = sampleTrip();
  const view = toPrintView(t);
  eq(view.querySelectorAll('.p-activities li').length, t.activities.length);
  eq([...view.querySelectorAll('.p-day h2')].map((x) => x.textContent), [...itinerary(t).days.map((d) => d.heading), 'Unscheduled']);
});

test('zip: checksum and structure', async () => {
  eq(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  const bytes = new DataView(await (await makeZip([{ name: 'á.md', data: 'hi' }, { name: 'attachments/b.bin', data: new Blob(['abc']) }])).arrayBuffer());
  const end = bytes.byteLength - 22;
  eq([bytes.getUint32(0, true), bytes.getUint32(end, true), bytes.getUint16(end + 10, true)], [0x04034b50, 0x06054b50, 2]);
  const dir = bytes.getUint32(end + 16, true);
  eq([bytes.getUint32(dir, true), dir + bytes.getUint32(end + 12, true)], [0x02014b50, end]);
});

// ---------- storage: the same tests on a folder and on the Dropbox API ----------

const opfs = await navigator.storage.getDirectory();
let scratch = 0;
async function folderStore() { return new FolderStore(await opfs.getDirectoryHandle(`test-${scratch++}`, { create: true })); }

/** A small in-memory Dropbox that answers the endpoints the app uses. */
function fakeDropbox() {
  const files = new Map(); // path → { data, rev }
  const box = { files, offline: false, expired: false, calls: [], loseAnswer: false };
  let n = 0;
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fail = (summary) => json({ error_summary: summary }, 409);
  box.fetch = async (url, { headers, body }) => {
    if (box.offline) throw new TypeError('Failed to fetch');
    const endpoint = new URL(url).pathname;
    box.calls.push(endpoint);
    if (endpoint === '/oauth2/token') {
      eq(body.get('grant_type'), 'refresh_token');
      return box.expired ? json({ error: 'invalid_grant' }, 400) : json({ access_token: 'T', expires_in: 14400 });
    }
    eq(headers.Authorization, 'Bearer T');
    const raw = headers['Dropbox-API-Arg'];
    if (raw) ok(/^[\x20-\x7e]*$/.test(raw), 'header must be ASCII');
    const arg = JSON.parse(raw ?? body);
    if (endpoint === '/2/files/list_folder') {
      const entries = [...files].filter(([p]) => p.startsWith(`${arg.path}/`)).map(([p, f]) => ({ '.tag': 'file', path_display: p, rev: f.rev }));
      return entries.length ? json({ entries: entries.slice(0, 1), has_more: true, cursor: JSON.stringify(entries.slice(1)) }) : fail('path/not_found/..');
    }
    if (endpoint === '/2/files/list_folder/continue') return json({ entries: JSON.parse(arg.cursor), has_more: false });
    if (endpoint === '/2/files/download') {
      const f = files.get(arg.path);
      return f ? new Response(f.data, { headers: { 'dropbox-api-result': JSON.stringify({ rev: f.rev }) } }) : fail('path/not_found/..');
    }
    if (endpoint === '/2/files/upload') {
      const f = files.get(arg.path);
      if (arg.mode === 'add' ? f : arg.mode['.tag'] === 'update' && f?.rev !== arg.mode.update) return fail('path/conflict/file/..');
      const rev = `r${++n}`;
      files.set(arg.path, { data: new Blob([body]), rev });
      if (box.loseAnswer) { box.loseAnswer = false; throw new TypeError('Failed to fetch'); }
      return json({ rev });
    }
    if (endpoint === '/2/files/move_v2') {
      const moved = [...files].filter(([p]) => p === arg.from_path || p.startsWith(`${arg.from_path}/`));
      if (!moved.length) return fail('from_lookup/not_found/..');
      for (const [p, f] of moved) { files.delete(p); files.set(arg.to_path + p.slice(arg.from_path.length), f); }
      return json({});
    }
    throw new Error(`Unexpected call ${endpoint}`);
  };
  box.store = () => new DropboxStore({ appKey: 'K', refreshToken: 'R', fetchFn: box.fetch });
  return box;
}

const textOf = async (store, path) => { const f = await store.read(path); return f && f.blob.text(); };

for (const [kind, makeStore] of [['folder', folderStore], ['dropbox', async () => fakeDropbox().store()]]) {
  test(`${kind}: write, read, versions and trash`, async () => {
    const s = await makeStore();
    eq(await s.listTrips(), []);
    eq(await s.read('trips/a/trip.json'), null);
    const { rev } = await s.write('trips/a/trip.json', 'one', { rev: null });
    await throws(() => s.write('trips/a/trip.json', 'x', { rev: null }), ConflictError, 'create over existing');
    const second = await s.write('trips/a/trip.json', 'second', { rev });
    await throws(() => s.write('trips/a/trip.json', 'x', { rev }), ConflictError, 'old version');
    eq(await textOf(s, 'trips/a/trip.json'), 'second');
    await s.write('trips/a/attachments/1-é.bin', new Blob(['data']), { rev: null });
    await s.write('trips/a/trip (PC’s conflicted copy).json', 'x');
    eq(await s.listTrips(), [{ dir: 'a', rev: second.rev, conflicts: ['trip (PC’s conflicted copy).json'] }]);
    await s.trash('trips/a', 'a');
    await s.trash('trips/a', 'a'); // already gone: fine
    eq([await s.listTrips(), await textOf(s, '.trash/a/trip.json'), await textOf(s, '.trash/a/attachments/1-é.bin')], [[], 'second', 'data']);
    await throws(() => s.write('trips/a/trip.json', 'x', { rev: second.rev }), ConflictError, 'deleted meanwhile');
  });
}

test('dropbox: offline and expired sign-in are told apart', async () => {
  const box = fakeDropbox();
  box.offline = true;
  await throws(() => box.store().listTrips(), OfflineError);
  Object.assign(box, { offline: false, expired: true });
  await throws(() => box.store().listTrips(), AuthError);
  eq(headerJson({ a: 'é€' }), '{"a":"\\u00e9\\u20ac"}');
});

// ---------- repository: two devices on one storage ----------

const server = await serverInfo();
let spaces = 0;
async function device(store, answer = () => { throw new Error('Unexpected conflict question'); }) {
  const repo = new TripRepo(store, `test-${spaces++}`, async (...a) => answer(...a));
  await repo.init();
  await repo.sync();
  return repo;
}
const rename = (repo, dir, name) => repo.edit(dir, (t) => { t.name = name; });

for (const [kind, makePair] of [
  ['folder', async () => { const s = await folderStore(); return [s, s]; }],
  ['dropbox', async () => { const b = fakeDropbox(); return [b.store(), b.store()]; }],
  ...(server?.test ? [['server', async () => {
    const s = new ServerStore(server);
    for (const { dir } of await s.listTrips()) await s.trash(`trips/${dir}`, dir);
    return [s, new ServerStore(server)];
  }]] : []),
]) {
  test(`${kind}: a trip and its files travel between devices`, async () => {
    const [s1, s2] = await makePair();
    const a = await device(s1);
    const dir = await a.create(sampleTrip());
    eq(dir, '2027-05-lisbon');
    const file = await a.addAttachment(dir, 'day', '2027-05-03', new File(['pdf'], 'tick:et.pdf', { type: 'application/pdf' }));
    await a.settled();
    eq([a.state, a.hasUnsaved()], ['ok', false]);
    const b = await device(s2);
    eq(b.get(dir), a.get(dir));
    eq(await (await b.readAttachment(dir, file)).text(), 'pdf');
    await rename(b, dir, 'Lisboa'); await b.settled();
    await a.sync();
    eq(a.get(dir).name, 'Lisboa');
    await b.remove(dir);
    await a.sync();
    eq([a.get(dir), a.trips().length], [null, 0]);
  });

  for (const pick of ['mine', 'theirs']) {
    test(`${kind}: conflicting edits ask, "${pick}" wins, the other version is kept`, async () => {
      const [s1, s2] = await makePair();
      const a = await device(s1);
      const dir = await a.create(sampleTrip()); await a.settled();
      let asked = 0;
      const b = await device(s2, (mine, theirs) => { asked++; eq([mine.name, theirs.name], ['From B!', 'From A']); return pick; });
      await rename(a, dir, 'From A'); await a.settled();
      await rename(b, dir, 'From B!'); await b.settled();
      const [win, lose] = pick === 'mine' ? ['From B!', 'From A'] : ['From A', 'From B!'];
      eq([asked, b.state, b.get(dir).name, JSON.parse(await textOf(s1, `trips/${dir}/trip.json`)).name], [1, 'ok', win, win]);
      let kept = [];
      if (kind === 'folder') {
        const folder = await (await (await s1.root.getDirectoryHandle('trips')).getDirectoryHandle(dir)).getDirectoryHandle('conflicts');
        for await (const name of folder.keys()) kept.push(name);
        kept = await Promise.all(kept.map((n) => textOf(s1, `trips/${dir}/conflicts/${n}`)));
        eq(kept.map((t) => JSON.parse(t).name), [lose]);
      }
    });
  }
}

test('offline: edits wait, survive a restart, and upload later', async () => {
  const box = fakeDropbox();
  const a = await device(box.store());
  const dir = await a.create(sampleTrip()); await a.settled();
  box.offline = true;
  await rename(a, dir, 'Offline name'); await a.settled();
  eq([a.state, a.hasUnsaved()], ['offline', true]);
  await throws(() => a.remove(dir), OfflineError);

  const again = new TripRepo(box.store(), a.space, () => { throw new Error('asked'); }); // page reloaded without signal
  await again.init(); await again.sync();
  eq([again.state, again.get(dir).name], ['offline', 'Offline name']);
  box.offline = false;
  await again.sync();
  eq([again.state, again.hasUnsaved(), JSON.parse(await textOf(box.store(), `trips/${dir}/trip.json`)).name], ['ok', false, 'Offline name']);
});

test('offline: a new trip whose folder name was taken meanwhile gets another one', async () => {
  const box = fakeDropbox();
  const b = await device(box.store());
  box.offline = true;
  const dir = await b.create(sampleTrip()); await b.settled();
  await throws(() => b.addAttachment(dir, 'trip', 'x', new File(['1'], 'a.txt')), OfflineError);
  box.offline = false;
  const a = await device(box.store());
  await a.create(sampleTrip()); await a.settled();
  let moved = null;
  b.addEventListener('moved', (e) => { moved = e.detail; });
  await b.sync();
  eq([moved, b.trips().map((t) => t.dir).sort(), b.state], [{ from: '2027-05-lisbon', to: '2027-05-lisbon-2' }, ['2027-05-lisbon', '2027-05-lisbon-2'], 'ok']);
  await a.sync();
  eq(a.trips().length, 2);
});

test('a save whose answer got lost is not mistaken for a conflict', async () => {
  const box = fakeDropbox();
  const a = await device(box.store());
  const dir = await a.create(sampleTrip()); await a.settled();
  box.loseAnswer = true;
  await rename(a, dir, 'Once'); await a.settled();
  eq(a.state, 'offline');
  await a.sync();
  eq([a.state, a.hasUnsaved()], ['ok', false]);
});

test('edits made while a save is running are all saved, in order', async () => {
  const s = await folderStore();
  const a = await device(s);
  const dir = await a.create(sampleTrip());
  for (let i = 0; i < 10; i++) rename(a, dir, `n${i}`);
  await a.settled(); await a.settled();
  eq([a.hasUnsaved(), JSON.parse(await textOf(s, `trips/${dir}/trip.json`)).name], [false, 'n9']);
});

test('a damaged trip.json is reported and left alone; other trips load', async () => {
  const s = await folderStore();
  await s.write('trips/bad/trip.json', '{ nope');
  await s.write('trips/good/trip.json', M.serializeTrip(sampleTrip()));
  const a = await device(s);
  eq([a.trips().map((t) => t.dir), a.problems.map((p) => p.where), a.state], [['good'], ['trips/bad/trip.json'], 'ok']);
  eq(await textOf(s, 'trips/bad/trip.json'), '{ nope');
  const dir = await a.create(M.newTrip({ name: 'New', startDate: '2027-01-01', endDate: '2027-01-02' }));
  await a.settled();
  eq([dir, a.state], ['2027-01-new', 'ok']);
});

test('attachments over 10 MB are refused', async () => {
  const a = await device(await folderStore());
  const dir = await a.create(sampleTrip());
  const big = new File([new Uint8Array(M.MAX_ATTACHMENT_BYTES + 1)], 'big.bin');
  ok((await throws(() => a.addAttachment(dir, 'trip', 'x', big), Error)).message.includes('10 MB'), 'says why');
  eq(a.get(dir).attachments, []);
});

test('offline start: every app file is in the service worker list', async () => {
  const sw = await (await fetch('sw.js')).text();
  const listed = [...sw.matchAll(/'([\w-]+\.\w+)'/g)].map((m) => m[1]);
  const seen = new Set();
  const visit = async (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const m of (await (await fetch(name)).text()).matchAll(/from '\.\/([\w-]+\.js)'/g)) await visit(m[1]);
  };
  await visit('app.js');
  eq([...seen].filter((f) => !listed.includes(f)), []);
  for (const f of listed) ok((await fetch(f)).ok, `${f} is missing`);
});

// ---------- run ----------

const log = document.getElementById('log');
let failed = 0;
const started = performance.now();
for (const { name, fn } of tests) {
  try { await fn(); log.append(`ok    ${name}\n`); } catch (e) { failed++; log.append(`FAIL  ${name}\n      ${e.message}\n${e.stack}\n`); }
}
for await (const name of opfs.keys()) if (name.startsWith('test-')) await opfs.removeEntry(name, { recursive: true });
for (const prefix of ['trip:test-', 'file:test-']) await kvClear(prefix);
document.getElementById('summary').textContent = `${tests.length - failed} of ${tests.length} tests passed`;
document.title = failed ? `${failed} FAILED` : 'All tests passed';
console.log(`${tests.length - failed}/${tests.length} in ${Math.round(performance.now() - started)} ms`);
