import { promises as fs, type Dirent } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { getConfig } from '../../main/config.js';
import { resolvePath } from '../../main/sandbox.js';
import type {
  DatabaseFieldConsumersResult,
  DatabaseIncidentSourceEvidence,
  DatabaseSourceTraceKind,
  DatabaseSourceTraceMatch,
  DatabaseSourceTraceResult
} from './types.js';

const MAX_FILES = 6_000;
const MAX_FILE_BYTES = 1_000_000;
const MAX_TOTAL_BYTES = 48_000_000;
const MAX_MATCHES = 300;
const MAX_PREVIEW_CHARS = 360;
// Bounded file I/O overlap; ordered consumption retains the original BFS,
// limits, evidence ordering and truncation behavior.
const SOURCE_FILE_BATCH = 8;
const SOURCE_DEADLINE_MS = 30_000;

const SOURCE_EXTENSIONS = new Set(['.cs', '.vb', '.resx', '.sql', '.config', '.xml']);
const SKIP_DIRECTORIES = new Set([
  '.git', '.vs', '.idea', 'bin', 'obj', 'node_modules', 'packages', 'dist', 'out', 'coverage'
]);

interface SourceTraceTerms {
  field: string;
  table: string;
  consumers: string[];
}

export interface SourceTraceOptions { signal?: AbortSignal; deadlineMs?: number; batchSize?: number }

function scanBudget(options: SourceTraceOptions): number {
  const ms = options.deadlineMs ?? SOURCE_DEADLINE_MS;
  if (!Number.isInteger(ms) || ms < 1 || ms > SOURCE_DEADLINE_MS) throw new Error('Invalid source trace deadline.');
  return ms;
}

function bounded<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

export async function traceApplicationObjectTerms(
  sourceRoot: string,
  terms: { procedures?: string[]; table?: string | null },
  options: SourceTraceOptions = {}
): Promise<DatabaseIncidentSourceEvidence> {
  const startedAt = Date.now();
  const requestedRoot = sourceRoot.trim();
  if (!requestedRoot || requestedRoot.length > 4096) throw new Error('Source root must contain 1 to 4096 characters.');
  options.signal?.throwIfAborted();
  const budget = scanBudget(options);
  const timeout = AbortSignal.timeout(budget);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const resolved = await bounded(resolvePath(getConfig().roots, requestedRoot), signal);
  const stat = await bounded(fs.stat(resolved.real), signal);
  if (!stat.isDirectory()) throw new Error('Source root must be an approved folder.');
  const scanned = await scanSourceTraceRoot(resolved.real, resolved.virtual, {
    field: '__cos_incident_unmatched_field__',
    table: terms.table?.trim() ?? '',
    consumers: (terms.procedures ?? []).map(value => value.trim()).filter(Boolean).slice(0, 20)
  }, { ...options, deadlineMs: Math.max(1, budget - (Date.now() - startedAt)) });
  return {
    sourceRoot: resolved.virtual,
    ...scanned,
    elapsedMs: Date.now() - startedAt
  };
}

function normalizedPreview(line: string): string {
  if (/\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|connectionstring)\b/i.test(line)) return '[sensitive source line omitted]';
  const compact = line.trim().replace(/\s+/g, ' ');
  return compact.length <= MAX_PREVIEW_CHARS ? compact : `${compact.slice(0, MAX_PREVIEW_CHARS - 1)}…`;
}

function classifyLine(line: string, matchedTerm: string, terms: SourceTraceTerms, comment: boolean): { kind: DatabaseSourceTraceKind; confidence: 'high' | 'medium' | 'low' } {
  const field = terms.field.toLowerCase();
  const term = matchedTerm.toLowerCase();
  if (comment) return { kind: 'source-text-reference', confidence: 'low' };
  const literal = matchedTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const bindingEvidence = new RegExp(`(?:DataPropertyName|DisplayMember|ValueMember|DataMember)\\s*=\\s*["']${literal}["']`, 'i').test(line);
  if (term === field && bindingEvidence) return { kind: 'winforms-binding', confidence: 'high' };
  if (terms.consumers.some(value => value.toLowerCase() === term)) {
    // A literal CommandText assignment is direct configuration evidence, not proof of execution.
    const direct = new RegExp(`(?:\\bCommandText\\s*=\\s*["']${literal}["']|^\\s*EXEC(?:UTE)?\\s+(?:[\\w]+\\.)?\\[?${literal}\\]?(?![\\w@$#]))`, 'i').test(line);
    return direct ? { kind: 'sql-call', confidence: 'high' } : { kind: 'source-text-reference', confidence: 'low' };
  }
  if (new RegExp(`["']${literal}["']`, 'i').test(line)) return { kind: 'source-text-reference', confidence: 'low' };
  if (term === field) return { kind: 'field-reference', confidence: 'medium' };
  return { kind: 'table-reference', confidence: 'medium' };
}

function termsFor(flow: DatabaseFieldConsumersResult): SourceTraceTerms {
  return {
    field: flow.source.column,
    table: flow.source.table,
    consumers: flow.consumers.map(item => item.name).filter(Boolean).slice(0, 40)
  };
}

function termPriority(term: string, terms: SourceTraceTerms): number {
  if (term.toLowerCase() === terms.field.toLowerCase()) return 0;
  if (terms.consumers.some(value => value.toLowerCase() === term.toLowerCase())) return 1;
  return 2;
}

/**
 * Bounded application-source scan used by the Database Investigator.
 * `realRoot` has already passed the app's approved-root sandbox. Symlinks/junctions are skipped
 * instead of followed so the scan cannot escape that authorization after the initial resolve.
 */
export async function scanSourceTraceRoot(
  realRoot: string,
  virtualRoot: string,
  terms: SourceTraceTerms,
  options: SourceTraceOptions = {}
): Promise<{ searchedFiles: number; skippedFiles: number; matches: DatabaseSourceTraceMatch[]; truncated: boolean; limitations: string[] }> {
  const batchSize = options.batchSize ?? SOURCE_FILE_BATCH;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > SOURCE_FILE_BATCH) throw new Error('Invalid source trace batch size.');
  const deadlineMs = scanBudget(options);
  const timeout = AbortSignal.timeout(deadlineMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const deadlineAt = Date.now() + deadlineMs;
  const check = () => { signal.throwIfAborted(); if (Date.now() >= deadlineAt) throw new Error('Source trace deadline exceeded.'); };
  const queue = [realRoot];
  const matches: DatabaseSourceTraceMatch[] = [];
  let searchedFiles = 0;
  let skippedFiles = 0;
  let totalBytes = 0;
  let truncated = false;
  const candidates = [terms.field, ...terms.consumers, terms.table]
    .map(value => value.trim())
    .filter((value, index, values) => value && values.findIndex(other => other.toLowerCase() === value.toLowerCase()) === index)
    .sort((a, b) => termPriority(a, terms) - termPriority(b, terms));
  const normalizedCandidates = candidates.map(term => ({ term, lower: term.toLowerCase(), token: new RegExp(`(?<![\\p{L}\\p{N}_@$#])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_@$#])`, 'iu') }));

  try {
  while (queue.length && searchedFiles < MAX_FILES && totalBytes < MAX_TOTAL_BYTES && matches.length < MAX_MATCHES) {
    check();
    const directory = queue.shift()!;
    let entries: Dirent<string>[];
    try {
      entries = await bounded(fs.readdir(directory, { withFileTypes: true }), signal);
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    } catch {
      check();
      skippedFiles += 1;
      continue;
    }
    for (let offset = 0; offset < entries.length; offset += batchSize) {
      check();
      if (searchedFiles >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES || matches.length >= MAX_MATCHES) {
        truncated = true;
        break;
      }
      const batch = entries.slice(offset, offset + batchSize);
      // Stat and read only eligible files; reserve byte/file budgets in the
      // original order before issuing reads. At most eight files are in flight.
      const stats = await bounded(Promise.all(batch.map(async entry => {
        if (entry.isSymbolicLink() || !entry.isFile() || !SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) return null;
        return fs.stat(path.join(directory, entry.name)).catch(() => null);
      })), signal);
      let reservedFiles = searchedFiles;
      let reservedBytes = totalBytes;
      const texts = await bounded(Promise.all(batch.map((entry, i) => {
        const stat = stats[i];
        if (!stat || reservedFiles >= MAX_FILES || reservedBytes >= MAX_TOTAL_BYTES ||
            stat.size > MAX_FILE_BYTES || reservedBytes + stat.size > MAX_TOTAL_BYTES) return null;
        reservedFiles += 1;
        reservedBytes += stat.size;
        return fs.readFile(path.join(directory, entry.name), { encoding: 'utf8', signal }).catch(() => null);
      })), signal);
      for (const [i, entry] of batch.entries()) {
        if (searchedFiles >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES || matches.length >= MAX_MATCHES) {
          truncated = true;
          break;
        }
        if (entry.isSymbolicLink()) {
          skippedFiles += 1;
          continue;
        }
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (!SKIP_DIRECTORIES.has(entry.name.toLowerCase())) queue.push(fullPath);
          continue;
        }
        if (!entry.isFile() || !SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
        const stat = stats[i];
        if (!stat) {
          skippedFiles += 1;
          continue;
        }
        if (stat.size > MAX_FILE_BYTES || totalBytes + stat.size > MAX_TOTAL_BYTES) {
          skippedFiles += 1;
          if (totalBytes + stat.size > MAX_TOTAL_BYTES) truncated = true;
          continue;
        }
        searchedFiles += 1;
        totalBytes += stat.size;
        const text = texts[i];
        if (text == null) {
          skippedFiles += 1;
          continue;
        }
        if (text.includes('\u0000')) {
          skippedFiles += 1;
          continue;
        }
        const lines = text.split(/\r?\n/);
        let blockComment = false;
        const sourceHash = createHash('sha256').update(text).digest('hex');
        for (let index = 0; index < lines.length && matches.length < MAX_MATCHES; index += 1) {
          // Yield to Electron's main loop so a renderer cancellation can be received
          // even while traversing a large local source file, not only at filesystem I/O.
          if (index % 256 === 0) {
            await new Promise<void>(resolve => setImmediate(resolve));
            check();
          }
          const line = lines[index]!;
          // Conservative: comment-containing lines remain textual evidence, not an asserted call.
          const comment = blockComment || /\/\/|\/\*|--|^\s*'|^\s*REM\b/i.test(line);
          if (/\/\*/.test(line)) blockComment = true;
          if (/\*\//.test(line)) blockComment = false;
          const lower = line.toLowerCase();
          const matchedTerm = normalizedCandidates.find(candidate => lower.includes(candidate.lower) && candidate.token.test(line))?.term;
          if (!matchedTerm) continue;
          const classified = classifyLine(line, matchedTerm, terms, comment);
          const relative = path.relative(realRoot, fullPath).split(path.sep).join('/');
          matches.push({
            path: relative ? `${virtualRoot.replace(/\/$/, '')}/${relative}` : virtualRoot,
            line: index + 1,
            kind: classified.kind,
            matchedTerm,
            preview: normalizedPreview(line),
            sourceHash,
            confidence: classified.confidence
          });
        }
      }
    }
  }
  } catch (error) {
    options.signal?.throwIfAborted();
    if (!timeout.aborted && Date.now() < deadlineAt) throw error;
    truncated = true;
  }
  if (queue.length || searchedFiles >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES || matches.length >= MAX_MATCHES) truncated = true;
  const limitations = [
    'Source trace is text evidence, not a compiler/runtime call graph. Comments and ambiguous literals are low-confidence references; a direct command assignment is not proof of execution. Reflection, generated code and values assembled dynamically can be missed.',
    `The scan is bounded to ${MAX_FILES.toLocaleString('en-US')} source files, ${Math.round(MAX_TOTAL_BYTES / 1_000_000)} MB of text and ${MAX_MATCHES} returned matches.`,
    'bin, obj, package/cache folders and filesystem links are skipped.'
  ];
  if (timeout.aborted || Date.now() >= deadlineAt) limitations.push('Source scan reached its deadline; returned evidence is partial.');
  return { searchedFiles, skippedFiles, matches, truncated, limitations };
}

export async function traceApplicationSource(
  connection: string,
  database: string,
  flow: DatabaseFieldConsumersResult,
  sourceRoot: string,
  options: SourceTraceOptions = {}
): Promise<DatabaseSourceTraceResult> {
  const startedAt = Date.now();
  const requestedRoot = sourceRoot.trim();
  if (!requestedRoot || requestedRoot.length > 4096) throw new Error('Source root must contain 1 to 4096 characters.');
  options.signal?.throwIfAborted();
  const budget = scanBudget(options);
  const timeout = AbortSignal.timeout(budget);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const resolved = await bounded(resolvePath(getConfig().roots, requestedRoot), signal);
  const stat = await bounded(fs.stat(resolved.real), signal);
  if (!stat.isDirectory()) throw new Error('Source root must be an approved folder.');
  const scanned = await scanSourceTraceRoot(resolved.real, resolved.virtual, termsFor(flow), { ...options, deadlineMs: Math.max(1, budget - (Date.now() - startedAt)) });
  return {
    connection,
    database,
    source: flow.source,
    sourceRoot: resolved.virtual,
    ...scanned,
    elapsedMs: Date.now() - startedAt
  };
}
