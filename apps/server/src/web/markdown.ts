// The basic reading pattern of the web: text that a person or a session wrote (a comment, a result, a description) becomes paragraphs with the line breaks it
// had, lists, bold and italic, code, links, quotes, headings and tables. It is one pattern for every text on the page, not a feature of one page (1995).
//
// Two steps, so the first needs no DOM: `parse(text)` turns the text into a small tree of plain objects; `render(text, doc)` builds the elements from that
// tree. A value is put in with `createTextNode` or `textContent` only, so text can never become markup. A link is made only for an http or https address
// (checked when the tree is built; anything else stays as the text that was written), and opens in a new tab without the opener.
//
// Only the marks people really write are read. A mark that is not complete (an open code fence, a lone star) stays as the text it was. A Windows path such as
// C:\src\x is left alone: there is no backslash escape.

/** The script of the pattern: defines `KimMarkdown` on the root object. */
export const MARKDOWN_SCRIPT = String.raw`
(function (root) {
  'use strict';
  var MAX_CHARS = 100000;
  var MAX_DEPTH = 5;
  var TICK = '\x60';

  /** An address that may become a link: http or https, a host, no space, quote, angle bracket or control character. */
  function webAddress(u) {
    u = String(u).trim();
    if (u.length > 2000 || !/^https?:\/\/[^\s\/?#]+/i.test(u) || /[\s<>"\x60\x00-\x1f]/.test(u)) return null;
    return u;
  }
  /** A letter or digit of any script (Korean included) or an underscore: a mark next to one is part of a word (snake_case), not emphasis. */
  function isWord(c) { return c !== undefined && c !== '' && /[\p{L}\p{N}_]/u.test(c); }
  // Every scan is bounded, so no text (a log, a pasted table, hostile input) can make the page work for seconds: a mark finds its partner within SPAN characters.
  var SPAN = 1000;

  /** One line of text (or lines joined with a newline) into inline nodes: text, code, strong, em, link, taskref, br. */
  function inline(s, noLink, depth) {
    s = String(s);
    var out = [];
    var buf = '';
    var i = 0;
    var n = s.length;
    var tickFail = {}; // run length -> the first position from which no matching run follows (a later opener of that length needs no new scan)
    function flush() { if (buf !== '') { out.push({ t: 'text', v: buf }); buf = ''; } }
    while (i < n) {
      var c = s.charAt(i);
      if (c === '\n') { flush(); out.push({ t: 'br' }); i++; continue; }
      if (c === TICK) {
        var k = 1; while (s.charAt(i + k) === TICK) k++;
        var run = s.substr(i, k);
        var close = tickFail[k] !== undefined && i >= tickFail[k] ? -1 : s.indexOf(run, i + k);
        while (close >= 0 && s.charAt(close + k) === TICK) close = s.indexOf(run, close + k + 1);
        if (close < 0 && tickFail[k] === undefined) tickFail[k] = i;
        if (close >= 0) {
          var code = s.slice(i + k, close).replace(/\n/g, ' ');
          if (code.length > 2 && code.charAt(0) === ' ' && code.charAt(code.length - 1) === ' ' && code.trim() !== '') code = code.slice(1, -1);
          flush(); out.push({ t: 'code', v: code }); i = close + k; continue;
        }
        buf += run; i += k; continue;
      }
      if (c === '[' && !noLink && depth < MAX_DEPTH) {
        var seg = s.slice(i + 1, i + 1 + SPAN);
        var e0 = seg.indexOf('](');
        var e = e0 < 0 ? -1 : i + 1 + e0;
        if (e > i + 1 && seg.slice(0, e0).indexOf('\n') < 0) {
          // the closing bracket of the address: a bracket opened inside it (a wiki address) is part of it
          var ce = -1; var depthP = 0;
          for (var q = e + 2; q < n && q < e + 2 + SPAN; q++) {
            var qc = s.charAt(q);
            if (qc === '\n') break;
            if (qc === '(') depthP++;
            else if (qc === ')') { if (depthP === 0) { ce = q; break; } depthP--; }
          }
          if (ce > e + 1) {
            var target = s.slice(e + 2, ce).trim().split(/\s+/)[0];
            var url = webAddress(target);
            var label = s.slice(i + 1, e);
            if (url && label.trim() !== '' && label.indexOf('[') < 0) { flush(); out.push({ t: 'link', href: url, c: inline(label, true, depth + 1) }); i = ce + 1; continue; }
          }
        }
        buf += c; i++; continue;
      }
      if ((c === 'h' || c === 'H') && !noLink && !isWord(s.charAt(i - 1)) && /^https?:\/\//i.test(s.substr(i, 8))) {
        var m = /^https?:\/\/[^\s<>"\x60\u0080-\uffff]+/i.exec(s.slice(i));
        if (m) {
          var u = m[0].length > 2000 ? m[0].slice(0, 2000) : m[0];
          // trailing punctuation belongs to the sentence; a closing bracket belongs to the address only when one was opened inside it
          var opened = u.split('(').length - 1; var closed = u.split(')').length - 1;
          for (;;) {
            var last = u.charAt(u.length - 1);
            if (/[.,;:!?'*]/.test(last)) u = u.slice(0, -1);
            else if (last === ')' && closed > opened) { u = u.slice(0, -1); closed--; }
            else if (last === ']' || last === '}') u = u.slice(0, -1);
            else break;
          }
          var ok = webAddress(u);
          if (ok) { flush(); out.push({ t: 'link', href: ok, c: [{ t: 'text', v: u }] }); i += u.length; continue; }
        }
      }
      if (c === '#' && !noLink && (i === 0 || /[\s(\[]/.test(s.charAt(i - 1)))) {
        var tm = /^#([1-9][0-9]{0,4})(?![0-9A-Za-z_])/.exec(s.slice(i));
        if (tm) { flush(); out.push({ t: 'taskref', id: tm[1] }); i += tm[0].length; continue; }
      }
      if ((c === '*' || c === '_') && depth < MAX_DEPTH) {
        var dbl = s.charAt(i + 1) === c;
        var mk = dbl ? c + c : c;
        var prev = s.charAt(i - 1);
        var after = s.charAt(i + mk.length);
        var canOpen = after !== '' && !/\s/.test(after) && (c === '*' || !isWord(prev));
        if (canOpen && !(dbl && after === c) && !(!dbl && after === c)) {
          var from = i + mk.length;
          var cl = -1;
          for (var p = s.indexOf(mk, from); p >= 0 && p <= from + SPAN; p = s.indexOf(mk, p + 1)) {
            var before = s.charAt(p - 1);
            var nxt = s.charAt(p + mk.length);
            if (p === from || /\s/.test(before)) continue;
            if (!dbl && (nxt === c || before === c)) continue;
            if (c === '_' && isWord(nxt)) continue;
            cl = p; break;
          }
          if (cl > 0) { flush(); out.push({ t: dbl ? 'strong' : 'em', c: inline(s.slice(from, cl), noLink, depth + 1) }); i = cl + mk.length; continue; }
        }
        buf += c; i++; continue;
      }
      buf += c; i++;
    }
    flush();
    return out;
  }

  var FENCE = /^\s{0,3}(\x60{3,}|~{3,})(.*)$/;
  var HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/;
  var HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
  var QUOTE = /^\s{0,3}>\s?(.*)$/;
  var LI = /^(\s*)([-*+\u2022]|\d{1,3}[.)])\s+(.*)$/;

  function cells(line) {
    var t = line.trim();
    if (t.charAt(0) === '|') t = t.slice(1);
    if (t.charAt(t.length - 1) === '|' && t.charAt(t.length - 2) !== '\\') t = t.slice(0, -1);
    return t.split('|').map(function (x) { return x.trim(); });
  }
  /** The separator row of a table: only cells of dashes with optional colons. */
  function isSep(line) { var cs = cells(line); return cs.length > 0 && cs.every(function (x) { return /^:?-+:?$/.test(x); }); }
  /** The text of a heading without the closing hashes ("## Title ##"). Done by hand: a pattern for it backtracks on long runs of spaces. */
  function headText(t) {
    t = t.trim();
    var k = t.length;
    while (k > 0 && t.charAt(k - 1) === '#') k--;
    if (k < t.length && k > 0 && /\s/.test(t.charAt(k - 1))) t = t.slice(0, k).trim();
    return t;
  }
  function startsTable(lines, i) {
    return i + 1 < lines.length && lines[i].indexOf('|') >= 0 && lines[i + 1].indexOf('|') >= 0 && isSep(lines[i + 1]) && cells(lines[i]).length === cells(lines[i + 1]).length && cells(lines[i]).length > 0;
  }
  function blankLine(l) { return l.trim() === ''; }
  /** A line that ends a paragraph: a fence, heading, rule, quote, bullet, first number of a list, or table. */
  function interrupts(lines, i) {
    var l = lines[i];
    if (FENCE.test(l) || HEADING.test(l) || HR.test(l) || QUOTE.test(l) || startsTable(lines, i)) return true;
    var m = LI.exec(l);
    return !!m && (!/^\d/.test(m[2]) || /^1[.)]$/.test(m[2]));
  }

  function listTree(es, pos, base) {
    var first = es[pos];
    var list = { t: first.ordered ? 'ol' : 'ul', start: first.ordered ? first.num : 1, items: [] };
    while (pos < es.length) {
      var e = es[pos];
      if (e.indent < base) break;
      if (e.indent > base) {
        if (list.items.length === 0) break;
        var r = listTree(es, pos, e.indent);
        list.items[list.items.length - 1].kids.push(r.list);
        pos = r.pos;
        continue;
      }
      if (e.ordered !== first.ordered) break;
      var text = e.text; var check = null;
      var cm = /^\[( |x|X)\]\s+(.*)$/.exec(text.split('\n')[0]);
      if (cm) { check = cm[1] === ' ' ? 'open' : 'done'; text = cm[2] + text.slice(text.split('\n')[0].length); }
      list.items.push({ c: inline(text, false, 0), kids: [], check: check });
      pos++;
    }
    return { list: list, pos: pos };
  }

  function blocks(lines, depth) {
    var out = [];
    var i = 0;
    while (i < lines.length) {
      var line = lines[i];
      if (blankLine(line)) { i++; continue; }
      var f = FENCE.exec(line);
      if (f && !(f[1].charAt(0) === TICK && f[2].indexOf(TICK) >= 0)) {
        var indent = /^\s*/.exec(line)[0].length;
        var body = []; i++;
        while (i < lines.length) {
          var t = lines[i].trim();
          if (t.charAt(0) === f[1].charAt(0) && t.length >= f[1].length && t.replace(new RegExp('^\\' + f[1].charAt(0) + '+'), '') === '') break;
          body.push(lines[i].replace(new RegExp('^\\s{0,' + indent + '}'), '')); i++;
        }
        i++; // the closing fence; an open fence runs to the end
        out.push({ t: 'pre', lang: f[2].trim().split(/\s+/)[0] || '', v: body.join('\n') });
        continue;
      }
      var h = HEADING.exec(line);
      if (h && headText(h[2]) !== '') { out.push({ t: 'h', level: h[1].length, c: inline(headText(h[2]), false, 0) }); i++; continue; }
      if (HR.test(line)) { out.push({ t: 'hr' }); i++; continue; }
      if (QUOTE.test(line) && depth < MAX_DEPTH) {
        var q = [];
        while (i < lines.length && QUOTE.test(lines[i])) { q.push(QUOTE.exec(lines[i])[1]); i++; }
        out.push({ t: 'quote', c: blocks(q, depth + 1) });
        continue;
      }
      if (startsTable(lines, i)) {
        var head = cells(lines[i]);
        var align = cells(lines[i + 1]).map(function (x) { return /^:-+:$/.test(x) ? 'center' : /-:$/.test(x) ? 'right' : /^:-/.test(x) ? 'left' : null; });
        var rows = []; i += 2;
        while (i < lines.length && !blankLine(lines[i]) && lines[i].indexOf('|') >= 0) {
          var cs = cells(lines[i]);
          while (cs.length < head.length) cs.push('');
          rows.push(cs.slice(0, head.length).map(function (x) { return inline(x, false, 0); }));
          i++;
        }
        out.push({ t: 'table', head: head.map(function (x) { return inline(x, false, 0); }), align: align, rows: rows });
        continue;
      }
      var li = LI.exec(line.replace(/\t/g, '    '));
      if (li) {
        var es = [];
        while (i < lines.length) {
          var l2 = lines[i].replace(/\t/g, '    ');
          var m2 = LI.exec(l2);
          if (m2 && !HR.test(l2)) { es.push({ indent: m2[1].length, ordered: /^\d/.test(m2[2]), num: /^\d/.test(m2[2]) ? parseInt(m2[2], 10) : 1, text: m2[3] }); i++; }
          else if (!blankLine(l2) && /^\s+\S/.test(l2) && es.length > 0 && !FENCE.test(l2)) { es[es.length - 1].text += '\n' + l2.trim(); i++; }
          else break;
        }
        var pos = 0;
        while (pos < es.length) { var r = listTree(es, pos, es[pos].indent); out.push(r.list); pos = r.pos; }
        continue;
      }
      var para = [line]; i++;
      while (i < lines.length && !blankLine(lines[i]) && !interrupts(lines, i)) { para.push(lines[i]); i++; }
      out.push({ t: 'p', c: inline(para.map(function (x) { return x.trim(); }).join('\n'), false, 0) });
    }
    return out;
  }

  /** The tree of a text: a list of block nodes (p, h, ul, ol, pre, quote, hr, table). An over-long text is cut and says so. */
  function parse(text) {
    var s = text === null || text === undefined ? '' : String(text);
    var cut = s.length > MAX_CHARS;
    if (cut) s = s.slice(0, MAX_CHARS);
    var tree = blocks(s.replace(/\r\n?/g, '\n').split('\n'), 0);
    if (cut) tree.push({ t: 'p', c: [{ t: 'text', v: '...' }] });
    return tree;
  }

  function el(doc, tag, cls) { var n = doc.createElement(tag); if (cls) n.className = cls; return n; }
  function fillInline(doc, parent, list) {
    list.forEach(function (x) {
      if (x.t === 'text') parent.appendChild(doc.createTextNode(x.v));
      else if (x.t === 'br') parent.appendChild(doc.createElement('br'));
      else if (x.t === 'code') { var cd = el(doc, 'code', 'md-code'); cd.textContent = x.v; parent.appendChild(cd); }
      else if (x.t === 'strong' || x.t === 'em') { var s = doc.createElement(x.t); fillInline(doc, s, x.c); parent.appendChild(s); }
      else if (x.t === 'link') {
        var a = doc.createElement('a');
        a.setAttribute('href', x.href); a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer');
        fillInline(doc, a, x.c); parent.appendChild(a);
      } else if (x.t === 'taskref') { var tr = doc.createElement('a'); tr.setAttribute('href', '#/item/' + x.id); tr.textContent = '#' + x.id; parent.appendChild(tr); }
    });
  }
  function fillBlocks(doc, parent, tree) {
    tree.forEach(function (b) {
      if (b.t === 'p') { var p = el(doc, 'p', 'md-p'); fillInline(doc, p, b.c); parent.appendChild(p); }
      else if (b.t === 'h') { var hl = Math.min(Math.max(b.level | 0, 1), 6); var hn = el(doc, 'h' + Math.min(hl + 1, 6), 'md-h md-h' + hl); fillInline(doc, hn, b.c); parent.appendChild(hn); }
      else if (b.t === 'hr') parent.appendChild(el(doc, 'hr', 'md-hr'));
      else if (b.t === 'pre') { var pre = el(doc, 'pre', 'md-pre'); var cd = doc.createElement('code'); cd.textContent = b.v; pre.appendChild(cd); parent.appendChild(pre); }
      else if (b.t === 'quote') { var bq = el(doc, 'blockquote', 'md-quote'); fillBlocks(doc, bq, b.c); parent.appendChild(bq); }
      else if (b.t === 'ul' || b.t === 'ol') {
        var ln = el(doc, b.t, 'md-list');
        if (b.t === 'ol' && b.start !== 1) ln.setAttribute('start', String(b.start));
        b.items.forEach(function (it) {
          var li = doc.createElement('li');
          if (it.check) { var bx = el(doc, 'span', 'md-check'); bx.textContent = it.check === 'done' ? '\u2611 ' : '\u2610 '; li.appendChild(bx); }
          fillInline(doc, li, it.c);
          fillBlocks(doc, li, it.kids);
          ln.appendChild(li);
        });
        parent.appendChild(ln);
      } else if (b.t === 'table') {
        var wrap = el(doc, 'div', 'md-tablewrap'); var tb = el(doc, 'table', 'md-table');
        var tr = doc.createElement('tr');
        b.head.forEach(function (c, j) { var th = doc.createElement('th'); if (b.align[j]) th.style.textAlign = b.align[j]; fillInline(doc, th, c); tr.appendChild(th); });
        var thead = doc.createElement('thead'); thead.appendChild(tr); tb.appendChild(thead);
        var tbody = doc.createElement('tbody');
        b.rows.forEach(function (r) {
          var rr = doc.createElement('tr');
          r.forEach(function (c, j) { var td = doc.createElement('td'); if (b.align[j]) td.style.textAlign = b.align[j]; fillInline(doc, td, c); rr.appendChild(td); });
          tbody.appendChild(rr);
        });
        tb.appendChild(tbody); wrap.appendChild(tb); parent.appendChild(wrap);
      }
    });
  }
  /** A box with the text drawn as the tree says. The text is never set as markup. */
  function render(text, doc) {
    var box = el(doc || root.document, 'div', 'md');
    fillBlocks(doc || root.document, box, parse(text));
    return box;
  }

  root.KimMarkdown = { parse: parse, inline: function (s) { return inline(s, false, 0); }, webAddress: webAddress, render: render };
})(typeof window !== 'undefined' ? window : globalThis);
`;
