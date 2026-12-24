import { maskSource } from './linkq-form-style.js';
import { createHash } from 'node:crypto';

export interface FormDataAccessFinding {
  key: string;
  line: number;
  api: string;
  certainty: 'explicit' | 'candidate';
  legacyKey: string;
}

// Cheap, deliberately bounded delta check inside the read-only contract gate.
// Qualified ADO.NET constructions are explicit; imported short names are
// candidates because a C# declaration/alias in another file can shadow them.
// Full binding (including aliases, invocation arguments) belongs to Roslyn.
export function formDataAccessFindings(source: string): FormDataAccessFinding[] {
  // The legacy mask handles normal/verbatim strings. Skip modern raw-string
  // source here rather than making a false positive from its literal contents.
  if (source.includes('"""')) return [{ key:'v2:raw-string-coverage', legacyKey:'raw-string-coverage',
    line:source.slice(0,source.indexOf('"""')).split('\n').length, api:'raw-string syntax requires Roslyn',certainty:'candidate' }];
  const code = maskSource(source);
  const compact = (s: string) => s.replace(/\s+/g,'');
  const imports = [...code.matchAll(/\busing\s+((?:System|Microsoft)\s*\.\s*Data\s*\.\s*SqlClient)\s*;/g)].map(m => compact(m[1]!));
  const aliases = new Map([...code.matchAll(/\busing\s+(\w+)\s*=\s*(?:global::)?((?:System|Microsoft)\s*\.\s*Data\s*\.\s*SqlClient)\s*\.\s*(SqlCommand|SqlConnection|SqlDataAdapter|SqlBulkCopy)\s*;/g)]
    .map(m=>[m[1]!,compact(m[2]!)+'.'+m[3]!]));
  const findings: FormDataAccessFinding[] = [];
  const add = (offset: number, api: string, certainty: FormDataAccessFinding['certainty']) => {
    // Contextual occurrence key, not merely API count. Preserve literal text
    // in the hash only, never in the returned evidence. A changed/moved
    // occurrence is reviewable rather than silently treated as legacy.
    const prefix = code.slice(0,offset);
    const start = Math.max(prefix.lastIndexOf(';'),prefix.lastIndexOf('{'),prefix.lastIndexOf('}'))+1;
    const end = code.indexOf(';',offset);
    const statement = source.slice(start,end<0?Math.min(source.length,offset+512):end+1).trim();
    const ownerHint = [...prefix.matchAll(/\b(\w+)\s*\([^;{}]*\)\s*\{/g)].at(-1)?.[1] ?? '';
    const context = createHash('sha256').update(ownerHint+'\0'+statement).digest('hex').slice(0,24);
    const legacyKey=certainty+':'+api;
    findings.push({ key:'v2:'+legacyKey+':'+context,legacyKey,api,certainty,line:prefix.split('\n').length });
  };
  const expression = /\bnew\s+(?:(global::)?((?:System|Microsoft)\s*\.\s*Data\s*\.\s*SqlClient)\s*\.\s*)?(\w+)\s*\(/g;
  for (const m of code.matchAll(expression)) {
    const type = m[3]!;
    if (!aliases.has(type) && !/^(?:SqlCommand|SqlConnection|SqlDataAdapter|SqlBulkCopy)$/.test(type)) continue;
    const namespace = m[2] ? compact(m[2]) : imports.length===1 ? imports[0] : undefined;
    const api = aliases.get(type) ?? (namespace ? namespace+'.'+type : type);
    // Fully-qualified text is still not binding proof (namespace/type aliases
    // can shadow it). All such hits must resolve through the semantic receipt.
    add(m.index,api,'candidate');
  }
  for (const m of code.matchAll(/\b(?:SqlCommand|SqlConnection|SqlDataAdapter|SqlBulkCopy)\s+\w+\s*=\s*new\s*\(/g))
    add(m.index,m[0].split(/\s+/)[0]!,'candidate');
  for (const m of code.matchAll(/\.\s*(?:CreateCommand|CommandText|ExecuteNonQuery|ExecuteReader|ExecuteScalar)\b/g))
    add(m.index,'ADO.NET member candidate','candidate');
  if (/\$@?"|@\$"/.test(source)) add(0,'interpolated syntax requires Roslyn','candidate');
  return findings;
}

export function introducedFormDataAccess(before: readonly string[], current: readonly FormDataAccessFinding[]) {
  // Count occurrences, not a set: an existing construction does not permit
  // another one. Moving a call or editing an existing constructor is not proof
  // of a new construction. The semantic review must examine the actual diff.
  const remaining = new Map<string, number>();
  for (const key of before) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  return current.filter(f => {
    // Old contracts keep their original count-only baseline; no recapture.
    const key = remaining.has(f.key) ? f.key : remaining.has(f.legacyKey) ? f.legacyKey
      : f.legacyKey.startsWith('candidate:') && remaining.has('explicit:'+f.api) ? 'explicit:'+f.api : f.key;
    const count = remaining.get(key) ?? 0;
    if (!count) return true;
    remaining.set(key, count - 1);
    return false;
  });
}
