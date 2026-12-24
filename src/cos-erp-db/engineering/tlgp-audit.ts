import { createHash } from 'node:crypto';
import { inspectVisibleWorkbookCached, type WorkbookSheet } from '../knowledge/xlsx-workbook.js';

type Cell = WorkbookSheet['cells'][number];
type Anchor = { sheet: string; cell: string; value: string };
export type WorkbookFinding = {
  id: string; kind: string; anchors: Anchor[]; note: string;
};
type Field = { sheet: string; section: string; table: string; label: Cell; column: Cell; type: Cell; description?: Cell };
type Voucher = { sheet: string; title: Cell; code: string; cell: Cell; number?: Cell; role: string; direction: string };
const normalize = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/gi, 'd').toLowerCase().replace(/\s+/g, ' ').trim();
const identifier = /^[a-z_][a-z0-9_]*$/i;
const typeName = /^(?:n?varchar|n?char|(?:small)?money|decimal|numeric|float|real|(?:big|small|tiny)?int|bit|date|datetime(?:2|offset)?|smalldatetime|time|uniqueidentifier|varbinary|datime|varhchar)(?:\s*\([^)]*\))?$/i;
const tableName = /\bL\d{2}[a-z0-9_]+\b/i;
const roleOf = (value: string) => normalize(value).match(/\b(phe lieu|phe pham|vat tu phu|thanh pham|nguyen vat lieu)\b/)?.[1] ?? '';
const directionOf = (value: string) => normalize(value).match(/\b(?:phieu|ma kho|kho)\s+(nhap|xuat)\b/)?.[1] ?? '';
const anchor = (sheet: string, cell: Cell): Anchor => ({
  sheet, cell: cell.ref, value: cell.value.slice(0, 240) + (cell.formula !== undefined ? ' [formula: ' + cell.formula.slice(0, 180) + ']' : '')
});
const rowNumber = (cell: Cell) => Number(cell.ref.match(/\d+$/)?.[0]);
const colName = (cell: Cell) => cell.ref.replace(/\d+$/, '');
function rowsOf(sheet: WorkbookSheet) {
  const rows = new Map<number, Map<string, Cell>>();
  for (const cell of sheet.cells) {
    if (!/^[A-Z]+\d+$/.test(cell.ref)) continue;
    const row = rowNumber(cell);
    if (!rows.has(row)) rows.set(row, new Map());
    rows.get(row)!.set(colName(cell), cell);
  }
  return rows;
}
function fieldsOf(sheet: WorkbookSheet, rows: ReturnType<typeof rowsOf>): Field[] {
  const fields: Field[] = [];
  let section = '', table = '', header: { label: string; column: string; type: string; description: string } | undefined;
  for (const row of rows.values()) {
    const cells = [...row.values()];
    const col = (pattern: RegExp) => cells.find(c => pattern.test(normalize(c.value)));
    const label = col(/^(?:truong thong tin|ten truong|ten thong tin)$/);
    const name = col(/^(?:ten cot|ma truong)$/);
    const type = col(/^kieu du lieu$/);
    if (label && name && type) {
      header = { label: colName(label), column: colName(name), type: colName(type), description: colName(col(/^mo ta$/) ?? type) };
      section = label.ref; table = ''; continue;
    }
    if (!header) continue;
    const l = row.get(header.label), n = row.get(header.column), t = row.get(header.type);
    const d = row.get(header.description);
    const declaredTable = cells.find(c => /\b(?:bang|table)\b/.test(normalize(c.value)) && tableName.test(c.value))?.value.match(tableName)?.[0]
      ?? (n && tableName.test(n.value) && n.value.match(tableName)?.[0] === n.value.trim() && !t ? n.value.trim() : undefined);
    if (l && !t && (!n || declaredTable) && !d) { section = l.ref + ':' + l.value; table = ''; }
    if (declaredTable) table = declaredTable.toLowerCase();
    if (!l || !n || !t || !identifier.test(n.value.trim()) || !typeName.test(t.value.trim())) continue;
    fields.push({ sheet: sheet.name, section, table, label: l, column: n, type: t, description: d });
  }
  return fields;
}
function vouchersOf(sheet: WorkbookSheet, rows: ReturnType<typeof rowsOf>): Voucher[] {
  const vouchers: Voucher[] = [];
  const title = sheet.cells.find(c => c.ref === 'A1') ?? sheet.cells[0];
  if (!title) return vouchers;
  for (const [index, row] of rows) {
    const codeHeader = [...row.values()].find(c => /^(ma chung tu|ma ct)$/.test(normalize(c.value)));
    const numberHeader = [...row.values()].find(c => /^(so chung tu|so ct)$/.test(normalize(c.value)));
    if (!numberHeader) continue;
    const prior = [...(rows.get(index - 1)?.values() ?? [])].find(c => roleOf(c.value));
    const context = codeHeader ? title : prior;
    if (!context) continue;
    for (let i = index + 1; i <= index + 12; i++) {
      const next = rows.get(i);
      const number = next?.get(colName(numberHeader));
      if (!number) break;
      const prefix = number.value.trim().match(/^([A-Z][A-Z_]{1,19})(?:\d+)?\//)?.[1];
      const cell = codeHeader ? next?.get(colName(codeHeader)) : number;
      const code = codeHeader ? cell?.value.trim() : prefix;
      if (!cell || !code || !/^[A-Z][A-Z0-9_]{1,19}$/.test(code)) break;
      vouchers.push({ sheet: sheet.name, title: context, code, cell, number, role: roleOf(context.value), direction: directionOf(context.value) });
    }
  }
  return vouchers;
}

// A bounded candidate audit, not semantic approval. All anchors come from original
// visible cells (never from a multiline display string or a hidden sheet).
export function auditWorkbookSheets(sheets: readonly WorkbookSheet[], selectedSheets?: readonly string[]) {
  const selected = new Set(selectedSheets ?? sheets.map(s => s.name));
  if ([...selected].some(name => !sheets.some(s => s.name === name))) throw new Error('Audit scope is not a visible sheet.');
  const findings = new Map<string, WorkbookFinding>();
  const add = (kind: string, note: string, anchors: Anchor[]) => {
    const unique = [...new Map(anchors.map(a => [a.sheet + '\0' + a.cell, a])).values()];
    if (!unique.some(a => selected.has(a.sheet))) return;
    const id = kind + ':' + createHash('sha256').update(JSON.stringify(unique.map(a => [a.sheet, a.cell]).sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))).digest('hex').slice(0, 20);
    findings.set(id, { id, kind, anchors: unique, note });
    if (findings.size > 2048) throw new Error('TLGP audit finding limit exceeded; narrow the selected sheets.');
  };
  const data = sheets.map(sheet => ({ sheet, rows: rowsOf(sheet) }));
  const fields = data.flatMap(({sheet, rows}) => fieldsOf(sheet, rows));
  const vouchers = data.flatMap(({sheet, rows}) => vouchersOf(sheet, rows));
  const groups = new Map<string, Field>();
  const tableFields = new Map<string, Field>();
  const tableLabels = new Map<string, Field>();
  for (const f of fields) {
    const label = normalize(f.label.value), name = f.column.value.trim().toLowerCase(), type = normalize(f.type.value).replace(/\s/g, '');
    const localKey = [f.sheet, f.section, name].join('\0');
    const first = groups.get(localKey);
    if (first && normalize(first.label.value) !== label) add('duplicate_field', 'Different business labels use the same column in one section; verify the intended physical field.', [anchor(first.sheet, first.label), anchor(first.sheet, first.column), anchor(f.sheet, f.label), anchor(f.sheet, f.column)]);
    else if (!first) groups.set(localKey, f);
    if (/^(datime|varhchar)/.test(type)) add('type_spelling', 'Nonstandard SQL type spelling; verify schema rather than copying the document.', [anchor(f.sheet, f.label), anchor(f.sheet, f.type)]);
    const temporal = /^(date|datime|smalldatetime|time)/.test(type);
    const money = /^(money|smallmoney|decimal|numeric|float|real)/.test(type);
    const quantity = /^(?:khoi luong|chieu dai|do day|so luong|ty trong|do cung|do ben|do ma)\b/.test(label);
    if ((quantity && temporal) || (/^ma\b/.test(label) && (temporal || money))) add('semantic_type', 'Business label and declared type appear incompatible; compare actual schema and usage.', [anchor(f.sheet, f.label), anchor(f.sheet, f.column), anchor(f.sheet, f.type)]);
    if (f.table) {
      const key = f.table + '\0' + name;
      const old = tableFields.get(key);
      if (old && old.sheet !== f.sheet && normalize(old.type.value).replace(/\s/g, '') !== type) add('cross_sheet_type', 'Same explicitly named table and column have different declared types across sheets.', [anchor(old.sheet, old.column), anchor(old.sheet, old.type), anchor(f.sheet, f.column), anchor(f.sheet, f.type)]);
      else if (!old) tableFields.set(key, f);
      const labelKey = f.table + '\0' + label;
      const prior = tableLabels.get(labelKey);
      if (prior && prior.sheet !== f.sheet && prior.column.value.trim().toLowerCase() !== name) add('cross_sheet_field', 'Same explicitly named table and business label map to different columns across sheets.', [anchor(prior.sheet, prior.label), anchor(prior.sheet, prior.column), anchor(f.sheet, f.label), anchor(f.sheet, f.column)]);
      else if (!prior) tableLabels.set(labelKey, f);
    }
    if (/^stt_/.test(name) && /^stt phieu\b/.test(label)) {
      const rows = data.find(x => x.sheet.name === f.sheet)!.rows;
      const sectionStart = Number(f.section.match(/\d+/)?.[0]);
      if (Number.isFinite(sectionStart)) {
        for (let i = sectionStart; i <= rowNumber(f.label); i++) {
          for (const cell of rows.get(i)?.values() ?? []) {
            const key = cell.value.match(/\b(STT_[A-Z0-9_]+)\b/i)?.[1]?.toLowerCase();
            if (key && key !== name && /khoa phu lien ket/.test(normalize(cell.value))) {
              add('link_field', 'The section names a linking key different from the explicitly specified source-voucher field; check whether two distinct relationships are needed.', [anchor(f.sheet, cell), anchor(f.sheet, f.label), anchor(f.sheet, f.column)]);
            }
          }
        }
      }
    }
    const sum = f.description && normalize(f.description.value).match(/^bang tong (.+) va (.+)$/);
    if (sum) {
      const rows = data.find(x => x.sheet.name === f.sheet)!.rows;
      for (const [index, row] of rows) {
        const find = (value: string) => [...row.values()].filter(c => normalize(c.value) === value);
        const totals = find(label), left = find(sum[1]!), right = find(sum[2]!);
        if (!totals.length || left.length !== 1 || right.length !== 1) continue;
        for (const total of totals) {
          for (let i = index + 1; i <= index + 4; i++) {
            const example = rows.get(i);
            const a = example?.get(colName(left[0]!)), b = example?.get(colName(right[0]!)), c = example?.get(colName(total));
            if (!a || !b || !c || ![a,b,c].every(x => x.value.trim() && Number.isFinite(Number(x.value)))) break;
            // Repeated labels can belong to different panes in the same row.
            // A formula-bearing result identifies the calculated pane.
            if (totals.length > 1 && c.formula === undefined) continue;
            if (Math.abs(Number(a.value) + Number(b.value) - Number(c.value)) > 1e-6 * Math.max(1, Math.abs(Number(c.value)))) {
              add('formula_example', 'Cached example contradicts the described sum; cached values may be stale, so inspect the formula and confirm the rule.', [anchor(f.sheet, f.description!), anchor(f.sheet, a), anchor(f.sheet, b), anchor(f.sheet, c)]);
              break;
            }
          }
        }
      }
    }
  }
  for (const {sheet, rows} of data) {
    for (const cell of sheet.cells) {
      const plain = normalize(cell.value);
      if (/\bcong thuc\b/.test(plain) && /\b(?:cung cap|bo sung|gui)\s+sau\b/.test(plain)) add('missing_formula', 'The workbook says a formula will be supplied later; do not invent it.', [anchor(sheet.name, cell)]);
      // Match a specific inventory role, not generic inbound/outbound operations.
      const matches = plain.matchAll(/\bphieu\s+(xuat|nhap)\s+(?:kho\s+)?(phe lieu|phe pham|vat tu phu|thanh pham|nguyen vat lieu)\b/g);
      for (const match of matches) {
        for (const f of fields.filter(x => x.sheet === sheet.name && roleOf(x.section) === match[2])) {
          const direction = directionOf(f.label.value);
          if (!direction || direction === match[1]) continue;
          const sample = vouchers.find(v => v.sheet === sheet.name && v.role === match[2]);
          const counterpart = sample && vouchers.find(v => v.sheet !== sheet.name && v.code === sample.code && v.direction === direction);
          add('inventory_direction', 'A voucher direction disagrees with its own detail field; confirm the inventory movement and matching downstream voucher.', [anchor(sheet.name, cell), anchor(f.sheet, f.label), ...(sample ? [anchor(sample.sheet, sample.cell)] : []), ...(counterpart ? [anchor(counterpart.sheet, counterpart.title), anchor(counterpart.sheet, counterpart.cell)] : [])]);
        }
      }
    }
    // Exact reused prose on different document samples is a copy/paste candidate, not proof.
    const own = vouchers.find(v => v.sheet === sheet.name && v.title.ref === 'A1');
    if (!own) continue;
    const desc = [...rows.values()].flatMap(row => [...row.values()]).find(c => rowNumber(c) <= 8 && /^chuc nang nay dung de\b/.test(normalize(c.value)));
    if (!desc) continue;
    for (const other of data) {
      if (other.sheet.name >= sheet.name) continue;
      const next = vouchers.find(v => v.sheet === other.sheet.name && v.title.ref === 'A1');
      if (!next || next.code === own.code) continue;
      const repeated = other.sheet.cells.find(c => rowNumber(c) <= 8 && normalize(c.value) === normalize(desc.value));
      if (repeated) add('copied_description', 'Different voucher codes have identical purpose prose; confirm each actual business role.', [anchor(sheet.name, desc), anchor(own.sheet, own.cell), anchor(other.sheet.name, repeated), anchor(next.sheet, next.cell)]);
    }
  }
  for (const v of vouchers) {
    const prefix = v.number?.value.trim().match(/^([A-Z][A-Z_]{1,19})(?:\d+)?\//)?.[1];
    if (prefix && prefix !== v.code) add('voucher_prefix', 'Voucher code and example number prefix differ; verify numbering and the actual document code.', [anchor(v.sheet, v.cell), anchor(v.sheet, v.number!)]);
  }
  // Compare only explicit document titles or shared codes, not fuzzy similar
  // voucher names. A shared code can legitimately have different views.
  const uniqueVouchers = [...new Map(vouchers.filter(v => v.title.ref === 'A1')
    .map(v => [v.sheet + '\0' + v.code, v])).values()];
  for (const [i, v] of uniqueVouchers.entries()) {
    for (const other of uniqueVouchers.slice(i + 1)) {
      if (v.sheet === other.sheet) continue;
      const sameTitle = normalize(v.title.value) === normalize(other.title.value);
      const oppositeDirection = v.direction && other.direction && v.direction !== other.direction;
      if ((sameTitle && v.code !== other.code) || (v.code === other.code && oppositeDirection)) {
        add('cross_sheet_voucher', 'Explicit voucher title/code or movement direction disagrees across sheets; confirm the actual document identity.', [anchor(v.sheet, v.title), anchor(v.sheet, v.cell), anchor(other.sheet, other.title), anchor(other.sheet, other.cell)]);
      }
    }
  }
  return [...findings.values()].sort((a,b) => a.id.localeCompare(b.id));
}

// One workbook, bounded selection cache. The inspection always hashes current
// authorized bytes; cached deterministic findings are not business decisions.
let auditSourceHash = '';
const auditCache = new Map<string, WorkbookFinding[]>();
export function inspectAuditedWorkbook(buffer: Buffer, selectedSheets?: readonly string[]) {
  const { inventory, sheets } = inspectVisibleWorkbookCached(buffer);
  if (auditSourceHash !== inventory.sourceHash) {
    auditCache.clear();
    auditSourceHash = inventory.sourceHash;
  }
  const selection = selectedSheets === undefined ? sheets.map(s => s.name) : [...selectedSheets];
  const key = JSON.stringify([...new Set(selection)].sort());
  let findings = auditCache.get(key);
  if (!findings) {
    findings = auditWorkbookSheets(sheets, selection);
    if (Buffer.byteLength(JSON.stringify(findings), 'utf8') <= 1024 * 1024) {
      if (auditCache.size >= 8) auditCache.delete(auditCache.keys().next().value!);
      auditCache.set(key, structuredClone(findings));
    }
  }
  return { inventory, sheets, findings: structuredClone(findings) };
}
export function auditWorkbook(buffer: Buffer, selectedSheets?: readonly string[]) {
  const { inventory, sheets, findings } = inspectAuditedWorkbook(buffer, selectedSheets);
  return { sourceHash: inventory.sourceHash, visibleCount: sheets.length, findings };
}

