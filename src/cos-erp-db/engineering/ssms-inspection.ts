import { z } from 'zod';
import { inspectSsmsFile } from './ssms-results.mjs';
import { compareSsmsTable } from './ssms-comparison.mjs';

const filePath = z.string().trim().min(1).max(4096);
const sourceHash = z.string().regex(/^[a-f0-9]{64}$/);
const columnName = z.string().min(1).max(256);
export const sqlReviewPacketSchema = z.object({
  mode: z.literal('review'), path: filePath, scriptPath: filePath, projectRoot: filePath,
  ranges: z.array(z.tuple([z.number().int().min(1), z.number().int().min(1)])).min(1).max(32),
  tableIndex: z.number().int().min(0).max(63), group: columnName, variant: columnName,
  baseline: z.string().min(1).max(256), metrics: z.array(columnName).min(1).max(16),
  sourceHash: sourceHash.optional(), scriptHash: sourceHash.optional()
}).strict();
export const ssmsInspectionSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('all'), path: filePath }).strict(),
  z.object({ mode: z.literal('inventory'), path: filePath }).strict(),
  z.object({ mode: z.literal('compare'), path: filePath, sourceHash: sourceHash.optional(),
    tableIndex: z.number().int().min(0).max(63), group: columnName, variant: columnName,
    baseline: z.string().min(1).max(256), metrics: z.array(columnName).min(1).max(16) }).strict(),
  z.object({ mode: z.literal('table'), path: filePath, sourceHash,
    tableIndex: z.number().int().min(0).max(63), offset: z.number().int().min(0).max(10000).default(0),
    limit: z.number().int().min(1).max(100).default(50) }).strict()
]);
type InspectionRequest = z.infer<typeof ssmsInspectionSchema>;

// Bound the serialized response as well as the underlying file and extraction.
// Never silently cut a cell or report partial coverage as complete.
const RESPONSE_BYTES = 24_000;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value, null, 2), 'utf8');

export async function inspectSsmsResult(realPath: string, virtualPath: string, request: InspectionRequest) {
  if (!/\.(?:txt|rpt|log)$/i.test(realPath)) throw new Error('Expected an explicit SSMS text export (.txt, .rpt or .log).');
  const inspection = await inspectSsmsFile(realPath);
  const { tables, ambiguousLines, ...base } = inspection;
  if (request.mode === 'compare') {
    if (request.sourceHash && request.sourceHash !== inspection.sourceHash) throw new Error('SSMS export changed since inventory; inspect it again.');
    if (inspection.ambiguousLines.length) throw new Error('Ambiguous SSMS table boundaries; inspect the original export before comparing.');
    const table = tables[request.tableIndex];
    if (!table) throw new Error('Unknown tableIndex.');
    const comparison = compareSsmsTable(table, request);
    const response = { path: virtualPath, mode: 'compare', ...inspection, comparison };
    if (bytes(response) > RESPONSE_BYTES) throw new Error('Comparison exceeds response budget. Inspect exact inventory/table pages; do not infer omitted results.');
    return response;
  }
  if (request.mode === 'all') {
    const response = { path: virtualPath, mode: 'all', ...inspection };
    if (bytes(response) > RESPONSE_BYTES) throw new Error('Result exceeds response budget. Use inventory and then table pages with the returned sourceHash.');
    return response;
  }
  const common = { path: virtualPath, ...base, ambiguousLineCount: ambiguousLines.length, ambiguousLines: ambiguousLines.slice(0, 50),
    ambiguousLinesTruncated: ambiguousLines.length > 50, tableCount: tables.length };
  if (request.mode === 'inventory') {
    return { ...common, mode: 'inventory', tables: tables.map((table, tableIndex) => ({
      tableIndex, headerLine: table.headerLine, separatorLine: table.separatorLine,
      columnCount: table.columns.length, rowCount: table.rows.length, endReason: table.endReason
    })), next: 'Inspect every relevant table using tableIndex and sourceHash. Follow nextOffset to null.' };
  }
  if (request.sourceHash !== inspection.sourceHash) throw new Error('SSMS export changed since inventory; inspect it again.');
  const table = tables[request.tableIndex];
  if (!table) throw new Error('Unknown tableIndex.');
  if (request.offset > table.rows.length || (request.offset === table.rows.length && table.rows.length !== 0)) throw new Error('Offset is outside table rows.');
  const response = { ...common, mode: 'table', tableIndex: request.tableIndex,
    headerLine: table.headerLine, separatorLine: table.separatorLine, columns: table.columns, rowCount: table.rows.length,
    endReason: table.endReason, offset: request.offset, rows: [] as typeof table.rows, nextOffset: null as number | null };
  for (const row of table.rows.slice(request.offset, request.offset + request.limit)) {
    response.rows.push(row);
    const next = request.offset + response.rows.length;
    response.nextOffset = next < table.rows.length ? next : null;
    if (bytes(response) > RESPONSE_BYTES) { response.rows.pop(); break; }
  }
  const next = request.offset + response.rows.length;
  response.nextOffset = next < table.rows.length ? next : null;
  if (bytes(response) > RESPONSE_BYTES || (!response.rows.length && next < table.rows.length)) {
    throw new Error('A table header or single row exceeds the response budget; inspect original file anchors.');
  }
  return response;
}
