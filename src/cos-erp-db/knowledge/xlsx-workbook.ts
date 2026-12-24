import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { SaxesParser, type SaxesTagNS } from 'saxes';

// Large WPS/Excel workbooks may contain a million formatting-only rows per sheet.
// Inflate one authorized entry at a time, and retain only meaningful cells and visual metadata.
export const MAX_WORKBOOK_BYTES = 64 * 1024 * 1024;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 512 * 1024 * 1024;
const MAX_SMALL_XML_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 20_000;
const MAX_SHEETS = 512;
const MAX_CELLS = 100_000;
const MAX_SHEET_TEXT = 2 * 1024 * 1024;
const MAX_WORKBOOK_TEXT = 12 * 1024 * 1024;
const MAX_VISUALS = 500;
const MAX_XML_NODES = 250_000;
const MAX_XML_DEPTH = 128;

function hash(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function fail(message: string): never { throw new Error('XLSX_INSPECTION: ' + message); }

class Archive {
  readonly entries = new Map<string, number>();
  private expanded = 0;
  constructor(private readonly bytes: Buffer) {
    if (bytes.length > MAX_WORKBOOK_BYTES) fail('Workbook exceeds the input byte limit.');
    unzipSync(bytes, { filter: entry => {
      if (this.entries.size >= MAX_ENTRIES || this.entries.has(entry.name)) fail('Too many or duplicate package entries.');
      this.entries.set(entry.name, entry.originalSize);
      return false;
    } });
  }
  read(name: string, limit = MAX_ENTRY_BYTES): Buffer {
    const size = this.entries.get(name);
    if (size === undefined) fail('Missing internal package part: ' + name);
    if (size > limit || this.expanded + size > MAX_EXPANDED_BYTES) fail('Expanded package budget exceeded at ' + name);
    const part = unzipSync(this.bytes, { filter: entry => entry.name === name })[name];
    if (!part || part.byteLength !== size) fail('Invalid package part: ' + name);
    this.expanded += part.byteLength;
    return Buffer.from(part.buffer, part.byteOffset, part.byteLength);
  }
  xml(name: string, limit = MAX_SMALL_XML_BYTES): string {
    const bytes = this.read(name, limit);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }
}

type XmlNode = { tag: SaxesTagNS; text: string; children: XmlNode[] };
function attribute(tag: SaxesTagNS, name: string, relationship = false): string | undefined {
  return Object.values(tag.attributes).find(a => a.local === name && (relationship ? /\/relationships$/.test(a.uri) : a.uri === ''))?.value;
}
function spreadsheet(tag: SaxesTagNS): boolean { return /\/spreadsheetml\/(?:2006\/)?main$/.test(tag.uri); }
function drawing(tag: SaxesTagNS): boolean { return /\/drawingml\/(?:2006\/)?spreadsheetDrawing$/.test(tag.uri); }
function drawingText(tag: SaxesTagNS): boolean { return /\/drawingml\/(?:2006\/)?main$/.test(tag.uri); }
function children(node: XmlNode, local: string): XmlNode[] { return node.children.filter(n => n.tag.local === local); }
function first(node: XmlNode, local: string): XmlNode | undefined { return children(node, local)[0]; }
function descendants(node: XmlNode, predicate: (tag: SaxesTagNS) => boolean): XmlNode[] {
  const result: XmlNode[] = [];
  const walk = (n: XmlNode) => {
    if (predicate(n.tag)) result.push(n);
    for (const child of n.children) walk(child);
  };
  walk(node);
  return result;
}
function nodeText(node: XmlNode | undefined): string { return node ? node.text + node.children.map(nodeText).join('') : ''; }

function parseXml(xml: string, handlers: {
  open(tag: SaxesTagNS): void;
  close(tag: SaxesTagNS): void;
  text(value: string): void;
}): void {
  const parser = new SaxesParser({ xmlns: true });
  let depth = 0;
  parser.on('doctype', () => fail('DOCTYPE is not supported in Office parts.'));
  parser.on('error', error => { throw error; });
  parser.on('opentag', tag => {
    if (++depth > MAX_XML_DEPTH) fail('XML nesting limit exceeded.');
    handlers.open(tag);
  });
  parser.on('closetag', tag => { handlers.close(tag); depth--; });
  parser.on('text', handlers.text);
  parser.on('cdata', handlers.text);
  // Bounded chunks also keep the parser's internal temporary token buffer small.
  for (let offset = 0; offset < xml.length; offset += 64 * 1024) parser.write(xml.slice(offset, offset + 64 * 1024));
  parser.close();
}
function tree(xml: string): XmlNode {
  const stack: XmlNode[] = [];
  let root: XmlNode | undefined, count = 0;
  parseXml(xml, {
    open(tag) {
      if (++count > MAX_XML_NODES) fail('XML node limit exceeded.');
      const node: XmlNode = { tag, text: '', children: [] };
      const parent = stack.at(-1);
      if (parent) parent.children.push(node);
      else root = node;
      stack.push(node);
    },
    close() { stack.pop(); },
    text(value) { const current = stack.at(-1); if (current) current.text += value; }
  });
  if (!root) fail('Empty XML part.');
  return root;
}

type Relationship = { type: string; target: string | null; external: boolean };
function internalTarget(owner: string, raw: string): string {
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return fail('Invalid package relationship target.'); }
  if (!decoded || /[\\?#\x00-\x1f]/.test(decoded) || /^[a-z]+:/i.test(decoded)) fail('Invalid internal package relationship target.');
  const target = path.posix.normalize(decoded.startsWith('/') ? decoded.slice(1) : path.posix.join(path.posix.dirname(owner), decoded));
  if (target === '..' || target.startsWith('../') || target.startsWith('/')) fail('Package relationship escapes its archive.');
  return target;
}
function relationships(archive: Archive, owner: string): Map<string, Relationship> {
  const name = owner ? path.posix.join(path.posix.dirname(owner), '_rels', path.posix.basename(owner) + '.rels') : '_rels/.rels';
  const result = new Map<string, Relationship>();
  if (!archive.entries.has(name)) return result;
  const doc = tree(archive.xml(name));
  if (doc.tag.local !== 'Relationships' || !/\/relationships$/.test(doc.tag.uri)) fail('Invalid relationship part.');
  for (const child of children(doc, 'Relationship')) {
    const id = attribute(child.tag, 'Id'), type = attribute(child.tag, 'Type'), target = attribute(child.tag, 'Target');
    if (!id || !type || !target || result.has(id)) fail('Invalid or duplicate relationship.');
    const external = attribute(child.tag, 'TargetMode') === 'External';
    result.set(id, { type, target: external ? null : internalTarget(owner, target), external });
  }
  return result;
}
function related(relations: Map<string, Relationship>, type: string): string | undefined {
  const relation = [...relations.values()].find(r => r.type.endsWith('/' + type));
  return relation?.target ?? undefined;
}

export interface WorkbookSheetInfo { id: string; name: string; kind: string; part: string | null }
export interface WorkbookInventory {
  sourceHash: string;
  visible: WorkbookSheetInfo[];
  excludedCount: number;
  limitations: string[];
}
export interface WorkbookVisual {
  id: string;
  kind: 'picture' | 'shape' | 'connector' | 'group' | 'graphic' | 'unsupported';
  anchor: string;
  endAnchor: string | null;
  text: string;
  asset: string | null;
  assetHash: string | null;
  /** True only when an embedded picture is available; not proof of visual review. */
  imageAvailable: boolean;
}
export interface WorkbookSheet {
  id: string;
  name: string;
  text: string;
  meaningfulCells: number;
  /** Original nonblank cells, independent of the human-readable text rendering. */
  cells: Array<{ ref: string; value: string; formula?: string }>;
  visuals: WorkbookVisual[];
  limitations: string[];
}
interface WorkbookPackage {
  archive: Archive;
  inventory: WorkbookInventory;
  relations: Map<string, Relationship>;
}

function openWorkbook(buffer: Buffer): WorkbookPackage {
  const archive = new Archive(buffer);
  const workbookPart = related(relationships(archive, ''), 'officeDocument');
  if (!workbookPart) fail('Workbook relationship is missing; cannot establish sheet visibility safely.');
  const root = tree(archive.xml(workbookPart));
  if (root.tag.local !== 'workbook' || !spreadsheet(root.tag)) fail('Invalid workbook part.');
  const relations = relationships(archive, workbookPart);
  const sheets = first(root, 'sheets');
  if (!sheets) fail('Workbook has no sheet inventory.');
  const visible: WorkbookSheetInfo[] = [];
  const seen = new Set<string>();
  let excludedCount = 0;
  const all = children(sheets, 'sheet');
  if (all.length > MAX_SHEETS) fail('Workbook sheet count exceeds the inspection limit.');
  for (const sheet of all) {
    const state = attribute(sheet.tag, 'state') ?? 'visible';
    if (state === 'hidden' || state === 'veryHidden') { excludedCount++; continue; }
    if (state !== 'visible') fail('Unknown worksheet visibility state.');
    const id = attribute(sheet.tag, 'sheetId'), name = attribute(sheet.tag, 'name'), relation = relations.get(attribute(sheet.tag, 'id', true) ?? '');
    if (!id || !name || seen.has(id) || !relation) fail('Invalid visible worksheet relationship.');
    seen.add(id);
    visible.push({ id, name, kind: relation.type.split('/').at(-1) ?? 'unknown', part: relation.target });
  }
  return { archive, relations, inventory: { sourceHash: hash(buffer), visible, excludedCount,
    limitations: ['Only visible sheets are inspected. Formulas are not evaluated; cached values may be stale. Visual metadata and picture delivery do not prove visual comprehension. Render unsupported drawing/layout features separately.'] } };
}

function richText(node: XmlNode): string {
  // Phonetic annotations are not additional cell content.
  return children(node, 't').map(nodeText).join('') + children(node, 'r').flatMap(r => children(r, 't')).map(nodeText).join('');
}
function sharedStrings(pkg: WorkbookPackage): string[] {
  const part = related(pkg.relations, 'sharedStrings');
  return part ? children(tree(pkg.archive.xml(part)), 'si').map(richText) : [];
}
function formats(pkg: WorkbookPackage): { id: string; format?: string }[] {
  const part = related(pkg.relations, 'styles');
  if (!part) return [];
  const root = tree(pkg.archive.xml(part));
  const custom = new Map((first(root, 'numFmts')?.children ?? []).map(n => [attribute(n.tag, 'numFmtId'), attribute(n.tag, 'formatCode')]));
  return (first(root, 'cellXfs')?.children ?? []).filter(n => n.tag.local === 'xf').map(n => {
    const id = attribute(n.tag, 'numFmtId') ?? '0', format = custom.get(id);
    return { id, ...(format !== undefined ? { format } : {}) };
  });
}
function columnName(index: number): string {
  let value = index + 1, name = '';
  if (!Number.isSafeInteger(value) || value < 1 || value > 16_384) return '?';
  while (value) { value--; name = String.fromCharCode(65 + value % 26) + name; value = Math.floor(value / 26); }
  return name;
}

/** WPS can emit a million adjacent height-only, self-closing rows. They contain
 * no cells, formulas, hidden state, styles or drawing relationships. Keep the
 * last explicit row of each run so an implicit following row still has the
 * right number. Never apply the lexical fast path to CDATA, comments, DTDs or
 * processing instructions that could contain literal markup as data. */
function compactFormattingRows(xml: string): string {
  if (xml.includes('<!') || xml.indexOf('<?', 2) !== -1) return xml;
  return xml.replace(/<row r="\d{1,7}" ht="\d+(?:\.\d+)?"\/>(?=<row r="\d{1,7}" ht="\d+(?:\.\d+)?"\/>)/g, '');
}
function anchorCell(node: XmlNode | undefined): string | null {
  if (!node) return null;
  const rowNode = first(node, 'row'), colNode = first(node, 'col');
  if (!rowNode || !colNode) return null;
  const row = Number(nodeText(rowNode)), col = Number(nodeText(colNode));
  if (!Number.isSafeInteger(row) || !Number.isSafeInteger(col) || row < 0 || row >= 1_048_576 || col < 0 || col >= 16_384) return null;
  return columnName(col) + (row + 1);
}
function visualManifest(pkg: WorkbookPackage, sheet: WorkbookSheetInfo, part: string, sequence: number): WorkbookVisual[] {
  const root = tree(pkg.archive.xml(part));
  if (!drawing(root.tag) || root.tag.local !== 'wsDr') fail('Unsupported worksheet drawing structure.');
  const relations = relationships(pkg.archive, part), result: WorkbookVisual[] = [];
  const imageHashes = new Map<string, string>();
  for (const [index, anchor] of root.children.entries()) {
    const start = anchorCell(first(anchor, 'from')) ?? 'absolute or unknown';
    const end = anchorCell(first(anchor, 'to'));
    const visit = (node: XmlNode) => {
      const local = node.tag.local;
      if (!drawing(node.tag)) {
        for (const child of node.children) visit(child);
        return;
      }
      const kind = local === 'pic' ? 'picture' : local === 'sp' ? 'shape' : local === 'cxnSp' ? 'connector'
        : local === 'grpSp' ? 'group' : local === 'graphicFrame' ? 'graphic' : local === 'contentPart' ? 'unsupported' : null;
      if (!kind) return;
      if (result.length >= MAX_VISUALS) fail('Visual placement limit exceeded.');
      let asset: string | null = null, assetHash: string | null = null;
      if (kind === 'picture') {
        const blip = descendants(node, tag => drawingText(tag) && tag.local === 'blip')[0];
        const relation = blip ? relations.get(attribute(blip.tag, 'embed', true) ?? '') : undefined;
        if (relation?.type.endsWith('/image') && relation.target) {
          asset = relation.target;
          assetHash = imageHashes.get(asset) ?? hash(pkg.archive.read(asset));
          imageHashes.set(asset, assetHash);
        }
      }
      const text = kind === 'group' ? '' : descendants(node, tag => drawingText(tag) && tag.local === 't').map(nodeText).join('\n');
      result.push({ id: sheet.id + '-' + sequence + '-' + index + '-' + result.length, kind,
        anchor: start, endAnchor: end, text, asset, assetHash, imageAvailable: asset !== null });
      if (kind === 'group') for (const child of node.children) visit(child);
    };
    for (const child of anchor.children) visit(child);
  }
  return result;
}

function inspectSheet(pkg: WorkbookPackage, sheet: WorkbookSheetInfo, shared: readonly string[], style: ReturnType<typeof formats>): WorkbookSheet {
  const limitations: string[] = [], lines: string[] = [], visuals: WorkbookVisual[] = [];
  const result: WorkbookSheet = { id: sheet.id, name: sheet.name, text: '', meaningfulCells: 0, cells: [], visuals, limitations };
  if (sheet.kind !== 'worksheet' || !sheet.part) {
    result.limitations.push('Visible non-worksheet tab or external sheet cannot be interpreted; inspect its rendering.');
    result.text = 'Visible sheet: ' + sheet.name + '\n' + limitations.join('\n');
    return result;
  }
  const sheetPart = sheet.part;
  const rels = relationships(pkg.archive, sheetPart);
  const drawingIds: string[] = [];
  const merges: string[] = [];
  let retained = 0;
  const add = (line: string) => {
    retained += line.length + 1;
    if (retained > MAX_SHEET_TEXT) fail('Meaningful text exceeds the sheet budget: ' + sheet.name);
    lines.push(line);
  };
  type Cell = { ref: string; type: string; style: string; raw: string; inline: string; formula: string; hasFormula: boolean; formulaAttributes: string };
  let cell: Cell | null = null;
  let row = 0, col = 0;
  let capture: 'v' | 'f' | 't' | null = null;
  let inlineDepth = 0, phoneticDepth = 0, sawWorksheet = false;
  add('Visible sheet: ' + sheet.name);
  parseXml(compactFormattingRows(pkg.archive.xml(sheetPart, MAX_ENTRY_BYTES)), {
    open(tag) {
      if (!spreadsheet(tag)) return;
      const local = tag.local;
      if (local === 'worksheet') sawWorksheet = true;
      if (local === 'row') { row = Number(attribute(tag, 'r') ?? row + 1); col = 0; }
      if (local === 'c') {
        const ref = attribute(tag, 'r') ?? columnName(col) + row;
        col++;
        cell = { ref, type: attribute(tag, 't') ?? '', style: attribute(tag, 's') ?? '0', raw: '', inline: '', formula: '', hasFormula: false, formulaAttributes: '' };
      } else if (cell) {
        if (local === 'is') inlineDepth++;
        if (local === 'rPh') phoneticDepth++;
        if (local === 'v') capture = 'v';
        if (local === 'f') {
          capture = 'f'; cell.hasFormula = true;
          cell.formulaAttributes = ['t', 'ref', 'si'].map(k => { const v = attribute(tag, k); return v === undefined ? '' : k + '=' + v; }).filter(Boolean).join(', ');
        }
        if (local === 't' && inlineDepth && !phoneticDepth) capture = 't';
      }
      if (local === 'mergeCell') {
        const range = attribute(tag, 'ref');
        if (range) {
          if (merges.length >= MAX_CELLS) fail('Merged-range limit exceeded.');
          merges.push(range);
        }
      }
      if (local === 'drawing') {
        const id = attribute(tag, 'id', true); if (id) drawingIds.push(id);
      }
      if (['legacyDrawing', 'legacyDrawingHF', 'oleObject', 'picture', 'controls', 'extLst'].includes(local)) {
        const note = 'Additional ' + local + ' content may require Office rendering; not visually verified.';
        if (!limitations.includes(note)) limitations.push(note);
      }
    },
    text(value) {
      if (!cell) return;
      if (capture === 'v') cell.raw += value;
      else if (capture === 'f') cell.formula += value;
      else if (capture === 't') cell.inline += value;
      if (cell.raw.length + cell.formula.length + cell.inline.length > MAX_SHEET_TEXT) fail('Cell value exceeds the text budget.');
    },
    close(tag) {
      if (!spreadsheet(tag)) return;
      const local = tag.local;
      if (local === 'v' || local === 'f' || local === 't') capture = null;
      if (local === 'is') inlineDepth--;
      if (local === 'rPh') phoneticDepth--;
      if (local !== 'c' || !cell) return;
      const c = cell; cell = null; capture = null; inlineDepth = 0; phoneticDepth = 0;
      let value = c.type === 'inlineStr' ? c.inline : c.raw;
      if (c.type === 's' && c.raw !== '') {
        if (!/^\d+$/.test(c.raw) || shared[Number(c.raw)] === undefined) fail('Invalid visible shared-string reference.');
        value = shared[Number(c.raw)]!;
      }
      if (!value.trim() && !c.hasFormula) return;
      if (++result.meaningfulCells > MAX_CELLS) fail('Meaningful cell limit exceeded.');
      result.cells.push({ ref: c.ref, value, ...(c.hasFormula ? { formula: c.formula } : {}) });
      const format = style[Number(c.style)];
      const formatText = format && format.id !== '0' ? ' [number-format ' + format.id + (format.format ? ': ' + format.format : '') + ']' : '';
      add(c.ref + '=' + (c.hasFormula ? '[formula: ' + c.formula + (c.formulaAttributes ? ' (' + c.formulaAttributes + ')' : '') + '; cached: ' + (value || '(none)') + ']' : value) + formatText);
    }
  });
  if (!sawWorksheet) fail('Invalid worksheet part.');
  if (!result.meaningfulCells) add('(No nonblank cell values or formulas.)');
  for (const range of merges) add('Merged range: ' + range);
  for (const relation of rels.values()) {
    if (relation.type.endsWith('/comments') && relation.target) {
      const doc = tree(pkg.archive.xml(relation.target));
      for (const note of descendants(doc, tag => spreadsheet(tag) && tag.local === 'comment')) {
        const text = first(note, 'text');
        add('Comment ' + (attribute(note.tag, 'ref') ?? '?') + ': ' + (text ? richText(text) : ''));
      }
    }
    if (/\/(?:vmlDrawing|threadedComment|chart|oleObject|control|image)$/.test(relation.type) && !relation.type.endsWith('/comments')) {
      const note = 'Additional related visual/note may require Office rendering (' + relation.type.split('/').at(-1) + ').';
      if (!limitations.includes(note)) limitations.push(note);
    }
  }
  for (const [index, id] of drawingIds.entries()) {
    const relation = rels.get(id);
    if (!relation?.target || !relation.type.endsWith('/drawing')) {
      limitations.push('Missing or external drawing: ' + id); continue;
    }
    for (const visual of visualManifest(pkg, sheet, relation.target, index)) {
      if (visuals.length >= MAX_VISUALS) fail('Visual placement limit exceeded.');
      visuals.push(visual);
      add('Visual ' + visual.id + ': ' + visual.kind + ' at ' + visual.anchor + (visual.endAnchor ? ':' + visual.endAnchor : '') +
        (visual.text ? '; text=' + visual.text : '') + (visual.assetHash ? '; embedded picture SHA256=' + visual.assetHash : '') + '; requires visual review.');
      if (!visual.imageAvailable && visual.kind === 'picture') limitations.push('Picture ' + visual.id + ' is linked, missing, or unsupported.');
      if (visual.kind !== 'picture') limitations.push('Drawing ' + visual.id + ' needs layout/rendering review (text/anchor is not the visual).');
    }
  }
  result.text = lines.join('\n');
  return result;
}

export async function readWorkbookFile(realPath: string): Promise<Buffer> {
  const handle = await fs.open(realPath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_WORKBOOK_BYTES) fail('Workbook is not a bounded regular file.');
    const buffer = Buffer.alloc(stat.size);
    let read = 0;
    while (read < buffer.length) {
      const chunk = await handle.read(buffer, read, buffer.length - read, read);
      if (!chunk.bytesRead) fail('Workbook changed while being read.');
      read += chunk.bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) fail('Workbook changed while being read.');
    return buffer;
  } finally { await handle.close(); }
}

export function workbookInventory(buffer: Buffer): WorkbookInventory {
  if (buffer.length <= MAX_WORKBOOK_BYTES && lastWorkbookInspection?.inventory.sourceHash === hash(buffer)) {
    return structuredClone(lastWorkbookInspection.inventory);
  }
  return openWorkbook(buffer).inventory;
}
/** Reject active or externally linked packages before optional native Office rendering.
 * No workbook code, links, OLE objects or data connection refresh is requested. */
export function assertWorkbookNativeRenderSafe(buffer: Buffer): void {
  const pkg = openWorkbook(buffer);
  for (const name of pkg.archive.entries.keys()) {
    if (/(?:^|\/)(?:vba[^/]*|macrosheets|dialogSheets|activex|externalLinks|connections\.xml|queryTables|embeddings|customUI|model|webExtensions)(?:\/|$)/i.test(name)) {
      fail('Native rendering is not available for workbooks with active or external package parts.');
    }
    if (name.endsWith('.rels')) {
      const doc = tree(pkg.archive.xml(name));
      for (const rel of children(doc, 'Relationship')) {
        if (attribute(rel.tag, 'TargetMode') === 'External') fail('Native rendering is not available for packages with external relationships.');
        const type = attribute(rel.tag, 'Type') ?? '';
        if (/\/(?:externalLink|oleObject|control|vbaProject|connections|queryTable|macrosheet)$/i.test(type)) fail('Native rendering is not available for active workbook relationships.');
      }
    }
  }
  if (pkg.archive.entries.has('[Content_Types].xml') &&
      /macroEnabled|vbaProject|macrosheet|activex|oleObject/i.test(pkg.archive.xml('[Content_Types].xml'))) {
    fail('Native rendering is not available for active workbook content types.');
  }
}
export function extractVisibleWorkbook(buffer: Buffer, sheetName?: string | readonly string[]): { inventory: WorkbookInventory; sheets: WorkbookSheet[] } {
  const pkg = openWorkbook(buffer);
  const requested = typeof sheetName === 'string' ? [sheetName] : sheetName;
  const selected = requested === undefined ? pkg.inventory.visible : requested.map(name => {
    const matches = pkg.inventory.visible.filter(s => s.name === name);
    if (matches.length !== 1) fail('Requested sheet is not a unique visible worksheet.');
    return matches[0]!;
  });
  const shared = sharedStrings(pkg), style = formats(pkg);
  const sheets: WorkbookSheet[] = [];
  let retained = 0;
  for (const sheet of selected) {
    const result = inspectSheet(pkg, sheet, shared, style);
    retained += result.text.length;
    if (retained > MAX_WORKBOOK_TEXT) fail('Meaningful workbook text exceeds the inspection budget.');
    sheets.push(result);
  }
  return { inventory: pkg.inventory, sheets };
}

// One bounded, in-memory snapshot of a *successful full visible extraction*.
// No source bytes, hidden sheet text or picture bytes are retained. Each caller
// must still resolve permissions and read/hash the current workbook. A full
// successful extraction is important: it proves the aggregate parser budgets,
// whereas combining independently cached partial extracts would not.
const MAX_INSPECTION_CACHE_BYTES = 8 * 1024 * 1024;
let lastWorkbookInspection: ReturnType<typeof extractVisibleWorkbook> | undefined;

export function inspectVisibleWorkbookCached(buffer: Buffer, sheetName?: string | readonly string[]): ReturnType<typeof extractVisibleWorkbook> {
  if (buffer.length > MAX_WORKBOOK_BYTES) fail('Workbook exceeds the input byte limit.');
  const sourceHash = hash(buffer);
  if (lastWorkbookInspection?.inventory.sourceHash === sourceHash) {
    const cached = lastWorkbookInspection;
    const requested = typeof sheetName === 'string' ? [sheetName] : sheetName;
    // Repeated selections consume expanded-package budget in the original parser.
    if (requested && new Set(requested).size !== requested.length) return extractVisibleWorkbook(buffer, sheetName);
    const sheets = requested === undefined ? cached.sheets : requested.map(name => {
      const matches = cached.sheets.filter(s => s.name === name);
      if (matches.length !== 1) fail('Requested sheet is not a unique visible worksheet.');
      return matches[0]!;
    });
    // Preserve the per-request text budget even for repeated requested names.
    if (sheets.reduce((n, s) => n + s.text.length, 0) > MAX_WORKBOOK_TEXT) fail('Meaningful workbook text exceeds the inspection budget.');
    return structuredClone({ inventory: cached.inventory, sheets });
  }
  lastWorkbookInspection = undefined;
  const result = extractVisibleWorkbook(buffer, sheetName);
  if (sheetName === undefined && Buffer.byteLength(JSON.stringify(result), 'utf8') <= MAX_INSPECTION_CACHE_BYTES) {
    lastWorkbookInspection = structuredClone(result);
  }
  return result;
}

type WorkbookSummary = {
  inventory: WorkbookInventory;
  sheets: Array<{ name: string; meaningfulCells: number; visualCount: number; limitations: string[] }>;
};
// prepare only consumes this bounded summary. Keep one content-addressed entry,
// not raw workbook bytes, images or cell text. Callers still read an authorized
// file and hash its current bytes on every call; this is not a review receipt.
let lastWorkbookSummary: WorkbookSummary | undefined;
export function summarizeVisibleWorkbook(buffer: Buffer): WorkbookSummary {
  if (buffer.length > MAX_WORKBOOK_BYTES) fail('Workbook exceeds the input byte limit.');
  const sourceHash = hash(buffer);
  if (lastWorkbookSummary?.inventory.sourceHash === sourceHash) return structuredClone(lastWorkbookSummary);
  const workbook = inspectVisibleWorkbookCached(buffer);
  const summary: WorkbookSummary = {
    inventory: workbook.inventory,
    sheets: workbook.sheets.map(sheet => ({
      name: sheet.name, meaningfulCells: sheet.meaningfulCells, visualCount: sheet.visuals.length,
      limitations: sheet.limitations.slice(0, 5)
    }))
  };
  lastWorkbookSummary = summary;
  return structuredClone(summary);
}

export function readWorkbookPicture(buffer: Buffer, sheetName: string, visualId: string, expectedSourceHash: string): { inventory: WorkbookInventory; visual: WorkbookVisual; bytes: Buffer } {
  const pkg = openWorkbook(buffer);
  if (pkg.inventory.sourceHash !== expectedSourceHash) fail('Workbook changed since its visual inventory was reviewed.');
  const selected = pkg.inventory.visible.filter(s => s.name === sheetName);
  if (selected.length !== 1) fail('Requested sheet is not a unique visible worksheet.');
  const sheet = inspectSheet(pkg, selected[0]!, sharedStrings(pkg), formats(pkg));
  const visual = sheet.visuals.find(v => v.id === visualId);
  if (!visual?.asset || !visual.assetHash) fail('Requested visible picture is not available as an embedded image.');
  const bytes = pkg.archive.read(visual.asset, 8 * 1024 * 1024);
  if (hash(bytes) !== visual.assetHash) fail('Embedded picture changed during inspection.');
  return { inventory: pkg.inventory, visual, bytes };
}
