export const MAX_DATABASE_SQL_CHARS = 32_000;
export class DatabaseServiceError extends Error {}

/**
 * Replaces quoted strings/identifiers and comments with spaces while preserving statement
 * punctuation. The read-only validator only trusts tokens that remain visible after this pass.
 */
function sqlCodeOnly(sql: string): string {
  let output = '';
  let index = 0;
  while (index < sql.length) {
    const ch = sql[index]!;
    const next = sql[index + 1];

    if (ch === "'") {
      output += ' ';
      index += 1;
      let closed = false;
      while (index < sql.length) {
        if (sql[index] === "'" && sql[index + 1] === "'") {
          output += '  ';
          index += 2;
          continue;
        }
        if (sql[index] === "'") {
          output += ' ';
          index += 1;
          closed = true;
          break;
        }
        output += sql[index] === '\n' ? '\n' : ' ';
        index += 1;
      }
      if (!closed) throw new DatabaseServiceError('SQL could not be verified as read-only because a string literal is not closed.');
      continue;
    }

    if (ch === '[') {
      output += ' ';
      index += 1;
      let closed = false;
      while (index < sql.length) {
        if (sql[index] === ']' && sql[index + 1] === ']') {
          output += '  ';
          index += 2;
          continue;
        }
        if (sql[index] === ']') {
          output += ' ';
          index += 1;
          closed = true;
          break;
        }
        output += sql[index] === '\n' ? '\n' : ' ';
        index += 1;
      }
      if (!closed) throw new DatabaseServiceError('SQL could not be verified as read-only because a bracketed identifier is not closed.');
      continue;
    }

    if (ch === '"') {
      output += ' ';
      index += 1;
      let closed = false;
      while (index < sql.length) {
        if (sql[index] === '"' && sql[index + 1] === '"') {
          output += '  ';
          index += 2;
          continue;
        }
        if (sql[index] === '"') {
          output += ' ';
          index += 1;
          closed = true;
          break;
        }
        output += sql[index] === '\n' ? '\n' : ' ';
        index += 1;
      }
      if (!closed) throw new DatabaseServiceError('SQL could not be verified as read-only because a quoted identifier is not closed.');
      continue;
    }

    if (ch === '-' && next === '-') {
      output += '  ';
      index += 2;
      while (index < sql.length && sql[index] !== '\n') {
        output += ' ';
        index += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      output += '  ';
      index += 2;
      let depth = 1;
      while (index < sql.length && depth > 0) {
        if (sql[index] === '/' && sql[index + 1] === '*') {
          output += '  ';
          index += 2;
          depth += 1;
          continue;
        }
        if (sql[index] === '*' && sql[index + 1] === '/') {
          output += '  ';
          index += 2;
          depth -= 1;
          continue;
        }
        output += sql[index] === '\n' ? '\n' : ' ';
        index += 1;
      }
      if (depth !== 0) throw new DatabaseServiceError('SQL could not be verified as read-only because a block comment is not closed.');
      continue;
    }

    output += ch;
    index += 1;
  }
  return output;
}

const BLOCKED_SQL_TOKENS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'DROP',
  'ALTER',
  'CREATE',
  'TRUNCATE',
  'EXEC',
  'EXECUTE',
  'GRANT',
  'REVOKE',
  'DENY',
  'BACKUP',
  'RESTORE',
  'DBCC',
  'INTO',
  'WAITFOR',
  'USE',
  'DECLARE',
  'SET'
]);

/**
 * SELECT is not synonymous with side-effect free on SQL Server. These constructs can reach
 * outside the configured database or deliberately acquire locks that interfere with writers.
 * Keep this gate conservative in Read-only mode; Full access is only a stored future policy at
 * this stage and does not bypass the model-facing query tool.
 */
const BLOCKED_READ_ONLY_EXTERNAL_TOKENS = new Set([
  'OPENROWSET',
  'OPENDATASOURCE',
  'OPENQUERY'
]);

const BLOCKED_READ_ONLY_LOCK_TOKENS = new Set([
  'HOLDLOCK',
  'PAGLOCK',
  'READCOMMITTEDLOCK',
  'REPEATABLEREAD',
  'ROWLOCK',
  'SERIALIZABLE',
  'TABLOCK',
  'TABLOCKX',
  'UPDLOCK',
  'XLOCK'
]);

/** Conservative V0 gate: if the statement cannot be proven to be one SELECT/CTE query, refuse it. */
export function assertReadOnlySql(sql: string): string {
  const command = sql.trim();
  if (command === '') throw new DatabaseServiceError('SQL must not be blank.');
  if (command.length > MAX_DATABASE_SQL_CHARS) {
    throw new DatabaseServiceError(`SQL is too long. Maximum length is ${MAX_DATABASE_SQL_CHARS} characters.`);
  }

  const code = sqlCodeOnly(command);
  const semicolons = [...code.matchAll(/;/g)].map((match) => match.index ?? -1);
  if (semicolons.length > 1 || (semicolons.length === 1 && code.slice(semicolons[0]! + 1).trim() !== '')) {
    throw new DatabaseServiceError('Only one read-only SQL statement is allowed per database call.');
  }

  const statement = semicolons.length === 1 ? code.slice(0, semicolons[0]) : code;
  const tokens = [...statement.matchAll(/[A-Za-z_][A-Za-z0-9_$#@]*/g)].map((match) => match[0]!.toUpperCase());
  if (tokens.length === 0 || (tokens[0] !== 'SELECT' && tokens[0] !== 'WITH')) {
    throw new DatabaseServiceError('Only read-only SELECT queries are allowed.');
  }
  const blocked = tokens.find((token) => BLOCKED_SQL_TOKENS.has(token));
  if (blocked) {
    throw new DatabaseServiceError(
      blocked === 'INTO' ? 'SELECT INTO is not allowed.' : `SQL keyword ${blocked} is not allowed by the read-only database tool.`
    );
  }
  if (/\bNEXT\s+VALUE\s+FOR\b/i.test(statement)) {
    throw new DatabaseServiceError('NEXT VALUE FOR is not allowed in read-only mode because it advances a SQL Server sequence.');
  }
  const external = tokens.find((token) => BLOCKED_READ_ONLY_EXTERNAL_TOKENS.has(token));
  if (external) {
    throw new DatabaseServiceError(`External data access ${external} is not allowed in read-only mode.`);
  }
  const lock = tokens.find((token) => BLOCKED_READ_ONLY_LOCK_TOKENS.has(token));
  if (lock) {
    throw new DatabaseServiceError(`SQL locking hint ${lock} is not allowed in read-only mode.`);
  }
  // SQL Server's client batch separator is not part of T-SQL, but refusing it here gives a
  // deterministic single-statement answer before the driver sees a copied SSMS script.
  if (tokens.includes('GO')) throw new DatabaseServiceError('SQL batch separator GO is not allowed.');
  return command;
}

