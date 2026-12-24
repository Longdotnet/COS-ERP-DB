/** Static native-style check for LinkQ SQL scripts. Existing named constraints
 * may be preserved with bound source or live evidence for the same table/name/type. This is
 * not a T-SQL parser or a substitute for syntax/business/runtime validation. */
export interface NamedSqlConstraint {
  schema: string;
  table: string;
  name: string;
  type: 'PK' | 'D';
  line: number;
}

const tokenPattern = /\s+|'(?:''|[^'])*'|\[(?:\]\]|[^\]])*\]|"(?:""|[^"])*"|[\p{L}_#@][\p{L}\p{N}_$#@]*|./suy;
function identifier(token: string | undefined): string | null {
  if (!token) return null;
  if (token.startsWith('[')) return token.slice(1, -1).replaceAll(']]', ']');
  if (token.startsWith('"')) return token.slice(1, -1).replaceAll('""', '"');
  return /^[\p{L}_#@][\p{L}\p{N}_$#@]*$/u.test(token) ? token : null;
}

export function namedSqlConstraints(sql: string): NamedSqlConstraint[] {
  function* scan() {
    const pattern = new RegExp(tokenPattern.source, tokenPattern.flags);
    let offset = 0, line = 1;
    const advance = (end: number) => {
      for (; offset < end; offset++) if (sql[offset] === '\n') line++;
    };
    while (offset < sql.length) {
      if (sql.startsWith('--', offset)) {
        const end = sql.indexOf('\n', offset);
        advance(end < 0 ? sql.length : end);
        continue;
      }
      if (sql.startsWith('/*', offset)) {
        let end = offset + 2, depth = 1;
        while (end < sql.length && depth) {
          if (sql.startsWith('/*', end)) { depth++; end += 2; }
          else if (sql.startsWith('*/', end)) { depth--; end += 2; }
          else end++;
        }
        advance(end);
        continue;
      }
      pattern.lastIndex = offset;
      const match = pattern.exec(sql);
      if (!match) { advance(offset + 1); continue; }
      const end = pattern.lastIndex;
      if (!/^\s/u.test(match[0])) yield { value: match[0], line };
      advance(end);
    }
  }
  const result: NamedSqlConstraint[] = [];
  const stream = scan();
  const tokens: Array<{ value: string; line: number }> = [];
  const value = (i: number) => tokens[i]?.value;
  const word = (i: number) => value(i)?.toUpperCase();
  let schema = '', table = '', inTable = false;
  let next = stream.next();
  while (!next.done || tokens.length) {
    while (tokens.length < 6 && !next.done) {
      tokens.push(next.value);
      next = stream.next();
    }
    const i = 0;
    if (word(i) === 'CREATE' || word(i) === 'ALTER') {
      schema = ''; table = ''; inTable = false;
      if (word(i + 1) === 'TABLE') {
        inTable = true;
        const first = identifier(value(i + 2));
        if (first && value(i + 3) === '.') {
          schema = first;
          table = identifier(value(i + 4)) ?? '';
          // Database-qualified names must not be assumed to be local evidence.
          if (value(i + 5) === '.') { schema = ''; table = ''; }
        } else if (first) { schema = 'dbo'; table = first; }
      }
    } else if (value(i) === ';' || word(i) === 'GO') {
      schema = ''; table = ''; inTable = false;
    }
    if (inTable && !table.startsWith('#') && word(i) === 'CONSTRAINT') {
      const name = identifier(value(i + 1));
      const type = word(i + 2) === 'DEFAULT' ? 'D'
        : word(i + 2) === 'PRIMARY' && word(i + 3) === 'KEY' ? 'PK' : null;
      if (name && type) result.push({ schema, table, name, type, line: tokens[i]!.line });
    }
    if (result.length > 128) throw new Error('Too many named PK/DEFAULT declarations for a bounded native-style review.');
    tokens.shift();
  }
  return result;
}

export function sqlConstraintKey(schema: string, table: string, name: string, type: string): string {
  return JSON.stringify([schema, table, name, type].map(value => value.toUpperCase()));
}

export function sqlText(bytes: Uint8Array): string {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  const sql = new TextDecoder(encoding).decode(bytes);
  if (sql.includes('\u0000')) throw new Error('Unsupported SQL source encoding');
  return sql;
}
