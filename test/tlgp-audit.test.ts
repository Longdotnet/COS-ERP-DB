import { expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { auditWorkbook, auditWorkbookSheets } from '../src/cos-erp-db/engineering/tlgp-audit.js';
import { readWorkbookFile, inspectVisibleWorkbookCached } from '../src/cos-erp-db/knowledge/xlsx-workbook.js';
import { workbookConsistencyBlockers } from '../src/cos-erp-db/engineering/implementation-contract-service.js';
import type { EngineeringImplementationPlan } from '../src/cos-erp-db/engineering/implementation-contract.js';
import type { EngineeringTask } from '../src/cos-erp-db/engineering/contracts.js';
import { relatedWorkbookBindings } from '../src/cos-erp-db/engineering/review-history.js';

const s = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const p = 'http://schemas.openxmlformats.org/package/2006/relationships';
const rels = (rows: string) => '<Relationships xmlns="' + p + '">' + rows + '</Relationships>';
const rel = (id: string, kind: string, target: string) => '<Relationship Id="' + id + '" Type="' + r + '/' + kind + '" Target="' + target + '"/>';
const sheet = (rows: Record<string, string>[]) => '<worksheet xmlns="' + s + '"><sheetData>' +
  rows.map((row, i) => '<row r="' + (i + 1) + '">' + Object.entries(row).map(([col, value]) =>
    '<c r="' + col + (i + 1) + '" t="inlineStr"><is><t>' + value.replaceAll('&', '&amp;').replaceAll('<', '&lt;') + '</t></is></c>').join('') + '</row>').join('') + '</sheetData></worksheet>';
const header = { A: 'Trường Thông Tin', B: 'Tên cột', C: 'Kiểu dữ liệu', D: 'Mô tả' };
function fixture() {
  const main: Record<string, string>[] = [
    { A: 'PHIẾU XUẤT SẢN XUẤT' },
    { D: 'Mã chứng từ', E: 'Số Ct' },
    { D: 'PXTD', E: 'PXDTD2611/0001' },
    header,
    { A: 'Thông tin header', L: 'Bảng L05Test' },
    { A: 'Số ca sản xuất', B: 'Ma_Ca', C: 'varchar(50)' },
    { A: 'Mã ca', B: 'Ma_Ca', C: 'varchar(20)' },
    { A: 'Khối lượng tịnh', B: 'Khoi_Luong_Tinh', C: 'Datetime' },
    { A: 'Mã lô', B: 'Ma_Lo', C: 'money' },
    { A: 'Công thức khách hàng sẽ cung cấp sau' },
    { A: 'Ghi chú\nA99=Khối lượng giả' }
  ];
  const related: Record<string, string>[] = [
    { A: 'PHIẾU XUẤT SẢN XUẤT' },
    { D: 'Mã chứng từ', E: 'Số Ct' },
    { D: 'PXDTD', E: 'PXDTD2611/0001' },
    header,
    { A: 'Thông tin header', L: 'Bảng L05Test' },
    { A: 'Mã ca', B: 'Ma_Ca', C: 'varchar(30)' },
    { A: 'Khối lượng tịnh', B: 'KL_Tinh', C: 'money' }
  ];
  return Buffer.from(zipSync({
    '_rels/.rels': strToU8(rels(rel('root', 'officeDocument', 'xl/workbook.xml'))),
    'xl/workbook.xml': strToU8('<workbook xmlns="' + s + '" xmlns:r="' + r + '"><sheets><sheet name="Main" sheetId="1" r:id="a"/><sheet name="Related" sheetId="2" r:id="b"/><sheet name="Other" sheetId="3" r:id="c"/><sheet name="Hidden" sheetId="4" r:id="d" state="hidden"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8(rels(rel('a','worksheet','worksheets/a.xml') + rel('b','worksheet','worksheets/b.xml') + rel('c','worksheet','worksheets/c.xml') + rel('d','worksheet','worksheets/d.xml'))),
    'xl/worksheets/a.xml': strToU8(sheet(main)),
    'xl/worksheets/b.xml': strToU8(sheet(related)),
    'xl/worksheets/c.xml': strToU8(sheet([{ A: 'Unrelated' }])),
    'xl/worksheets/d.xml': strToU8('<MALFORMED_HIDDEN')
  }));
}
it('detects conflicting field/type and voucher identities from exact visible cells across sheets', () => {
  const bytes = fixture();
  const audit = auditWorkbook(bytes, ['Main']);
  expect(audit.visibleCount).toBe(3);
  const kinds = new Set(audit.findings.map(f => f.kind));
  for (const kind of ['duplicate_field','semantic_type','cross_sheet_type','cross_sheet_field','voucher_prefix','cross_sheet_voucher','missing_formula']) expect(kinds.has(kind), kind).toBe(true);
  expect(audit.findings.some(f => f.anchors.some(a => a.sheet === 'Related'))).toBe(true);
  expect(audit.findings.some(f => f.anchors.some(a => a.cell === 'A99' || a.sheet === 'Hidden'))).toBe(false);
  expect(auditWorkbook(bytes, ['Other']).findings).toEqual([]);
  expect(() => auditWorkbook(bytes, ['Hidden'])).toThrow(/visible/);
  expect(auditWorkbook(Buffer.from(bytes), ['Main'])).toEqual(audit);
  const changed = auditWorkbook(bytes, ['Main']);
  changed.findings[0]!.note = 'Mutated caller result';
  expect(auditWorkbook(bytes, ['Main'])).toEqual(audit);
});
it('blocks omitted, forged, duplicate and unresolved-only formula evidence in a workbook contract', () => {
  const bytes = fixture();
  const audit = auditWorkbook(bytes, ['Main']);
  const plan = {
    mode: 'existing_extension',
    sourceEvidence: [{ path: '/p/Target.cs' }],
    database: { status: 'not_applicable' }
  } as EngineeringImplementationPlan;
  const review = { path: '/downloads/input.xlsx', sourceHash: audit.sourceHash,
    reviewedSheets: ['Main','Related','Other'], visualReview: 'none', relatedSheets: 'Related', findings: 'review',
    requirementTrace: [{ sheet: 'Main', locator: 'A5:D9' }]
  } as EngineeringImplementationPlan['workbookReview'][number];
  const task = { decisions: ['Reviewed formula from customer'] };
  expect(workbookConsistencyBlockers(bytes, review, plan, task).join(' ')).toContain('findings require');
  review.auditDecisions = audit.findings.map(f => ({
    findingId: f.id, disposition: f.kind === 'missing_formula' ? 'deferred' : 'resolved',
    reason: 'Fixture has independent source evidence and formula outside phase',
    evidence: [{ kind: 'source', path: '/p/Target.cs', locator: 'verified declaration' }]
  }));
  expect(workbookConsistencyBlockers(bytes, review, plan, task)).toEqual([]);
  const formula = review.auditDecisions.find(d => d.findingId.startsWith('missing_formula:'))!;
  formula.disposition = 'resolved';
  formula.evidence = [{ kind: 'workbook', sheet: 'Main', cell: 'A10' }];
  expect(workbookConsistencyBlockers(bytes, review, plan, task).join(' ')).toContain('missing formula needs independent evidence');
  formula.evidence = [{ kind: 'recorded_decision', decision: 'Reviewed formula from customer' }];
  expect(workbookConsistencyBlockers(bytes, review, plan, task)).toEqual([]);
  formula.evidence = [{ kind: 'workbook', sheet: 'Main', cell: 'A999' }];
  expect(workbookConsistencyBlockers(bytes, review, plan, task).join(' ')).toContain('unbound resolution evidence');
  review.auditDecisions.push(review.auditDecisions[0]!);
  expect(workbookConsistencyBlockers(bytes, review, plan, task).join(' ')).toContain('duplicate finding');
});
it('carries only exact-file prior workbook provenance and same-task bindings', () => {
  const binding = { virtualPath: '/downloads/tlgp.xlsx', sourceHash: 'a'.repeat(64), visibleSheets: ['Main'], excludedCount: 1, provenance: 'explicit_task_input' as const };
  const tasks = [
    { key: 'original', updatedAt: '2026-12-01', changedFiles: ['/p/Target.cs'], workbookBindings: [binding] },
    { key: 'unrelated', updatedAt: '2026-12-02', changedFiles: ['/p/Other.cs'], workbookBindings: [{ ...binding, virtualPath: '/downloads/other.xlsx' }] },
    { key: 'refactor', updatedAt: '2026-12-03', changedFiles: ['/p/Target.cs'], workbookBindings: [] }
  ] as EngineeringTask[];
  expect(relatedWorkbookBindings(tasks, 'new', ['/p/Target.cs'])).toEqual([binding]);
  expect(relatedWorkbookBindings(tasks, 'original', [])).toEqual([binding]);
  expect(relatedWorkbookBindings(tasks, 'new', ['/p/Unknown.cs'])).toEqual([]);
});
const realPath = process.env.COS_TLGP_AUDIT_WORKBOOK;
it.skipIf(!realPath)('replays actual Nam Hung item 6 and measures warm audit', async () => {
  const bytes = await readWorkbookFile(realPath!);
  const scope = ['NVL đầu vào SX Tôn kẽm '];
  const start = performance.now();
  const first = auditWorkbook(bytes, scope);
  const coldMs = Math.round(performance.now() - start);
  const warmStart = performance.now();
  const second = auditWorkbook(bytes, scope);
  const warmMs = Math.round(performance.now() - warmStart);
  expect(first.sourceHash).toBe('abde971966ea29fd111d5cdcfcb078122ae03263882922d1caac7208372a4447');
  expect(first.visibleCount).toBe(40);
  expect(second).toEqual(first);
  const baseline: number[] = [], cached: number[] = [];
  for (let i=0;i<5;i++) {
    const t=performance.now();
    const uncached=auditWorkbookSheets(inspectVisibleWorkbookCached(bytes).sheets,scope);
    baseline.push(performance.now()-t);
    const c=performance.now();
    const result=auditWorkbook(bytes,scope);
    cached.push(performance.now()-c);
    expect(uncached).toEqual(first.findings);
    expect(result).toEqual(first);
  }
  console.log('TLGP_AUDIT_CACHE_BENCH '+JSON.stringify({baselineMs:baseline.sort((a,b)=>a-b)[2],cachedMs:cached.sort((a,b)=>a-b)[2],repetitions:5}));
  console.log('TLGP_AUDIT_REAL ' + JSON.stringify({ coldMs, warmMs, visibleSheets: first.visibleCount, findingCount: first.findings.length,
    findings: first.findings.map(f => ({ kind: f.kind, anchors: f.anchors.map(a => a.sheet + '!' + a.cell) })) }));
  for (const [kind, cells] of [
    ['duplicate_field', ['B107','B111']],
    ['semantic_type', ['C135']],
    ['semantic_type', ['C145']],
    ['formula_example', ['D144','W21']],
    ['inventory_direction', ['N99','A185']],
    ['missing_formula', ['N100']],
    ['link_field', ['B173','L169']]
  ] as const) {
    expect(first.findings.some(f => f.kind === kind && cells.every(c => f.anchors.some(a => a.sheet === scope[0] && a.cell === c))), kind + ':' + cells.join(',')).toBe(true);
  }
}, 180_000);

