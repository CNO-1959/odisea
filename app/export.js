// Export: one walk through the trip in date order, then Markdown text or a printable page from it.

import {
  activitiesOn, attachmentsOf, checkOutsOn, dateRange, dayDate, dayNote, safeUrl, shortDate, slug, sortedStays, staysOnNight, tripDays, unscheduled,
} from './model.js';
import { dateText, h, lines } from './dom.js';

export function itinerary(trip) {
  const withFiles = (type) => (item) => ({ ...item, files: attachmentsOf(trip, type, item.id) });
  return {
    name: trip.name,
    destination: trip.destination,
    range: dateRange(trip.startDate, trip.endDate),
    notes: trip.notes,
    files: attachmentsOf(trip, 'trip', trip.id),
    stays: sortedStays(trip).map(withFiles('stay')),
    days: tripDays(trip).map(({ n, date }) => {
      const { title, notes } = dayNote(trip, date);
      return {
        n, date, title,
        heading: `Day ${n}, ${dayDate(date)}${title ? `: ${title}` : ''}`,
        notes,
        files: attachmentsOf(trip, 'day', date),
        checkOuts: checkOutsOn(trip, date),
        stays: staysOnNight(trip, date),
        activities: activitiesOn(trip, date).map(withFiles('activity')),
      };
    }),
    unscheduled: unscheduled(trip).map(withFiles('activity')),
  };
}

export const timeText = (a) => (a.startTime ? a.startTime + (a.endTime ? `-${a.endTime}` : '') : '');
export const costText = (a) => (a.cost ? `${a.currency} ${a.cost}`.trim() : '');
export const exportName = (trip) => slug(trip.name);

// ---------- Markdown ----------

/** One line of plain text: line breaks removed and Markdown characters escaped. Notes are left as typed. */
const md = (text) => String(text).replace(/\s*\n\s*/g, ' ').trim().replace(/[\\`*_[\]<>|]/g, '\\$&');
const mdUrl = (url) => `<${safeUrl(url) ?? ''}>`;
const indent = (text, by) => text.trim().split(/\r?\n/).map((l) => (l ? by + l : l)).join('\n');

/** linkFiles makes attachment names link to attachments/…, as they are laid out in the .zip export. */
export function toMarkdown(trip, { linkFiles = false } = {}) {
  const it = itinerary(trip);
  const out = [];
  const block = (text) => { if (text.trim()) out.push(text.trimEnd(), ''); };
  const files = (list) => list.map((f) => (linkFiles ? `[${md(f.fileName)}](${encodeURI(f.path).replace(/[()#]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)})` : md(f.fileName))).join(', ');
  const fileLine = (list) => (list.length ? `Attachments: ${files(list)}` : '');

  const activity = (a) => {
    const details = [
      a.place && `Place: ${md(a.place)}`,
      costText(a) && `Cost: ${md(costText(a))}`,
      safeUrl(a.url) && `Link: ${mdUrl(a.url)}`,
      fileLine(a.files),
    ].filter(Boolean).map((l) => `  - ${l}`);
    if (a.notes.trim()) details.push('', indent(a.notes, '  '), '');
    return [`- ${[timeText(a), md(a.title)].filter(Boolean).join(' ')}`, ...details].join('\n');
  };

  block(`# ${md(it.name)}, ${it.range}`);
  block(it.destination && `Destination: ${md(it.destination)}`);
  block(it.notes);
  block(fileLine(it.files));

  if (it.stays.length) {
    block('## Stays');
    block(['| Name | Check-in | Check-out | Booking | Address |', '| --- | --- | --- | --- | --- |',
      ...it.stays.map((s) => `| ${[s.name, shortDate(s.checkIn), shortDate(s.checkOut), s.bookingRef, s.address].map(md).join(' | ')} |`)].join('\n'));
    for (const s of it.stays) {
      const details = [s.phone && `Phone: ${md(s.phone)}`, safeUrl(s.url) && `Link: ${mdUrl(s.url)}`, fileLine(s.files)].filter(Boolean).map((l) => `- ${l}`);
      if (details.length || s.notes.trim()) {
        block(`### ${md(s.name)}`);
        block(details.join('\n'));
        block(s.notes);
      }
    }
  }

  for (const d of it.days) {
    block(`## ${md(d.heading)}`);
    block([...d.checkOuts.map((s) => `Check out: ${md(s.name)}`), ...d.stays.map((s) => `Stay: ${md(s.name)}`)].join('  \n'));
    block(d.notes);
    block(d.activities.map(activity).join('\n'));
    block(fileLine(d.files));
  }
  if (it.unscheduled.length) {
    block('## Unscheduled');
    block(it.unscheduled.map(activity).join('\n'));
  }
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

// ---------- printable page (the browser's "Save as PDF" makes the PDF) ----------

export function toPrintView(trip) {
  const it = itinerary(trip);
  const files = (list) => list.length > 0 && h('p', { class: 'p-files' }, 'Attachments: ', list.map((f) => f.fileName).join(', '));
  const link = (url) => safeUrl(url) && h('a', { href: safeUrl(url) }, safeUrl(url));
  const notes = (text) => text.trim() && h('p', { class: 'p-notes' }, lines(text));
  const activity = (a) => h('li', {},
    h('span', { class: 'p-time' }, timeText(a)),
    h('div', {},
      h('strong', {}, a.title),
      h('p', { class: 'p-meta' }, [a.place, costText(a)].filter(Boolean).join(' · ')),
      link(a.url) && h('p', { class: 'p-meta' }, link(a.url)),
      notes(a.notes), files(a.files)));

  return h('article', { class: 'print-trip' },
    h('section', { class: 'p-cover' },
      h('h1', {}, it.name),
      h('p', { class: 'p-range' }, [it.range, it.destination].filter(Boolean).join(' · ')),
      notes(it.notes), files(it.files),
      it.stays.length > 0 && [
        h('h2', {}, 'Stays'),
        h('table', {},
          h('thead', {}, h('tr', {}, ['Name', 'Check-in', 'Check-out', 'Booking'].map((t) => h('th', {}, t)))),
          h('tbody', {}, it.stays.map((s) => h('tr', {},
            h('td', {}, h('strong', {}, s.name),
              h('p', { class: 'p-meta' }, [s.address, s.phone].filter(Boolean).join(' · ')),
              link(s.url) && h('p', { class: 'p-meta' }, link(s.url)), notes(s.notes), files(s.files)),
            h('td', {}, dateText(s.checkIn)), h('td', {}, dateText(s.checkOut)), h('td', {}, s.bookingRef))))),
      ]),
    it.days.map((d) => h('section', { class: 'p-day' },
      h('h2', {}, `Day ${d.n}, `, dateText(d.date), d.title && `: ${d.title}`),
      d.checkOuts.map((s) => h('p', { class: 'p-stay' }, `Check out: ${s.name}`)),
      d.stays.map((s) => h('p', { class: 'p-stay' }, `Stay: ${s.name}`)),
      notes(d.notes),
      d.activities.length > 0 && h('ul', { class: 'p-activities' }, d.activities.map(activity)),
      files(d.files))),
    it.unscheduled.length > 0 && h('section', { class: 'p-day' }, h('h2', {}, 'Unscheduled'), h('ul', { class: 'p-activities' }, it.unscheduled.map(activity))));
}
