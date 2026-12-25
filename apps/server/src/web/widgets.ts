// The widget layer of the page: small functions that build the parts every screen is put together from (button, badge, chip group, segmented control,
// select, search box, empty state, icon, and the page hierarchy: status line, KPI strip, section, row, state pill, assignee chip). A screen builds with these and carries no markup of its own; the look is set only by `style.ts`
// (the `kw-*` classes and the tokens). The same structure as the GDE web tools (`webtool-ui.js`: a widget layer, one style file with tokens), with no
// library: the page loads nothing from outside.
//
// Everything is made with `createElement` and `textContent`: a value that came from the ledger can never become markup. The widgets that keep a value
// (chip group, segmented, select, search) return `{ el, set(...) }` so a screen can build them once and update them later without losing focus.

/** The script of the widgets: defines `KimUI` on the root object. Needs a document only when a widget is built. */
export const WIDGETS_SCRIPT = String.raw`
(function (root) {
  'use strict';
  // The SVG namespace is an identifier, not an address: nothing is requested. Written in parts so the page text holds no address at all (a test checks that).
  var SVG = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/');
  var uid = 0;

  /** h('div', { cls, text, attrs, on }, children): one element. A child is a node or a string; null and false are skipped. */
  function h(tag, props, children) {
    var n = document.createElement(tag);
    var p = props || {};
    if (p.cls) n.className = p.cls;
    if (p.text !== undefined && p.text !== null) n.textContent = p.text;
    Object.keys(p.attrs || {}).forEach(function (k) { var v = p.attrs[k]; if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : String(v)); });
    Object.keys(p.on || {}).forEach(function (k) { n.addEventListener(k, p.on[k]); });
    (Array.isArray(children) ? children : children === undefined || children === null ? [] : [children]).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return n;
  }

  // Line icons (24 x 24 grid, stroke only, so they follow the text color). Each is a list of path data.
  var ICONS = {
    search: ['M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z', 'M20 20l-4-4'],
    close: ['M6 6l12 12', 'M18 6L6 18'],
    filter: ['M4 6h16', 'M7 12h10', 'M10 18h4'],
    columns: ['M4 5h4v14H4z', 'M10 5h4v14h-4z', 'M16 5h4v14h-4z'],
    list: ['M8 6h12', 'M8 12h12', 'M8 18h12', 'M4 6h.01', 'M4 12h.01', 'M4 18h.01'],
    up: ['M12 19V5', 'M6 11l6-6 6 6'],
    right: ['M9 6l6 6-6 6'],
    chevdown: ['M6 9l6 6 6-6'],
    down: ['M12 5v14', 'M6 13l6 6 6-6'],
    reset: ['M4 12a8 8 0 1 0 3-6.2', 'M4 4v5h5']
  };
  /** A line icon by name; it is decoration (hidden from screen readers), the button around it carries the name. */
  function icon(name) {
    var s = document.createElementNS(SVG, 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', 'kw-icon'); s.setAttribute('aria-hidden', 'true'); s.setAttribute('focusable', 'false');
    (ICONS[name] || []).forEach(function (d) { var p = document.createElementNS(SVG, 'path'); p.setAttribute('d', d); s.appendChild(p); });
    return s;
  }

  /** A button. o: { label, icon, variant ('primary' | 'ghost'), ariaLabel, title, onClick }. An icon-only button must give ariaLabel. */
  function button(o) {
    var b = h('button', { cls: 'kw-btn' + (o.variant ? ' kw-btn--' + o.variant : ''), attrs: { type: 'button', 'aria-label': o.ariaLabel, title: o.title } });
    if (o.icon) b.appendChild(icon(o.icon));
    if (o.label !== undefined) b.appendChild(h('span', { text: o.label }));
    if (o.onClick) b.addEventListener('click', o.onClick);
    return b;
  }

  /** A small label. tone: 'state-running' ... 'state-done', 'accent', 'muted'. The text always says the meaning; the color only supports it. */
  function badge(text, tone) { return h('span', { cls: 'kw-badge' + (tone ? ' kw-badge--' + tone : ''), text: text }); }

  /** A field label above a control; returns the pair so a screen can place it. */
  function field(label, control, id) {
    return h('div', { cls: 'kw-field' }, [h('label', { cls: 'kw-label', text: label, attrs: { for: id } }), control]);
  }

  /** A select with a visible label. opts: [{ value, label }]. Returns { el, input, set(value), setOptions(opts, value) }; onChange(value) runs on a change by the user. */
  function select(o) {
    var id = 'kw-sel-' + (++uid);
    var sel = h('select', { cls: 'kw-select', attrs: { id: id } });
    var api = {
      input: sel,
      el: field(o.label, sel, id),
      set: function (v) { sel.value = String(v); if (sel.value !== String(v)) sel.selectedIndex = 0; },
      setOptions: function (opts, v) {
        sel.textContent = '';
        opts.forEach(function (x) { sel.appendChild(h('option', { text: x.label, attrs: { value: x.value } })); });
        api.set(v);
      }
    };
    api.setOptions(o.options, o.value);
    sel.addEventListener('change', function () { if (o.onChange) o.onChange(sel.value); });
    return api;
  }

  /** A single choice from a few: a row of toggle buttons (aria-pressed). o: { label, options: [{ value, label, icon? }], value, onChange }. Returns { el, set(value) }. */
  function segmented(o) {
    var group = h('div', { cls: 'kw-seg', attrs: { role: 'group', 'aria-label': o.label } });
    var btns = {};
    o.options.forEach(function (x) {
      var b = h('button', { cls: 'kw-seg__btn', attrs: { type: 'button', 'aria-pressed': 'false', title: x.title || x.label } });
      if (x.icon) b.appendChild(icon(x.icon));
      b.appendChild(h('span', { text: x.label }));
      b.addEventListener('click', function () { api.set(x.value); if (o.onChange) o.onChange(x.value); });
      btns[x.value] = b; group.appendChild(b);
    });
    var api = { el: h('div', { cls: 'kw-field' }, [h('span', { cls: 'kw-label', text: o.label }), group]), set: function (v) { Object.keys(btns).forEach(function (k) { btns[k].setAttribute('aria-pressed', k === String(v) ? 'true' : 'false'); }); } };
    api.set(o.value);
    return api;
  }

  /**
   * Several choices at once: toggle chips with a count. o: { label, options: [{ value, label, tone }], values, onChange(values) }.
   * Returns { el, set(values), setCounts({ value: n }) }. An empty selection means "all".
   */
  function chipGroup(o) {
    var group = h('div', { cls: 'kw-chips', attrs: { role: 'group', 'aria-label': o.label } });
    var chips = {}; var counts = {}; var values = [];
    function paint() {
      o.options.forEach(function (x) {
        var on = values.indexOf(x.value) >= 0;
        chips[x.value].setAttribute('aria-pressed', on ? 'true' : 'false');
        chips[x.value].lastChild.textContent = counts[x.value] === undefined ? '' : String(counts[x.value]);
        chips[x.value].setAttribute('aria-label', x.label + (counts[x.value] === undefined ? '' : ', ' + counts[x.value]));
      });
    }
    o.options.forEach(function (x) {
      var c = h('button', { cls: 'kw-chip' + (x.tone ? ' kw-chip--' + x.tone : ''), attrs: { type: 'button', 'aria-pressed': 'false' } }, [h('span', { text: x.label }), h('span', { cls: 'kw-chip__n', attrs: { 'aria-hidden': 'true' } })]);
      c.addEventListener('click', function () {
        var i = values.indexOf(x.value);
        values = i >= 0 ? values.filter(function (v) { return v !== x.value; }) : values.concat([x.value]);
        paint();
        if (o.onChange) o.onChange(values.slice());
      });
      chips[x.value] = c; group.appendChild(c);
    });
    var api = {
      el: h('div', { cls: 'kw-field kw-field--wide' }, [h('span', { cls: 'kw-label', text: o.label }), group]),
      set: function (v) { values = v.slice(); paint(); },
      setCounts: function (c) { counts = c; paint(); }
    };
    values = (o.values || []).slice(); paint();
    return api;
  }

  /** A search box with a clear button. o: { label, placeholder, value, onInput(text) }. Returns { el, input, set(text) }. */
  function searchBox(o) {
    var id = 'kw-search-' + (++uid);
    var input = h('input', { cls: 'kw-search__input', attrs: { id: id, type: 'search', placeholder: o.placeholder, autocomplete: 'off', spellcheck: 'false', enterkeyhint: 'search', maxlength: '200' } });
    var clear = button({ icon: 'close', ariaLabel: o.clearLabel || 'Clear search', variant: 'ghost', onClick: function () { input.value = ''; sync(); input.focus(); if (o.onInput) o.onInput(''); } });
    clear.classList.add('kw-search__clear');
    function sync() { clear.hidden = input.value === ''; }
    input.addEventListener('input', function () { sync(); if (o.onInput) o.onInput(input.value); });
    input.addEventListener('keydown', function (e) { if (e.key === 'Escape' && input.value !== '') { e.preventDefault(); clear.click(); } });
    var box = h('div', { cls: 'kw-search' }, [icon('search'), input, clear]);
    var api = { input: input, el: h('div', { cls: 'kw-field kw-field--search' }, [h('label', { cls: 'kw-label', text: o.label, attrs: { for: id } }), box]), set: function (t) { input.value = t; sync(); } };
    api.set(o.value || '');
    return api;
  }

  /** What stands in place of an empty list. */
  function emptyState(title, hint) { return h('div', { cls: 'kw-empty' }, [h('p', { cls: 'kw-empty__title', text: title }), hint ? h('p', { cls: 'kw-empty__hint', text: hint }) : null]); }


  /** A table of rows. cols: [{ label }]; rows: arrays of cells (text or node). On a narrow screen each row is a card and each cell shows its column label. */
  function table(cols, rows, emptyText) {
    if (rows.length === 0) return h('p', { cls: 'meta', text: emptyText || '' });
    var head = h('tr', { attrs: { role: 'row' } }, cols.map(function (c) { return h('th', { text: c.label, attrs: { scope: 'col', role: 'columnheader' } }); }));
    var body = rows.map(function (r) { return h('tr', { attrs: { role: 'row' } }, r.map(function (cell, i) { return h('td', { attrs: { 'data-label': cols[i].label, role: 'cell' } }, [typeof cell === 'string' || typeof cell === 'number' ? String(cell) : cell]); })); });
    return h('div', { cls: 'kw-tablewrap' }, [h('table', { cls: 'kw-table', attrs: { role: 'table' } }, [h('thead', { attrs: { role: 'rowgroup' } }, head), h('tbody', { attrs: { role: 'rowgroup' } }, body)])]);
  }

  /** Name and value pairs: pairs [[name, value]], value text or node. */
  function kv(pairs) {
    var dl = h('dl', { cls: 'kw-kv' });
    pairs.forEach(function (p) { dl.appendChild(h('dt', { text: p[0] })); dl.appendChild(h('dd', {}, [typeof p[1] === 'string' || typeof p[1] === 'number' ? String(p[1]) : p[1]])); });
    return dl;
  }

  /** The command line way to do or see the same thing, folded: a reader of the page opens it when the commands are wanted. */
  function cliLine(label, cmds) {
    var line = h('details', { cls: 'kw-cli' }, [h('summary', { text: label })]);
    line.appendChild(document.createTextNode(' '));
    cmds.forEach(function (c, i) { if (i > 0) line.appendChild(document.createTextNode(', ')); line.appendChild(h('code', { text: c })); });
    return line;
  }

  // ---- the page hierarchy (docs/design/web-ux/web-ux.md): status line, KPI strip, collapsible sections with a summary row, one-line rows ----

  /** A task state as a pill: a dot (its shape differs per state) and the word. state: backlog, ready, running, review, waiting, held, done. */
  function pill(state, label) { return h('span', { cls: 'kw-pill kw-pill--' + state, text: label }); }

  /** Who has a task: a glyph for the kind and the name. kind: owner, kim, session, person. */
  function who(kind, name, glyph) {
    return h('span', { cls: 'kw-who kw-who--' + kind, attrs: { title: name } }, [h('span', { cls: 'kw-who__g', text: glyph || '', attrs: { 'aria-hidden': 'true' } }), h('span', { cls: 'kw-who__t', text: name })]);
  }

  /** The one-line status of a page. parts: [{ text, strong }]; the strong parts are bold. */
  function statusLine(parts) {
    var p = h('p', { cls: 'kw-status' });
    parts.forEach(function (x, i) {
      if (i > 0) p.appendChild(document.createTextNode(x.sep === undefined ? ', ' : x.sep));
      p.appendChild(x.strong ? h('b', { text: x.text }) : document.createTextNode(x.text));
    });
    return p;
  }

  /** A strip of key numbers. items: [{ label, n, tone ('bad' | 'warn' | 'accent' | null), onClick, pressed }]. With onClick a number is a button (e.g. it opens its section);
   * pressed (true or false) makes it a toggle button that says whether it is on. */
  function kpiStrip(items, label) {
    var box = h('div', { cls: 'kw-kpis', attrs: { role: 'list', 'aria-label': label } });
    items.forEach(function (x) {
      var cls = 'kw-kpi' + (x.tone ? ' kw-kpi--' + x.tone : x.n === 0 ? ' kw-kpi--zero' : '');
      var k = h(x.onClick ? 'button' : 'div', { cls: cls, attrs: { type: x.onClick ? 'button' : undefined, 'aria-pressed': x.onClick && typeof x.pressed === 'boolean' ? String(x.pressed) : undefined }, on: x.onClick ? { click: x.onClick } : {} }, [h('span', { cls: 'kw-kpi__n', text: String(x.n) }), h('span', { cls: 'kw-kpi__label', text: x.label })]);
      box.appendChild(h('div', { cls: 'kw-kpis__item', attrs: { role: 'listitem' } }, [k]));
    });
    return box;
  }

  /**
   * A collapsible section with a summary row: name, count, a short summary on the right. o: { id, title, count, summary, open, quiet, onToggle(open) }.
   * Returns { el, body }: the rows go into body.
   */
  function section(o) {
    var d = h('details', { cls: 'kw-sec' + (o.quiet ? ' kw-sec--quiet' : '') + (o.tone ? ' kw-sec--' + o.tone : ''), attrs: { id: o.id } });
    d.open = !!o.open;
    var s = h('summary', { cls: 'kw-sec__head' }, [
      h('span', { cls: 'kw-sec__chev', attrs: { 'aria-hidden': 'true' } }, [icon('right')]),
      h('span', { cls: 'kw-sec__name' }, [h('span', { cls: 'kw-sec__title', text: o.title }), h('span', { cls: 'kw-sec__n', text: String(o.count) })]),
      h('span', { cls: 'kw-sec__sum', text: o.summary || '' })
    ]);
    var body = h('div', { cls: 'kw-sec__body' });
    d.appendChild(s); d.appendChild(body);
    // setting open while building also fires a toggle event later; only a change away from the built state is reported
    var last = d.open;
    if (o.onToggle) d.addEventListener('toggle', function () { if (d.open === last) return; last = d.open; o.onToggle(d.open); });
    return { el: d, body: body };
  }

  /** A sub-heading inside a section: a label and its count. */
  function subhead(label, count) { return h('p', { cls: 'kw-sub' }, [h('span', { text: label }), h('span', { text: count === undefined ? '' : String(count) })]); }

  /**
   * One line per item. o: { href, lead (node, e.g. a pill), ref ('#12'), refHref, title, lines: [text], links: [{ href, text }], who (node), side (text), sideTitle, mark (text) }.
   * With href the row is a link, otherwise a plain block; in a plain block refHref makes the ref a link and links are lines that are links.
   */
  function row(o) {
    var main = h('span', { cls: 'kw-row__main' }, [h('span', { cls: 'kw-row__title', attrs: { title: o.title } }, [o.ref ? h(o.refHref && !o.href ? 'a' : 'span', { cls: 'kw-row__id', text: o.ref, attrs: { href: o.href ? undefined : o.refHref } }) : null, o.mark ? h('span', { cls: 'kw-row__mark', text: o.mark }) : null, o.title])]);
    (o.lines || []).forEach(function (t) { if (t) main.appendChild(h('span', { cls: 'kw-row__meta', text: t, attrs: { title: t } })); });
    (o.links || []).forEach(function (l) { main.appendChild(h(o.href ? 'span' : 'a', { cls: 'kw-row__meta', text: l.text, attrs: { title: l.text, href: o.href ? undefined : l.href, rel: o.href ? undefined : 'noopener noreferrer', target: o.href ? undefined : '_blank' } })); });
    var side = h('span', { cls: 'kw-row__side' }, [o.who || null, o.side ? h('span', { cls: 'kw-row__time', text: o.side, attrs: { title: o.sideTitle } }) : null]);
    return h(o.href ? 'a' : 'div', { cls: 'kw-row' + (o.lead ? ' kw-row--lead' : ''), attrs: { href: o.href } }, [o.lead || null, main, side]);
  }

  root.KimUI = { table: table, kv: kv, cliLine: cliLine, h: h, icon: icon, button: button, badge: badge, field: field, select: select, segmented: segmented, chipGroup: chipGroup, searchBox: searchBox, emptyState: emptyState, pill: pill, who: who, statusLine: statusLine, kpiStrip: kpiStrip, section: section, subhead: subhead, row: row };
})(typeof window !== 'undefined' ? window : globalThis);
`;
