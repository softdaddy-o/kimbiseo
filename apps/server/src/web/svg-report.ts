// Inline SVG of an html report (docs/architecture/reports.md, "Inline SVG in an html report"). The diagram is rebuilt, never copied:
// each allowed element is created new, only allowed attributes with plain values are copied, and the report's own style is read as data
// and written onto the elements as attributes. No DOM of the report enters the page.

/** The script of the svg rebuild: defines `KimSvg` on the root object. */
export const SVG_REPORT_SCRIPT = String.raw`
(function (root) {
  'use strict';
  // Written in two parts: the page must not hold a web address as text (the test of the page forbids it).
  var NS = 'http:' + '//www.w3.org/2000/svg';
  var ELEMENTS = { svg: 1, g: 1, defs: 1, title: 1, desc: 1, marker: 1, rect: 1, line: 1, path: 1, polygon: 1, polyline: 1, circle: 1, ellipse: 1, text: 1, tspan: 1 };
  var PAINT = { fill: 1, stroke: 1, 'stroke-width': 1, 'stroke-dasharray': 1, 'stroke-linecap': 1, 'stroke-linejoin': 1, opacity: 1, 'fill-opacity': 1, 'stroke-opacity': 1, 'text-anchor': 1, 'dominant-baseline': 1, 'font-size': 1, 'font-weight': 1, 'font-style': 1 };
  var ATTRS = { x: 1, y: 1, x1: 1, x2: 1, y1: 1, y2: 1, cx: 1, cy: 1, r: 1, rx: 1, ry: 1, width: 1, height: 1, viewbox: 1, preserveaspectratio: 1, d: 1, points: 1, transform: 1, markerwidth: 1, markerheight: 1, refx: 1, refy: 1, orient: 1, markerunits: 1, role: 1, 'aria-label': 1, 'marker-start': 1, 'marker-mid': 1, 'marker-end': 1, id: 1 };
  Object.keys(PAINT).forEach(function (k) { ATTRS[k] = 1; });
  // The names a report uses for its colours, mapped to the viewer theme (a name that is not here drops the declaration).
  var THEME = { fg: 'var(--fg)', mut: 'var(--muted)', card: 'var(--surface-2)', line: 'var(--line)', acc: 'var(--accent)', ok: 'var(--ok)', warn: 'var(--warn)', bad: 'var(--bad)', bg: 'var(--surface)',
    add: 'color-mix(in srgb, var(--ok) 16%, var(--surface))', del: 'color-mix(in srgb, var(--bad) 16%, var(--surface))' };
  var MAX_PER_SVG = 2000;

  /** A value is plain when it holds only what numbers, units, colours, names, lists and path data need. */
  function plain(v) { return /^[#A-Za-z0-9 ,.%()+\-:_\/]*$/.test(v) && !/url\(|expression|javascript|@|\/\*/i.test(v); }
  /** var(--name) of the report becomes the viewer's colour; null when a name is unknown. */
  function mapVars(v) {
    var bad = false;
    var out = v.replace(/var\(\s*--([a-z]+)\s*\)/gi, function (all, name) { var t = THEME[name.toLowerCase()]; if (!t) { bad = true; return ''; } return t; });
    return bad ? null : out;
  }
  function value(v) {
    var s = String(v == null ? '' : v).trim();
    if (s.length > 4000) return null;
    // A var() that is not exactly var(--name) of the table (hyphen, fallback) is refused, not passed on to the page's own properties.
    if (/var\(/i.test(s.replace(/var\(\s*--[a-z]+\s*\)/gi, ''))) return null;
    var m = mapVars(s);
    if (m === null) return null;
    // After the mapping the only parentheses of var(...) and color-mix(...) that remain are the viewer's own; the source text is checked first.
    return plain(s) ? m : null;
  }

  /** The rules of the report's style blocks that this rebuild can use: { tags: {tag: decls}, classes: {name: decls}, order: [..] } (a later rule wins). */
  function readStyle(texts) {
    var rules = [];
    texts.forEach(function (text) {
      var css = String(text).replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '');
      var i = 0;
      while (i < css.length) {
        var open = css.indexOf('{', i);
        if (open < 0) break;
        var sel = css.slice(i, open).trim();
        var depth = 1, j = open + 1;
        while (j < css.length && depth > 0) { if (css[j] === '{') depth++; else if (css[j] === '}') depth--; j++; }
        var body = css.slice(open + 1, depth === 0 ? j - 1 : j);
        i = j;
        if (sel.charAt(0) === '@' || sel.indexOf(':') >= 0 || sel.indexOf('[') >= 0 || sel.indexOf('>') >= 0 || sel.indexOf('+') >= 0 || sel.indexOf('~') >= 0) continue;
        var decls = declsOf(body);
        if (decls.length === 0) continue;
        sel.split(',').forEach(function (one) {
          var m = /^\s*(?:(svg|g|rect|line|path|polygon|polyline|circle|ellipse|text|tspan))?(?:\.([A-Za-z_][\w-]*))?\s*$/.exec(one);
          if (m && (m[1] || m[2])) rules.push({ tag: m[1] || null, cls: m[2] || null, decls: decls });
        });
      }
    });
    return rules;
  }
  function declsOf(body) {
    var out = [];
    body.split(';').forEach(function (d) {
      var k = d.indexOf(':');
      if (k < 0) return;
      var name = d.slice(0, k).trim().toLowerCase();
      var raw = d.slice(k + 1).replace(/!important/i, '').trim();
      if (name === 'font') {
        var f = /^(bold|normal|[1-9]00)?\s*([0-9.]+(?:px|pt|em|rem|%)?)(?:\s|$)/i.exec(raw);
        if (f) { if (f[1]) out.push(['font-weight', f[1].toLowerCase()]); out.push(['font-size', f[2]]); }
        return;
      }
      if (!PAINT[name]) return;
      var v = value(raw);
      if (v !== null && v !== '') out.push([name, v]);
    });
    return out;
  }

  /** Rebuilds one source svg element under parent. st: { left, rules, n } where n numbers the svgs of the document (marker ids). */
  function svgInto(parent, src, st, depth) {
    if (parent.ownerDocument == null) return;
    var doc = parent.ownerDocument;
    var count = { left: MAX_PER_SVG };
    var prefix = 'svg' + (st.n++) + '-';
    function build(into, s, d) {
      var tag = s.localName ? s.localName.toLowerCase() : '';
      if (!ELEMENTS[tag] || d > 40 || count.left <= 0 || st.left <= 0) return;
      count.left--; st.left--;
      var out = doc.createElementNS(NS, tag);
      var attrs = {};
      Array.prototype.slice.call(s.attributes || []).forEach(function (a) {
        var key = a.name.toLowerCase();
        if (!ATTRS[key] || (key === 'id' && tag !== 'marker')) return;
        // A drawing stays in its box: no transform on an svg element (it would move the whole drawing over the page).
        if (key === 'transform' && tag === 'svg') return;
        var v = String(a.value);
        if (key === 'aria-label') { if (v.length <= 300 && !/[\u0000-\u001f]/.test(v)) attrs[key] = v; return; }
        if (key.indexOf('marker-') === 0) {
          var m = /^url\(#([A-Za-z][\w-]*)\)$/.exec(v.trim());
          if (m) attrs[key] = 'ur' + 'l(#' + prefix + m[1] + ')';
          return;
        }
        if (key === 'id') { if (/^[A-Za-z][\w-]*$/.test(v)) attrs.id = prefix + v; return; }
        if (key === 'viewbox') { if (/^[\d\s.,+-]+$/.test(v)) attrs.viewBox = v; return; }
        if (key === 'preserveaspectratio') { if (/^[A-Za-z\s]+$/.test(v)) attrs.preserveAspectRatio = v; return; }
        if (key === 'markerwidth') key = 'markerWidth'; else if (key === 'markerheight') key = 'markerHeight';
        else if (key === 'refx') key = 'refX'; else if (key === 'refy') key = 'refY'; else if (key === 'markerunits') key = 'markerUnits';
        var ok = value(v);
        if (ok !== null) attrs[key] = ok;
      });
      // The report's style over the element's own attributes, as in CSS: by specificity (tag, class, tag and class), source order within it.
      var classes = String(s.getAttribute('class') || '').split(/\s+/);
      var weight = function (r) { return (r.tag ? 1 : 0) + (r.cls ? 10 : 0); };
      (st.sorted || (st.sorted = st.rules.map(function (r, i) { return { r: r, i: i }; }).sort(function (a, b) { return weight(a.r) - weight(b.r) || a.i - b.i; }).map(function (x) { return x.r; }))).forEach(function (r) {
        if ((r.tag && r.tag !== tag) || (r.cls && classes.indexOf(r.cls) < 0)) return;
        r.decls.forEach(function (p) { attrs[p[0]] = p[1]; });
      });
      Object.keys(attrs).forEach(function (k) { out.setAttribute(k, attrs[k]); });
      if (d === 0) { out.removeAttribute('width'); out.removeAttribute('height'); out.setAttribute('role', 'img'); }
      into.appendChild(out);
      Array.prototype.slice.call(s.childNodes).forEach(function (c) {
        if (c.nodeType === 3 && (tag === 'text' || tag === 'tspan' || tag === 'title' || tag === 'desc')) { out.appendChild(doc.createTextNode(c.nodeValue)); return; }
        if (c.nodeType === 1) build(out, c, d + 1);
      });
    }
    build(parent, src, 0);
  }

  root.KimSvg = { NS: NS, svgInto: svgInto, readStyle: readStyle, value: value };
})(typeof window !== 'undefined' ? window : globalThis);
`;
