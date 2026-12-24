// Deterministic, read-only extraction of SSMS "Results to Text" tables.
// This does not run SQL or establish the correctness of the export.
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_TABLES = 64;
const MAX_ROWS = 10000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

function spansFor(line) {
  if (!/^ *-{2,}(?: +-{2,})* *$/.test(line)) return null;
  return [...line.matchAll(/-+/g)].map(m => ({ start: m.index, end: m.index + m[0].length }));
}

function cellsFor(line, spans) {
  let previous = 0;
  for (const span of spans) {
    if (/[^ ]/.test(line.slice(previous, span.start))) return null;
    previous = span.end;
  }
  if (/[^ ]/.test(line.slice(previous)) || line.length < spans.at(-1).start + 1) return null;
  return spans.map(span => line.slice(span.start, span.end).trim());
}

export function inspectSsmsText(text) {
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw new Error('Input exceeds bounded text budget');
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const tables = [];
  const ambiguous = [];
  let rowsTotal = 0;
  for (let i = 1; i < lines.length; i++) {
    const spans = spansFor(lines[i]);
    if (!spans) continue;
    const columns = cellsFor(lines[i - 1], spans);
    if (!columns || columns.some(s => !s) || spans.length > 128) {
      ambiguous.push(i + 1);
      continue;
    }
    if (tables.length >= MAX_TABLES) throw new Error('Table limit exceeded; inspect a smaller explicit export');
    const table = { headerLine: i, separatorLine: i + 1, columns, rows: [], endReason: 'eof' };
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (!line.trim()) { table.endReason = 'blank-line'; i = j; break; }
      // A new header, an SSMS row count, or a message is not a data row.
      if (spansFor(lines[j + 1] ?? '') || /^\s*\(\d+ rows? affected\)\s*$/i.test(line) || /^Completion time:/i.test(line)) {
        table.endReason = 'next-header-or-status'; i = j - 1; break;
      }
      const cells = cellsFor(line, spans);
      if (!cells) {
        table.endReason = 'ambiguous-line'; ambiguous.push(j + 1); i = j - 1; break;
      }
      if (++rowsTotal > MAX_ROWS) throw new Error('Row limit exceeded; inspect a smaller explicit export');
      table.rows.push({ line: j + 1, cells });
      i = j;
    }
    tables.push(table);
  }
  if (!tables.length) throw new Error('No supported fixed-width tables found; inspect original export');
  const result = {
    format: 'ssms-fixed-width-text', totalLines: lines.length, tables, rowsTotal, ambiguousLines: ambiguous,
    limitations: [
      'Cells are strings: no numeric rounding, coercion, NULL interpretation or inference of missing values.',
      'SSMS column truncation, whitespace-only rows, multiline cells, display-width differences and omitted export rows cannot be reconstructed. Review original line anchors and messages.',
      'An empty table is an observed empty export section, not proof of query correctness or complete execution.',
      'This extracts text only; verify SQL, DB identity, scope, warnings and business conclusions independently.'
    ]
  };
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_OUTPUT_BYTES) throw new Error('Output exceeds bounded result budget');
  return result;
}

export async function inspectSsmsFile(file) {
  const handle = await open(file, 'r');
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > MAX_BYTES) throw new Error('Expected a bounded regular text file');
    const buffer = Buffer.alloc(before.size);
    for (let offset = 0; offset < buffer.length;) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw new Error('File changed during read');
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error('File changed during read');
    const encoding = buffer[0] === 255 && buffer[1] === 254 ? 'utf-16le'
      : buffer[0] === 254 && buffer[1] === 255 ? 'utf-16be' : 'utf-8';
    const text = new TextDecoder(encoding, { fatal: true }).decode(buffer);
    return { sourceHash: createHash('sha256').update(buffer).digest('hex'), ...inspectSsmsText(text) };
  } finally { await handle.close(); }
}
