// Small DOM helpers: element builder, dialogs, toasts, downloads. Text is always set as text,
// never as HTML, so nothing in a trip file can run in the page.

import { addDays, dayDate, isDate, isSunday } from './model.js';

/** h('a', { href, class, onclick }, children…). null, false and '' children are skipped. */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'value') el.value = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat(Infinity).filter((c) => c || c === 0));
  return el;
}

/** Text with its line breaks and web links. */
export function lines(text) {
  return String(text).trim().split(/\r?\n/).flatMap((line, i) => [
    i > 0 && h('br'),
    ...line.split(/(https?:\/\/[^\s<>"]*[^\s<>".,;:!?)])/i).map((part, j) => (j % 2 ? h('a', { href: part, target: '_blank', rel: 'noopener noreferrer' }, part) : part)),
  ]);
}

/** "Sun 9 May", in red for a Sunday. */
export const dateText = (date) => h('span', { class: isSunday(date) ? 'sunday' : '' }, dayDate(date));

/** action: { label, run } adds a button, and more time to press it. */
export function toast(message, kind = 'info', action = null) {
  const el = h('div', { class: `toast ${kind}`, role: kind === 'bad' ? 'alert' : 'status' }, message,
    action && h('button', { type: 'button', onclick: () => { el.remove(); action.run(); } }, action.label));
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), action ? 12000 : kind === 'bad' ? 9000 : 4000);
}

export function download(name, blob) {
  const url = URL.createObjectURL(blob);
  h('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function openDialog(content, { wide = false, dismissable = true } = {}) {
  return new Promise((resolve) => {
    const dialog = h('dialog', { class: wide ? 'wide' : '' });
    let result = null;
    dialog.append(...content((value) => { result = value; dialog.close(); }));
    dialog.addEventListener('cancel', (e) => { if (e.target === dialog && !dismissable) e.preventDefault(); });
    dialog.addEventListener('close', () => {
      // Chrome closes on a second Esc even when the first was refused: ask again.
      if (result === null && !dismissable) { dialog.showModal(); return; }
      dialog.remove();
      resolve(result);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

/** choices: [{ value, label, class }]. Resolves to the chosen value, or null when dismissed. */
export function choose(title, body, choices, options) {
  return openDialog((close) => [
    h('h2', {}, title),
    [body].flat().map((b) => (typeof b === 'string' ? h('p', {}, b) : b)),
    h('div', { class: 'actions' }, choices.map((c) => h('button', { type: 'button', class: c.class ?? 'secondary', onclick: () => close(c.value) }, c.label))),
  ].flat(), options);
}

/** A list to pick one from: [{ value, label, detail }]. Resolves to the value, or null when dismissed. */
export function pickFrom(title, body, items) {
  return openDialog((close) => [
    h('h2', {}, title),
    h('p', { class: 'muted' }, body),
    h('ul', { class: 'pick-list' }, items.map((i) => h('li', {}, h('button', { type: 'button', class: 'secondary', onclick: () => close(i.value) }, h('strong', {}, i.label), h('span', { class: 'muted' }, i.detail))))),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', onclick: () => close(null) }, 'Cancel')),
  ]);
}

export const confirmDelete = async (title, body, label = 'Delete') => (await choose(title, body, [
  { value: 'no', label: 'Cancel' }, { value: 'yes', label, class: 'danger' },
])) === 'yes';

/**
 * An edit panel. fields: [{ name, label, type, options, half, dayAfter, sameDay }] with type text (default),
 * date, time, url, tel, textarea, select or files. check(values) returns an error text or null.
 * dayAfter names another date field: this one is set to the day after it until the user picks a date here.
 * sameDay does the same with the day itself.
 * Resolves to the values, to 'delete' (only with deleteLabel), or to null when cancelled.
 * A files field gives values.newFiles (File[]) and values.removedFiles (attachment ids).
 */
export function formDialog({ title, fields, values = {}, check = () => null, saveLabel = 'Save', deleteLabel = null }) {
  return openDialog((close) => {
    const inputs = {};
    const newFiles = [];
    const removedFiles = [];
    let hasFiles = false;

    const filesField = (f) => {
      hasFiles = true;
      const list = h('ul', { class: 'files' });
      const row = (name, onRemove) => {
        const li = h('li', {}, h('span', { class: 'file-name' }, name), h('button', { type: 'button', class: 'small secondary', 'aria-label': `Remove ${name}`, onclick: () => { onRemove(); li.remove(); } }, 'Remove'));
        list.append(li);
      };
      for (const a of f.existing) row(a.fileName, () => removedFiles.push(a.id));
      const picker = h('input', { type: 'file', multiple: true, id: `f-${f.name}`, onchange: () => {
        for (const file of picker.files) { newFiles.push(file); row(file.name, () => newFiles.splice(newFiles.indexOf(file), 1)); }
        picker.value = '';
      } });
      return h('div', { class: 'field' }, h('label', { for: `f-${f.name}` }, f.label), list, picker);
    };

    const field = (f) => {
      if (f.type === 'files') return filesField(f);
      const id = `f-${f.name}`;
      let input;
      if (f.type === 'textarea') input = h('textarea', { id, rows: 4 });
      else if (f.type === 'select') input = h('select', { id }, f.options.map((o) => h('option', { value: o.value, class: o.class }, o.label)));
      else input = h('input', { id, type: f.type === 'url' ? 'text' : f.type ?? 'text', inputmode: f.type === 'url' ? 'url' : f.inputmode, placeholder: f.placeholder, autocomplete: 'off' });
      input.value = values[f.name] ?? '';
      inputs[f.name] = input;
      return h('div', { class: f.half ? 'field half' : 'field' }, h('label', { for: id }, f.label), input);
    };

    const followDate = (f) => {
      const first = inputs[f.dayAfter ?? f.sameDay];
      const last = inputs[f.name];
      // Equal dates on a same-day field are the usual case, so they keep moving together.
      let automatic = !last.value || Boolean(f.sameDay && last.value === first.value);
      last.addEventListener('input', () => { automatic = !last.value; });
      first.addEventListener('input', () => {
        if (!isDate(first.value) || !(automatic || last.value < first.value)) return;
        last.value = addDays(first.value, f.dayAfter ? 1 : 0);
        automatic = true;
      });
    };

    const error = h('p', { class: 'form-error', role: 'alert' });
    const form = h('form', { novalidate: true, onsubmit: (e) => {
      e.preventDefault();
      const result = Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.value.trim()]));
      // A half-typed date or time reads as empty; say so rather than dropping it.
      const problem = Object.values(inputs).some((el) => el.validity.badInput) ? 'A date or time is not complete.' : check(result);
      if (problem) { error.textContent = problem; return; }
      if (hasFiles) Object.assign(result, { newFiles, removedFiles });
      close(result);
    } },
    h('div', { class: 'fields' }, fields.map(field)),
    error,
    h('div', { class: 'actions' },
      deleteLabel && h('button', { type: 'button', class: 'danger', onclick: () => close('delete') }, deleteLabel),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'secondary', onclick: () => close(null) }, 'Cancel'),
      h('button', { type: 'submit' }, saveLabel)));
    fields.filter((f) => f.dayAfter || f.sameDay).forEach(followDate);
    return [h('h2', {}, title), form];
  }, { wide: true });
}
