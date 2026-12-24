import { expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { extractVisibleWorkbook, inspectVisibleWorkbookCached, readWorkbookPicture, summarizeVisibleWorkbook, workbookInventory } from '../src/cos-erp-db/knowledge/xlsx-workbook.js';

const s = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const p = 'http://schemas.openxmlformats.org/package/2006/relationships';
const d = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing';
const a = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const rels = (rows: string) => '<Relationships xmlns="' + p + '">' + rows + '</Relationships>';
const rel = (id: string, kind: string, target: string) => '<Relationship Id="' + id + '" Type="' + r + '/' + kind + '" Target="' + target + '"/>';
const sheet = (body: string) => '<worksheet xmlns="' + s + '" xmlns:r="' + r + '">' + body + '</worksheet>';
const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV1sAAAAASUVORK5CYII=', 'base64');
function fixture() {
  const marker = '<xdr:from><xdr:col>0</xdr:col><xdr:row>2</xdr:row></xdr:from>';
  const draw = '<xdr:wsDr xmlns:xdr="' + d + '" xmlns:a="' + a + '" xmlns:r="' + r + '"><xdr:oneCellAnchor>' + marker +
    '<xdr:pic><xdr:blipFill><a:blip r:embed="pic"/></xdr:blipFill></xdr:pic></xdr:oneCellAnchor><xdr:oneCellAnchor>' + marker +
    '<xdr:sp><xdr:txBody><a:p><a:r><a:t>VISIBLE_SHAPE_RULE</a:t></a:r></a:p></xdr:txBody></xdr:sp></xdr:oneCellAnchor></xdr:wsDr>';
  return Buffer.from(zipSync({
    '_rels/.rels': strToU8(rels(rel('root', 'officeDocument', 'xl/workbook.xml'))),
    'xl/workbook.xml': strToU8('<workbook xmlns="' + s + '" xmlns:r="' + r + '"><sheets><sheet name="Main" sheetId="8" r:id="a"/><sheet name="Secret" sheetId="2" r:id="b" state="hidden"/><sheet name="Deeper" sheetId="3" r:id="c" state="veryHidden"/><sheet name="Image only" sheetId="4" r:id="d"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8(rels(rel('a', 'worksheet', 'worksheets/custom.xml') + rel('b', 'worksheet', 'worksheets/sheet1.xml') + rel('c', 'worksheet', 'worksheets/sheet2.xml') + rel('d', 'worksheet', 'worksheets/sheet3.xml') + rel('ss', 'sharedStrings', 'sharedStrings.xml'))),
    'xl/sharedStrings.xml': strToU8('<sst xmlns="' + s + '"><si><t>VISIBLE</t></si><si><t>HIDDEN_CONFLICT</t></si></sst>'),
    'xl/worksheets/custom.xml': strToU8(sheet('<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><f>1+2</f><v>3</v></c><c r="C1" t="inlineStr"><is><r><t>part 1 </t></r><r><t>part 2</t></r></is></c><c r="D1" s="4"/></row></sheetData><mergeCells><mergeCell ref="A2:B2"/></mergeCells><drawing r:id="draw"/>')),
    'xl/worksheets/sheet1.xml': strToU8(sheet('<sheetData><row><c r="A1" t="s"><v>1</v></c></row></sheetData>')),
    // Malformed hidden XML must never be parsed.
    'xl/worksheets/sheet2.xml': strToU8('<VERY_HIDDEN_CONFLICT'),
    'xl/worksheets/sheet3.xml': strToU8(sheet('<sheetData/><drawing r:id="draw"/>')),
    'xl/worksheets/_rels/custom.xml.rels': strToU8(rels(rel('draw', 'drawing', '../drawings/drawing1.xml'))),
    'xl/worksheets/_rels/sheet3.xml.rels': strToU8(rels(rel('draw', 'drawing', '../drawings/drawing1.xml'))),
    'xl/drawings/drawing1.xml': strToU8(draw),
    'xl/drawings/_rels/drawing1.xml.rels': strToU8(rels(rel('pic', 'image', '../media/image.png'))),
    'xl/media/image.png': picture
  }));
}
it('reads workbook relationships and visible cells, preserving formula, layout and image-only sheets', () => {
  const bytes = fixture();
  const w = extractVisibleWorkbook(bytes);
  expect(w.inventory.visible.map(x => x.name)).toEqual(['Main', 'Image only']);
  expect(w.inventory.excludedCount).toBe(2);
  expect(JSON.stringify(w)).not.toMatch(/HIDDEN_CONFLICT|VERY_HIDDEN_CONFLICT|Secret|Deeper/);
  expect(w.sheets[0]?.text).toContain('A1=VISIBLE');
  expect(w.sheets[0]?.text).toContain('B1=[formula: 1+2; cached: 3]');
  expect(w.sheets[0]?.text).toContain('C1=part 1 part 2');
  expect(w.sheets[0]?.text).toContain('Merged range: A2:B2');
  expect(w.sheets[0]?.meaningfulCells).toBe(3);
  expect(w.sheets[1]?.meaningfulCells).toBe(0);
  expect(w.sheets.map(x => x.visuals.filter(y => y.kind === 'picture').length)).toEqual([1, 1]);
  expect(w.sheets[0]?.visuals[0]?.anchor).toBe('A3');
  expect(w.sheets[0]?.visuals[0]?.assetHash).toBe(w.sheets[1]?.visuals[0]?.assetHash);
  expect(w.sheets[0]?.visuals[1]?.text).toBe('VISIBLE_SHAPE_RULE');
  expect(w.sheets[0]?.limitations.join(' ')).toContain('needs layout/rendering review');
  const image = readWorkbookPicture(bytes, 'Image only', w.sheets[1]!.visuals[0]!.id, w.inventory.sourceHash);
  expect(image.bytes).toEqual(picture);
  expect(() => readWorkbookPicture(bytes, 'Image only', w.sheets[1]!.visuals[0]!.id, '0'.repeat(64))).toThrow(/changed/);
  expect(() => extractVisibleWorkbook(bytes, 'Secret')).toThrow(/visible/);
});
it('fails closed for an archive with no trustworthy workbook inventory', () => {
  const bytes = Buffer.from(zipSync({ 'xl/worksheets/sheet1.xml': strToU8(sheet('<sheetData/>')) }));
  expect(() => workbookInventory(bytes)).toThrow(/visibility/);
});

it('reuses only exact-content summaries without sharing mutable data or trusting changed workbook bytes', () => {
  const bytes = fixture();
  const full = extractVisibleWorkbook(bytes);
  const expected = {
    inventory: full.inventory,
    sheets: full.sheets.map(s => ({ name: s.name, meaningfulCells: s.meaningfulCells, visualCount: s.visuals.length, limitations: s.limitations.slice(0, 5) }))
  };
  const summary = summarizeVisibleWorkbook(bytes);
  expect(summary).toEqual(expected);
  summary.inventory.visible[0]!.name = 'Modified by caller';
  summary.sheets.length = 0;
  expect(summarizeVisibleWorkbook(Buffer.from(bytes))).toEqual(expected);
  expect(JSON.stringify(summarizeVisibleWorkbook(bytes))).not.toMatch(/HIDDEN_CONFLICT|VERY_HIDDEN_CONFLICT|A1=VISIBLE/);
  const changed = Buffer.from(zipSync({ 'xl/worksheets/sheet1.xml': strToU8(sheet('<sheetData/>')) }));
  expect(() => summarizeVisibleWorkbook(changed)).toThrow(/visibility/);
  expect(summarizeVisibleWorkbook(bytes)).toEqual(expected);
});

it('reuses full visible extraction for paged inspection without dropping evidence or admitting stale/hidden sheets', () => {
  const bytes = fixture();
  const full = extractVisibleWorkbook(bytes);
  expect(inspectVisibleWorkbookCached(bytes)).toEqual(full);
  expect(inspectVisibleWorkbookCached(Buffer.from(bytes), ['Image only', 'Main'])).toEqual(extractVisibleWorkbook(bytes, ['Image only', 'Main']));
  const page = inspectVisibleWorkbookCached(bytes, 'Main');
  page.sheets[0]!.text = 'caller mutation';
  page.inventory.visible.length = 0;
  expect(inspectVisibleWorkbookCached(bytes, 'Main')).toEqual(extractVisibleWorkbook(bytes, 'Main'));
  expect(workbookInventory(bytes)).toEqual(full.inventory);
  expect(() => inspectVisibleWorkbookCached(bytes, 'Secret')).toThrow(/visible/);
  expect(inspectVisibleWorkbookCached(bytes, ['Main', 'Main'])).toEqual(extractVisibleWorkbook(bytes, ['Main', 'Main']));
  const changed = Buffer.from(zipSync({ 'xl/worksheets/sheet1.xml': strToU8(sheet('<sheetData/>')) }));
  expect(() => inspectVisibleWorkbookCached(changed, 'Main')).toThrow(/visibility/);
  expect(inspectVisibleWorkbookCached(bytes)).toEqual(full);
});
