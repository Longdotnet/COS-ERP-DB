import type { Root } from '../../shared/types.js';
import { promises as fs } from 'node:fs';
import { isContained, resolvePath } from '../../main/sandbox.js';
import { readKnowledgeScope } from '../knowledge/store.js';
import { knowledgeSha256 } from '../knowledge/evidence.js';
import type { KnowledgeEvidence } from '../knowledge/contracts/knowledge.js';
import { designerText, maskSource } from './linkq-form-style.js';

// These are search vocabulary, not an API catalog. Only declarations found in
// the owning project's current indexed source are returned as candidates.
const capabilities = [
  { topic: /lookup|tra cuu|chon danh muc|autocomplete|autofilter|f3|f2/, names: ['AutoFilter', 'AutoFilterForGrid', 'UseAutoFilter', 'dgvTextBoxColumn'] },
  { topic: /phan quyen|permission|acl/, names: ['CheckPermission'] },
  { topic: /copy|sao chep|copydatarow|gan du lieu/, names: ['CopyDataRow'] },
  { topic: /so chung tu|sinh so|numbering|tinh so ct|tinhsoct/, names: ['TinhSoCt'] },
  { topic: /grid|luoi|buildgridview|metadata/, names: ['BuildGridView', 'dgvControl', 'SetEditableTrue'] },
  { topic: /sql|data access|du lieu|stored procedure|datatool|sqlexec|save|luu/, names: ['DataTool', 'SQLExec'] }
];

function normalize(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/đ/g, 'd');
}

export function requestedNativeSymbols(query: string, explicit: readonly string[] = []): string[] {
  const normalized = normalize(query);
  return [...new Set([...explicit.map(s => s.split('.').at(-1)!), ...capabilities.flatMap(c => c.topic.test(normalized)
    || c.names.some(n => normalized.includes(n.toLowerCase())) ? c.names : [])])].slice(0, 20);
}

// Deliberately narrow: detect explicit private static method declarations,
// excluding calls, comments, strings, instance lifecycle and event handlers.
// This is a lexical scope check; overloads and complex signatures need review.
export function privateStaticMethods(source: string): string[] {
  const code = maskSource(source);
  return [...code.matchAll(/\b(?:private\s+static|static\s+private)\s+(?:(?:async|unsafe|new)\s+)*[\w.<>\[\],?]+\s+(\w+)\s*(?:<[^;{}()]+>)?\s*\(/gm)]
    .map(m => m[1]!);
}

export function undeclaredNativeHelpers(before: readonly string[], after: readonly string[], declared: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const name of before) counts.set(name, (counts.get(name) ?? 0) + 1);
  const allowed = new Map<string,number>();
  for (const symbol of declared) {
    const name=symbol.trim().split('.').at(-1)!;
    allowed.set(name,(allowed.get(name)??0)+1);
  }
  return after.filter(name => {
    const count = counts.get(name) ?? 0;
    if (count) { counts.set(name, count - 1); return false; }
    const permits=allowed.get(name)??0;
    if (permits) { allowed.set(name,permits-1); return false; }
    return true;
  });
}

// Instance declarations include legitimate event handlers; require review,
// never conclude that an instance method is unnecessary from its name alone.
export function privateInstanceMethods(source:string):string[]{
  return [...maskSource(source).matchAll(/\bprivate\s+(?:(?:async|unsafe|new)\s+)*(?!static\b)[\w.<>\[\],?]+\s+(\w+)\s*(?:<[^;{}()]+>)?\s*\(/g)].map(m=>m[1]!);
}

export function nativeDeclarationCandidates(source: string, symbols: readonly string[]) {
  const names = new Set(symbols);
  const code = maskSource(source);
  const raw = source.split(/\r?\n/);
  return code.split(/\r?\n/).flatMap((line, index) => {
    const m = /^\s*(?:public|protected|internal)\s+(?:(?:static|virtual|override|sealed|abstract|partial|new|async|unsafe)\s+)*(?:class\s+(\w+)\b|[\w.<>\[\],?]+\s+(\w+)\s*(?:<[^;{}()]+>)?\s*\()/.exec(line);
    const property = /^\s*(?:public|protected|internal)\s+(?:(?:static|virtual|override|sealed|abstract|new)\s+)*[\w.<>\[\],?]+\s+(\w+)\s*(?:\{|=>|$)/.exec(line);
    const symbol = m?.[1] ?? m?.[2] ?? property?.[1];
    return symbol && names.has(symbol) ? [{ symbol, line: index + 1, declaration: raw[index]!.trim().slice(0, 300) }] : [];
  });
}

function candidateFiles(evidence: readonly KnowledgeEvidence[], symbols: readonly string[], workspaceVirtual: string) {
  const files = new Map<string, KnowledgeEvidence[]>();
  const prefix = workspaceVirtual.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase() + '/';
  for (const e of evidence) {
    const file = e.locator.path;
    if (e.kind !== 'source' || !file || !file.replace(/\\/g, '/').toLowerCase().startsWith(prefix)
      || !/\.cs$/i.test(file) || /\.(?:designer|generated|g)\.cs$/i.test(file)) continue;
    // Avoid interpreting arbitrary feature method names as Core APIs: use
    // library/framework paths or files named for the searched owning type.
    if (!/(?:^|[\\/])(?:libraries|library|core|framework|systems)(?:[\\/.]|$)/i.test(file)
      && !/(?:^|[\\/])(?:Common|DataTool|SQLExec|AutoFilter|AutoFilterForGrid|dgvControl)\.cs$/i.test(file)) continue;
    if (!symbols.some(name => e.content.includes(name))) continue;
    const entries = files.get(file) ?? [];
    entries.push(e);
    files.set(file, entries);
  }
  // Prefer actual owning-type files and chunks containing a declaration over
  // ordinary references. The complete original source is verified below.
  const score = ([file, entries]: [string, KnowledgeEvidence[]]) =>
    (/(?:^|[\\/])(?:Common|DataTool|SQLExec|AutoFilter|AutoFilterForGrid|dgvControl)\.cs$/i.test(file) ? 100 : 0)
    + entries.filter(e => nativeDeclarationCandidates(e.content, symbols).length).length;
  return [...files].map(entry => ({ entry, score: score(entry) }))
    .sort((a, b) => b.score - a.score || a.entry[0].localeCompare(b.entry[0])).map(x => x.entry);
}

export async function discoverNativeReuse(scope: string, query: string, roots: readonly Root[],
  workspace: { virtual: string; real: string }, explicit: readonly string[] = []) {
  const symbols = requestedNativeSymbols(query, explicit);
  const files = symbols.length ? candidateFiles((await readKnowledgeScope(scope)).evidence, symbols, workspace.virtual) : [];
  const candidates: Array<ReturnType<typeof nativeDeclarationCandidates>[number] & {
    evidenceId: string; contentHash: string; sourceHash: string; path: string
  }> = [];
  let staleFiles = 0;
  const maxFiles = 40;
  for (const [filename, entries] of files.slice(0, maxFiles)) {
    try {
      const file = await resolvePath(roots, filename);
      if (!isContained(workspace.real, file.real)) { staleFiles++; continue; }
      const handle = await fs.open(file.real, 'r');
      let bytes: Buffer;
      try {
        const before = await handle.stat();
        if (!before.isFile() || before.size > 2 * 1024 * 1024) { staleFiles++; continue; }
        bytes = await handle.readFile();
        const after = await handle.stat();
        if (bytes.length !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) { staleFiles++; continue; }
      } finally { await handle.close(); }
      const hash = knowledgeSha256(bytes);
      if (!entries.every(e => e.sourceHash === hash)) { staleFiles++; continue; }
      for (const declaration of nativeDeclarationCandidates(designerText(bytes), symbols)) {
        const evidence = entries.find(e => (e.locator.lineStart ?? 1) <= declaration.line
          && (e.locator.lineEnd ?? 0) >= declaration.line && e.content.includes(declaration.symbol));
        if (evidence) candidates.push({ ...declaration, evidenceId: evidence.id, contentHash: evidence.contentHash, sourceHash: hash, path: file.virtual });
      }
    } catch { staleFiles++; }
  }
  const verified = symbols.flatMap(symbol => candidates.filter(c => c.symbol === symbol).slice(0, 3));
  return { symbols, candidates: verified, unresolved: symbols.filter(s => !verified.some(c => c.symbol === s)),
    coverage: { matchedFiles: files.length, inspectedFiles: Math.min(files.length, maxFiles), staleFiles, truncated: files.length > maxFiles },
    limitations: 'Bounded declaration search in the current project index; not a compiler, complete API inventory, accessibility or suitability proof. Read signatures, bodies and actual callers before reuse. Unresolved is not evidence of absence.' };
}
