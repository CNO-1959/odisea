// The trip record and everything that can be computed from it. No DOM, no storage.
// Dates are "YYYY-MM-DD" strings and times "HH:MM", so they sort as text and never shift time zone.

export const FORMAT = 1;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_TRIP_DAYS = 366;

export class FormatError extends Error {
  constructor(message) { super(message); this.name = 'FormatError'; }
}

// ---------- dates ----------

const DAY_MS = 86400000;
const toMs = (date) => Date.parse(`${date}T00:00:00Z`);

export function isDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(s)) return false;
  const ms = toMs(s);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === s;
}
export const isTime = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
export const addDays = (date, n) => new Date(toMs(date) + n * DAY_MS).toISOString().slice(0, 10);
export const daysBetween = (a, b) => Math.round((toMs(b) - toMs(a)) / DAY_MS);

/** Today in the device's own time zone. */
export function today(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const parts = (date) => date.split('-').map(Number);
export const weekdayIndex = (date) => (new Date(toMs(date)).getUTCDay() + 6) % 7; // Monday = 0
export const isSunday = (date) => weekdayIndex(date) === 6;
export const monthName = (month) => { const [y, m] = parts(month); return `${MONTHS[m - 1]} ${y}`; };

/** "3 May" */
export const shortDate = (date) => { const [, m, d] = parts(date); return `${d} ${MONTHS[m - 1].slice(0, 3)}`; };
/** "Mon 3 May" */
export const dayDate = (date) => `${WEEKDAYS[weekdayIndex(date)]} ${shortDate(date)}`;

/** "3-7 May 2027", "28 Apr - 3 May 2027", "30 Dec 2026 - 2 Jan 2027" */
export function dateRange(start, end) {
  const [y1, m1, d1] = parts(start);
  const [y2, m2] = parts(end);
  if (start === end) return `${shortDate(start)} ${y1}`;
  if (y1 !== y2) return `${shortDate(start)} ${y1} - ${shortDate(end)} ${y2}`;
  if (m1 !== m2) return `${shortDate(start)} - ${shortDate(end)} ${y2}`;
  return `${d1}-${shortDate(end)} ${y2}`;
}

/** Weeks (Monday first) covering a "YYYY-MM" month: arrays of 7 dates. */
export function monthGrid(month) {
  const first = `${month}-01`;
  const weeks = [];
  for (let d = addDays(first, -weekdayIndex(first)); d.slice(0, 7) <= month; d = addDays(d, 7)) {
    weeks.push(Array.from({ length: 7 }, (_, i) => addDays(d, i)));
  }
  return weeks;
}

/** The "YYYY-MM" months a trip touches, first to last. */
export function tripMonths(trip) {
  return [...new Set(tripDays(trip).map((d) => d.date.slice(0, 7)))];
}

// ---------- records ----------

export function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join('');
}

export function newTrip({ name, destination = '', startDate, endDate, notes = '' }, now = new Date()) {
  const stamp = now.toISOString();
  return {
    format: FORMAT, id: newId(), name, destination, startDate, endDate, notes,
    createdAt: stamp, updatedAt: stamp, dayNotes: [], activities: [], flights: [], stays: [], attachments: [],
  };
}

/** Error text for trip details, or null when they are fine. */
export function checkTrip({ name, startDate, endDate }) {
  if (!String(name ?? '').trim()) return 'Give the trip a name.';
  if (!isDate(startDate) || !isDate(endDate)) return 'Enter a start and an end date.';
  if (endDate < startDate) return 'The end date is before the start date.';
  if (daysBetween(startDate, endDate) >= MAX_TRIP_DAYS) return `A trip can be at most ${MAX_TRIP_DAYS} days long.`;
  return null;
}

export function checkActivity({ title, startTime, endTime, url }) {
  if (!String(title ?? '').trim()) return 'Give the activity a title.';
  if (startTime && !isTime(startTime)) return 'The start time is not valid.';
  if (endTime && !isTime(endTime)) return 'The end time is not valid.';
  if (endTime && !startTime) return 'Enter a start time too.';
  return checkUrl(url);
}

export function checkStay({ name, checkIn, checkOut, url }) {
  if (!String(name ?? '').trim()) return 'Give the stay a name.';
  if (!isDate(checkIn) || !isDate(checkOut)) return 'Enter the check-in and check-out dates.';
  if (checkOut <= checkIn) return 'Check-out must be after check-in.';
  return checkUrl(url);
}

/** Dates and times are local to each airport, so an arrival can read earlier than its departure. */
export function checkFlight({ from, to, departDate, departTime, arriveDate, arriveTime, url }) {
  if (!String(from ?? '').trim() || !String(to ?? '').trim()) return 'Enter where the flight leaves from and where it goes.';
  if (!isDate(departDate) || !isDate(arriveDate)) return 'Enter the departure and arrival dates.';
  if ((departTime && !isTime(departTime)) || (arriveTime && !isTime(arriveTime))) return 'A time is not valid.';
  // One day earlier is possible when flying east over the date line.
  if (daysBetween(departDate, arriveDate) < -1) return 'The arrival is before the departure.';
  if (daysBetween(departDate, arriveDate) > 3) return 'The arrival is more than three days after the departure.';
  return checkUrl(url);
}

/** Only http(s) addresses become links; anything else could run code in the page. */
export function safeUrl(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch { return null; }
}
/** "booking.com/x" becomes "https://booking.com/x". */
export function tidyUrl(url) {
  const s = String(url ?? '').trim();
  return s && !/^[a-z][a-z0-9+.-]*:/i.test(s) ? `https://${s}` : s;
}
const checkUrl = (url) => (url && !safeUrl(url) ? 'The link must be a web address (https://…).' : null);

/** Read trip.json. Unknown fields are kept, so extra data in the file survives an edit here. */
export function parseTrip(text) {
  let t;
  try { t = JSON.parse(text); } catch { throw new FormatError('trip.json is not valid JSON'); }
  if (!t || typeof t !== 'object' || Array.isArray(t)) throw new FormatError('trip.json does not hold a trip');
  if (typeof t.format === 'number' && t.format > FORMAT) throw new FormatError('This trip was saved by a newer version of the app');
  const problem = checkTrip(t);
  if (problem) throw new FormatError(problem);
  const list = (key) => {
    const v = t[key] ?? [];
    if (!Array.isArray(v) || v.some((x) => !x || typeof x !== 'object')) throw new FormatError(`"${key}" is not a list of records`);
    return v;
  };
  const str = (o, ...keys) => { for (const k of keys) o[k] = o[k] == null ? '' : String(o[k]); };

  const trip = { ...t, format: FORMAT, id: String(t.id ?? newId()) };
  str(trip, 'name', 'destination', 'notes', 'createdAt', 'updatedAt');
  trip.dayNotes = list('dayNotes').filter((d) => isDate(d.date)).map((d) => ({ ...d }));
  trip.dayNotes.forEach((d) => str(d, 'title', 'notes'));
  trip.activities = list('activities').map((a, i) => ({
    ...a, id: String(a.id ?? newId()), date: isDate(a.date) ? a.date : null, order: Number.isFinite(a.order) ? a.order : i,
  }));
  trip.activities.forEach((a) => str(a, 'startTime', 'endTime', 'title', 'place', 'notes', 'url', 'cost', 'currency'));
  trip.stays = list('stays').map((s) => ({ ...s, id: String(s.id ?? newId()) }));
  trip.stays.forEach((s) => {
    str(s, 'name', 'address', 'checkIn', 'checkOut', 'bookingRef', 'url', 'phone', 'notes');
    if (!isDate(s.checkIn) || !isDate(s.checkOut)) throw new FormatError(`The stay "${s.name}" has no valid dates`);
  });
  trip.flights = list('flights').map((f) => ({ ...f, id: String(f.id ?? newId()) }));
  trip.flights.forEach((f) => {
    str(f, 'from', 'to', 'departDate', 'departTime', 'arriveDate', 'arriveTime', 'airline', 'number', 'seat', 'bookingRef', 'url', 'notes');
    if (!isDate(f.departDate) || !isDate(f.arriveDate)) throw new FormatError(`The flight from "${f.from}" to "${f.to}" has no valid dates`);
  });
  trip.attachments = list('attachments').filter((a) => isAttachmentPath(a.path)).map((a) => ({ ...a, id: String(a.id ?? newId()) }));
  trip.attachments.forEach((a) => str(a, 'ownerType', 'ownerId', 'fileName', 'mimeType'));
  return trip;
}

export const serializeTrip = (trip) => `${JSON.stringify(trip, null, 2)}\n`;

// ---------- days ----------

/** The trip's days: [{ n, date }]. */
export function tripDays(trip) {
  return Array.from({ length: daysBetween(trip.startDate, trip.endDate) + 1 }, (_, i) => ({ n: i + 1, date: addDays(trip.startDate, i) }));
}
export const inTrip = (trip, date) => isDate(date) && date >= trip.startDate && date <= trip.endDate;

const byOrder = (a, b) => a.order - b.order;
export const activitiesOn = (trip, date) => trip.activities.filter((a) => a.date === date).sort(byOrder);

/**
 * Activities with no day, or whose day is outside the trip. They keep their old date,
 * so changing the trip dates back puts them where they were.
 */
export const unscheduled = (trip) => trip.activities.filter((a) => !inTrip(trip, a.date))
  .sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || byOrder(a, b));

export const sortedStays = (trip) => [...trip.stays].sort((a, b) => a.checkIn.localeCompare(b.checkIn) || a.checkOut.localeCompare(b.checkOut));
export const staysOnNight = (trip, date) => sortedStays(trip).filter((s) => s.checkIn <= date && date < s.checkOut);
export const checkOutsOn = (trip, date) => sortedStays(trip).filter((s) => s.checkOut === date);

export const flightRoute = (f) => `${f.from} to ${f.to}`;
export const flightCode = (f) => [f.airline, f.number].filter(Boolean).join(' ');
const departs = (f) => `${f.departDate} ${f.departTime || '99'}`;
export const sortedFlights = (trip) => [...trip.flights].sort((a, b) => departs(a).localeCompare(departs(b)));
/** Flights that leave or land on a day, by the time they do so. */
export const flightsOn = (trip, date) => {
  const at = (f) => (f.departDate === date ? f.departTime : f.arriveTime) || '99';
  return sortedFlights(trip).filter((f) => f.departDate === date || f.arriveDate === date).sort((a, b) => at(a).localeCompare(at(b)));
};
/** Flights in the air during the night after a day. */
export const flightsOnNight = (trip, date) => sortedFlights(trip).filter((f) => f.departDate <= date && date < f.arriveDate);

export const dayNote = (trip, date) => trip.dayNotes.find((d) => d.date === date) ?? { date, title: '', notes: '' };
export const attachmentsOf = (trip, ownerType, ownerId) => trip.attachments.filter((a) => a.ownerType === ownerType && a.ownerId === ownerId);

// ---------- edits (each changes the trip passed in) ----------

const renumber = (list) => list.forEach((a, i) => { a.order = i; });

/** Put an activity into its day: before the first later start time, else after the last timed one; last when it has no time. */
function placeInDay(trip, activity) {
  const others = activitiesOn(trip, activity.date).filter((a) => a !== activity);
  let at = others.length;
  if (activity.startTime) {
    at = others.findIndex((a) => a.startTime > activity.startTime);
    if (at < 0) at = others.findLastIndex((a) => a.startTime) + 1;
  }
  others.splice(at, 0, activity);
  renumber(others);
}

/** Add (unknown id) or update an activity. A new activity, day or start time puts it in time order. */
export function putActivity(trip, values) {
  let activity = trip.activities.find((a) => a.id === values.id);
  const place = !activity || activity.date !== values.date || activity.startTime !== values.startTime;
  if (activity) {
    Object.assign(activity, values);
  } else {
    activity = { date: null, startTime: '', endTime: '', title: '', place: '', notes: '', url: '', cost: '', currency: '', ...values, id: values.id ?? newId(), order: 0 };
    trip.activities.push(activity);
  }
  if (place) placeInDay(trip, activity);
  return activity;
}

/** Set the order of a day's activities from a list of ids. */
export function reorderDay(trip, date, ids) {
  const rank = new Map(ids.map((id, i) => [id, i]));
  renumber(activitiesOn(trip, date).sort((a, b) => (rank.get(a.id) ?? 1e6) - (rank.get(b.id) ?? 1e6)));
}

/** Order a day by start time; activities without one go last, in their current order. */
export function sortDayByTime(trip, date) {
  renumber(activitiesOn(trip, date).sort((a, b) => (a.startTime || '99').localeCompare(b.startTime || '99')));
}

/**
 * Put activities into a day (null = Unscheduled), keeping their times and their order. In a day that
 * already has some, timed ones go in time order and an untimed one stays behind the one it followed.
 */
function placeGroup(trip, group, date) {
  const day = activitiesOn(trip, date).filter((a) => !group.includes(a));
  const wasEmpty = !day.length;
  let previous = null;
  for (const a of group) {
    let at = day.length;
    if (!wasEmpty && a.startTime) {
      at = day.findIndex((x) => x.startTime > a.startTime);
      if (at < 0) at = day.findLastIndex((x) => x.startTime) + 1;
    } else if (!wasEmpty && previous) at = day.indexOf(previous) + 1;
    day.splice(at, 0, a);
    a.date = date;
    previous = a;
  }
  renumber(day);
}

const pickActivities = (trip, ids) => {
  const listed = [...new Set(trip.activities.map((a) => a.date))].flatMap((d) => activitiesOn(trip, d));
  return listed.filter((a) => ids.includes(a.id));
};

export const moveActivities = (trip, ids, date) => placeGroup(trip, pickActivities(trip, ids), date);

/** Copies have their own ids and no attachments. Returns the new ids. */
export function copyActivities(trip, ids, date) {
  const copies = pickActivities(trip, ids).map((a) => ({ ...a, id: newId(), date: undefined }));
  trip.activities.push(...copies);
  placeGroup(trip, copies, date);
  return copies.map((a) => a.id);
}

export function swapNotes(trip, a, b) {
  for (const d of trip.dayNotes) d.date = d.date === a ? b : d.date === b ? a : d.date;
  trip.dayNotes.sort((x, y) => x.date.localeCompare(y.date));
}

/** Exchange the activities and the notes of two days. Flights, stays and the days' own files stay. */
export function swapDays(trip, a, b) {
  for (const x of trip.activities) x.date = x.date === a ? b : x.date === b ? a : x.date;
  swapNotes(trip, a, b);
}

/** Where every activity is now, for undoing a move: it puts back days and order, and nothing else. */
export const places = (trip) => new Map(trip.activities.map(({ id, date, order }) => [id, { date, order }]));
export const restorePlaces = (trip, before) => trip.activities.forEach((a) => Object.assign(a, before.get(a.id)));

export function putStay(trip, values) {
  const existing = trip.stays.find((s) => s.id === values.id);
  if (existing) return Object.assign(existing, values);
  const stay = { name: '', address: '', bookingRef: '', url: '', phone: '', notes: '', ...values, id: values.id ?? newId() };
  trip.stays.push(stay);
  return stay;
}

export function putFlight(trip, values) {
  const existing = trip.flights.find((f) => f.id === values.id);
  if (existing) return Object.assign(existing, values);
  const flight = { from: '', to: '', departDate: '', departTime: '', arriveDate: '', arriveTime: '', airline: '', number: '', seat: '', bookingRef: '', url: '', notes: '', ...values, id: values.id ?? newId() };
  trip.flights.push(flight);
  return flight;
}

export function putDayNote(trip, date, { title, notes }) {
  const existing = trip.dayNotes.find((d) => d.date === date);
  if (existing) Object.assign(existing, { title, notes });
  else trip.dayNotes.push({ date, title, notes });
  trip.dayNotes = trip.dayNotes.filter((d) => d.title || d.notes).sort((a, b) => a.date.localeCompare(b.date));
}

/** Remove an activity, stay or flight with its attachment records. Returns the attachment paths to trash. */
export function removeItem(trip, type, id) {
  const key = { activity: 'activities', stay: 'stays', flight: 'flights' }[type];
  trip[key] = trip[key].filter((x) => x.id !== id);
  const gone = attachmentsOf(trip, type, id);
  trip.attachments = trip.attachments.filter((a) => !gone.includes(a));
  return gone.map((a) => a.path);
}

// ---------- names ----------

export function slug(text) {
  return String(text).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '') || 'trip';
}

/** Folder for a new trip, "2027-05-lisbon", with -2, -3, … when taken. */
export function tripDir(trip, taken) {
  const used = new Set([...taken].map((d) => d.toLowerCase()));
  const base = `${trip.startDate.slice(0, 7)}-${slug(trip.name)}`;
  for (let n = 1; ; n++) {
    const dir = n === 1 ? base : `${base}-${n}`;
    if (!used.has(dir)) return dir;
  }
}

/** A name Windows and Dropbox both accept, with "_" for blanks, at most 120 characters, extension kept. */
export function safeFileName(name) {
  let s = String(name ?? '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[.\s]+$/, '').trim().replace(/\s+/g, '_');
  if (s.length > 120) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 12 ? s.slice(dot) : '';
    s = s.slice(0, 120 - ext.length) + ext;
  }
  return s || 'file';
}

// The id in front also keeps reserved Windows names (CON, NUL, …) from ever being the whole name.
export const attachmentPath = (id, fileName) => `attachments/${id}-${safeFileName(fileName)}`;
// trip.json may come from elsewhere: never follow a path out of the attachments folder.
export const isAttachmentPath = (p) => typeof p === 'string' && /^attachments\/[^/\\]+$/.test(p) && !/^attachments\/\.+$/.test(p);

export const fileSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);
