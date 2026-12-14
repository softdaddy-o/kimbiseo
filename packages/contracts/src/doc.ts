import { z } from 'zod';

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string(), z.number().finite(), z.boolean(), z.null(),
  z.array(JsonValueSchema), z.record(z.string(), JsonValueSchema),
]));
export const JsonObjectSchema = z.record(z.string(), JsonValueSchema);
export type JsonObject = { [key: string]: JsonValue };

/** A translated message.  The English value is also the stable value used by the CLI. */
export const MsgSchema = z.object({ en: z.string(), vals: z.record(z.string(), z.union([z.string(), z.number()])).optional() }).strict();
export type Msg = z.infer<typeof MsgSchema>;

export const RefSchema = z.object({ t: z.literal('ref'), view: z.string().min(1), args: JsonObjectSchema, text: z.string() }).strict();
export type DocRef = z.infer<typeof RefSchema>;
export const LinkSchema = z.object({ t: z.literal('link'), href: z.string().url().refine((v) => /^https?:\/\//i.test(v), 'links must use http(s)'), text: z.string() }).strict();
export type Link = z.infer<typeof LinkSchema>;
export const PillSchema = z.object({ t: z.literal('pill'), state: z.string().min(1), label: MsgSchema }).strict();
export type Pill = z.infer<typeof PillSchema>;
export const TimeSchema = z.object({ t: z.literal('time'), at: z.string().datetime({ offset: true }) }).strict();
export type Time = z.infer<typeof TimeSchema>;
export const InlineSchema = z.union([z.string(), MsgSchema, TimeSchema, LinkSchema, RefSchema, PillSchema]);
export type Inline = z.infer<typeof InlineSchema>;

const Key = z.string().min(1);
export interface Section { t: 'section'; key: string; title: Msg; count?: Inline; lead?: Msg; empty?: Msg; fold?: boolean; body: Node[] }
export interface List { t: 'list'; key: string; label?: Msg; total: number; rows: Node[]; more?: { n: number; args: JsonObject } }
export interface Row { t: 'row'; key: string; ref?: DocRef; title: string; pill?: Pill; meta: Inline[]; side?: Inline; link?: Link; body?: Node[]; actions?: Action[] }
export interface KV { t: 'kv'; key: string; pairs: { k: Msg; v: Inline }[] }
export interface Table { t: 'table'; key: string; columns: { key: string; label: Msg; align?: 'left' | 'right' }[]; rows: { key: string; ref?: DocRef; cells: Inline[] }[] }
export interface Text { t: 'text'; text: Msg }
export interface Warning { t: 'warning'; level: 'warn' | 'error'; text: Msg }
export interface Action { t: 'action'; action: string; args: JsonObject; label: Msg }
export type Node = Section | List | Row | KV | Table | Text | Warning | Action;

export const NodeSchema: z.ZodType<Node> = z.lazy(() => z.union([SectionSchema, ListSchema, RowSchema, KVSchema, TableSchema, TextSchema, WarningSchema, ActionSchema]) as z.ZodType<Node>);
export const SectionSchema: z.ZodType<Section> = z.object({ t: z.literal('section'), key: Key, title: MsgSchema, count: InlineSchema.optional(), lead: MsgSchema.optional(), empty: MsgSchema.optional(), fold: z.boolean().optional(), body: z.array(NodeSchema) }).strict();
export const ListSchema: z.ZodType<List> = z.object({ t: z.literal('list'), key: Key, label: MsgSchema.optional(), total: z.number().int().nonnegative(), rows: z.array(NodeSchema), more: z.object({ n: z.number().int().positive(), args: JsonObjectSchema }).strict().optional() }).strict();
export const RowSchema: z.ZodType<Row> = z.object({ t: z.literal('row'), key: Key, ref: RefSchema.optional(), title: z.string(), pill: PillSchema.optional(), meta: z.array(InlineSchema), side: InlineSchema.optional(), link: LinkSchema.optional(), body: z.array(NodeSchema).optional(), actions: z.array(z.lazy(() => ActionSchema)).optional() }).strict();
export const KVSchema: z.ZodType<KV> = z.object({ t: z.literal('kv'), key: Key, pairs: z.array(z.object({ k: MsgSchema, v: InlineSchema }).strict()) }).strict();
export const TableSchema: z.ZodType<Table> = z.object({ t: z.literal('table'), key: Key, columns: z.array(z.object({ key: Key, label: MsgSchema, align: z.enum(['left', 'right']).optional() }).strict()), rows: z.array(z.object({ key: Key, ref: RefSchema.optional(), cells: z.array(InlineSchema) }).strict()) }).strict();
export const TextSchema: z.ZodType<Text> = z.object({ t: z.literal('text'), text: MsgSchema }).strict();
export const WarningSchema: z.ZodType<Warning> = z.object({ t: z.literal('warning'), level: z.enum(['warn', 'error']), text: MsgSchema }).strict();
export const ActionSchema: z.ZodType<Action> = z.object({ t: z.literal('action'), action: z.string().min(1), args: JsonObjectSchema, label: MsgSchema }).strict();

export const DocSchema = z.object({ schema: z.literal('kim.doc/1'), view: z.string().min(1), args: JsonObjectSchema, cli: z.string(), title: MsgSchema, partial: z.boolean(), warnings: z.array(WarningSchema), body: z.array(NodeSchema) }).strict();
export type Doc = z.infer<typeof DocSchema>;

const msg = (m: Msg): string => {
  let out = m.en;
  for (const [k, v] of Object.entries(m.vals ?? {})) out = out.replaceAll(`{${k}}`, String(v));
  return out;
};
const inline = (v: Inline): string => typeof v === 'string' ? v : 'en' in v ? msg(v) : v.t === 'time' ? v.at : v.t === 'link' ? v.text : v.t === 'ref' ? v.text : v.t === 'pill' ? msg(v.label) : '';

/** Stable, human-readable serialization of a document. */
export function textOf(doc: Doc): string {
  const lines: string[] = [];
  const put = (s: string, depth: number) => lines.push(`${'  '.repeat(depth)}${s}`);
  const node = (n: Node, depth: number): void => {
    switch (n.t) {
      case 'section': put(msg(n.title) + (n.count === undefined ? '' : ` (${inline(n.count)})`), depth); n.lead && put(msg(n.lead), depth + 1); if (n.body.length === 0 && n.empty) put(msg(n.empty), depth + 1); n.body.forEach((x) => node(x, depth + 1)); break;
      case 'list': { const label = n.label ? msg(n.label) : ''; if (n.rows.length === 0 && label) put(`${label}: none`, depth); else { put(label ? `${label} (${n.total}):` : `(${n.total}):`, depth); n.rows.forEach((x) => node(x, depth + 1)); } if (n.more) put(`and ${n.more.n} more`, depth + 1); break; }
      case 'row': { const meta = n.meta.map(inline).filter(Boolean); const side = n.side ? inline(n.side) : ''; const extras = [n.pill ? msg(n.pill.label) : '', side, n.link ? n.link.text : ''].filter(Boolean); put(`${n.ref ? n.ref.text + ' ' : ''}${n.title}${meta.length ? ` - ${meta.join(', ')}` : ''}${extras.length ? ` (${extras.join(', ')})` : ''}`, depth); n.body?.forEach((x) => node(x, depth + 1)); n.actions?.forEach((x) => node(x, depth + 1)); break; }
      case 'kv': n.pairs.forEach((p) => put(`${msg(p.k)}: ${inline(p.v)}`, depth)); break;
      case 'table': n.rows.forEach((r) => put(r.cells.map(inline).join(' | '), depth)); break;
      case 'text': put(msg(n.text), depth); break;
      case 'warning': put(`${n.level === 'error' ? 'error' : 'warning'}: ${msg(n.text)}`, depth); break;
      case 'action': put(msg(n.label), depth); break;
    }
  };
  put(msg(doc.title), 0);
  if (doc.partial) put('partial: true', 0);
  doc.warnings.forEach((warning) => node(warning, 0));
  doc.body.forEach((n) => node(n, 0));
  return lines.join('\n');
}

const xmlEscape = (s: string): string => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const stableJson = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.keys(value as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
};
const attrs = (a: Record<string, string | number | boolean | undefined>): string => Object.entries(a).filter(([, v]) => v !== undefined).map(([k, v]) => ` ${k}="${xmlEscape(String(v))}"`).join('');
const xmlInline = (v: Inline): string => typeof v === 'string' ? xmlEscape(v) : 'en' in v ? `<msg${attrs({ vals: v.vals ? stableJson(v.vals) : undefined })}>${xmlEscape(msg(v))}</msg>` : v.t === 'time' ? `<time at="${xmlEscape(v.at)}"/>` : v.t === 'link' ? `<link${attrs({ href: v.href })}>${xmlEscape(v.text)}</link>` : v.t === 'ref' ? `<ref${attrs({ view: v.view, args: stableJson(v.args) })}>${xmlEscape(v.text)}</ref>` : `<pill${attrs({ state: v.state })}>${xmlEscape(msg(v.label))}</pill>`;

/** Deterministic XML serialization of a document, suitable for scripts and transport fixtures. */
export function xmlOf(input: Doc): string {
  const doc = DocSchema.parse(input);
  const node = (n: Node): string => {
    switch (n.t) {
      case 'section': return `<section${attrs({ key: n.key, count: n.count ? inline(n.count) : undefined, fold: n.fold })}><title>${xmlEscape(msg(n.title))}</title>${n.lead ? `<lead>${xmlEscape(msg(n.lead))}</lead>` : ''}${n.empty ? `<empty>${xmlEscape(msg(n.empty))}</empty>` : ''}${n.body.map(node).join('')}</section>`;
      case 'list': return `<list${attrs({ key: n.key, total: n.total })}>${n.label ? `<label>${xmlEscape(msg(n.label))}</label>` : ''}${n.rows.map(node).join('')}${n.more ? `<more${attrs({ n: n.more.n, args: stableJson(n.more.args) })}/>` : ''}</list>`;
      case 'row': return `<row${attrs({ key: n.key, title: n.title, ref: n.ref ? `${n.ref.view}:${stableJson(n.ref.args)}` : undefined })}>${n.pill ? `<pill${attrs({ state: n.pill.state })}>${xmlEscape(msg(n.pill.label))}</pill>` : ''}${n.meta.map((x) => `<meta>${xmlInline(x)}</meta>`).join('')}${n.side ? `<side>${xmlInline(n.side)}</side>` : ''}${n.link ? `<link href="${xmlEscape(n.link.href)}">${xmlEscape(n.link.text)}</link>` : ''}${n.body?.map(node).join('') ?? ''}${n.actions?.map(node).join('') ?? ''}</row>`;
      case 'kv': return `<kv${attrs({ key: n.key })}>${n.pairs.map((p) => `<pair${attrs({ key: msg(p.k) })}>${xmlInline(p.v)}</pair>`).join('')}</kv>`;
      case 'table': return `<table${attrs({ key: n.key })}><columns>${n.columns.map((c) => `<column${attrs({ key: c.key, align: c.align })}>${xmlEscape(msg(c.label))}</column>`).join('')}</columns>${n.rows.map((r) => `<tr${attrs({ key: r.key, ref: r.ref ? `${r.ref.view}:${stableJson(r.ref.args)}` : undefined })}>${r.cells.map((c) => `<td>${xmlInline(c)}</td>`).join('')}</tr>`).join('')}</table>`;
      case 'text': return `<text>${xmlEscape(msg(n.text))}</text>`;
      case 'warning': return `<warning${attrs({ level: n.level })}>${xmlEscape(msg(n.text))}</warning>`;
      case 'action': return `<action${attrs({ action: n.action, args: stableJson(n.args) })}>${xmlEscape(msg(n.label))}</action>`;
    }
  };
  return `<doc${attrs({ schema: doc.schema, view: doc.view, args: stableJson(doc.args), cli: doc.cli, partial: doc.partial })}><title>${xmlEscape(msg(doc.title))}</title>${doc.warnings.map(node).join('')}${doc.body.map(node).join('')}</doc>`;
}
