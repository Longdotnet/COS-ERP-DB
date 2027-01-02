import type { DatabaseConnectionProfile } from '../../shared/database.js';
import { getDatabasePassword } from './credentials.js';
import { databaseAbortError, runDatabaseOperation } from './operation.js';
import { sameDatabaseCredentialScope } from './profile-credential-scope.js';
import { querySqlServer, type SqlServerConnection } from './sqlserver.js';
import { normalizeSsmsServerEndpoint } from './ssms-registered-servers.js';
import { readDatabaseSettings } from './store.js';

const MAX_DATABASES = 256;
const MAX_BYTES = 256_000;
const METADATA_TIMEOUT_MS = 20_000;
const OWNER_CHANGED = 'DATABASE_REGISTRATION_CHANGED: refresh the Registered Servers preview and choose a compatible stored SQL login.';
const CREDENTIAL_MISSING = 'DATABASE_CREDENTIAL_MISSING: the selected SQL login no longer has a stored credential.';
const CERTIFICATE_UNVERIFIED = 'DATABASE_TLS_CERTIFICATE_UNVERIFIED: SQL Server certificate could not be verified. Review the certificate or explicitly choose Trust Server Certificate if authorized.';
const TRUST_CONFIRMATION_REQUIRED = 'DATABASE_TLS_TRUST_CONFIRMATION_REQUIRED: acknowledge the certificate verification risk before trusting this server certificate.';

/** Read only the names of visible, accessible, online user databases. No USE, no elevated permissions. */
const SQL_REGISTERED_DATABASES = `
SELECT TOP (257) name AS database_name
FROM sys.databases
WHERE database_id > 4
  AND state = 0
  AND HAS_DBACCESS(name) = 1
ORDER BY name, database_id;`;

export interface RegisteredDatabaseListResult {
  ownerId: string;
  databases: string[];
  truncated: boolean;
  elapsedMs: number;
}

export interface RegisteredServerLogin {
  server: string;
  port?: number;
  instanceName?: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
  /** Confirmation of the warning for this one selected server, validated by the IPC. */
  confirmTrustServerCertificate?: boolean;
  user: string;
  password: string;
}

async function readDatabaseNames(connection: SqlServerConnection, signal: AbortSignal, startedAt: number): Promise<Omit<RegisteredDatabaseListResult, 'ownerId'>> {
  const result = await querySqlServer({ ...connection, connectionTimeoutMs: 8_000, requestTimeoutMs: 10_000 },
    SQL_REGISTERED_DATABASES, undefined, { maxRows: MAX_DATABASES + 1, maxBytes: MAX_BYTES, signal, reusePool: false });
  if (signal.aborted) throw databaseAbortError();
  // Preserve exact names, including case. The COS profile store trims leading/trailing
  // whitespace; never silently turn an unsupported name into a different database.
  const names = result.rows.map(row => row.database_name);
  const valid = names.filter((name): name is string => typeof name === 'string' && !!name &&
    name.length <= 128 && name === name.trim() && !/[\x00-\x1f\x7f]/.test(name));
  return { databases: [...new Set(valid)].slice(0, MAX_DATABASES), truncated: result.truncated || result.rows.length > MAX_DATABASES ||
    result.rowCount > result.rows.length || valid.length !== names.length, elapsedMs: Math.max(0, Date.now() - startedAt) };
}

function safeLookupError(error: unknown): never {
  // Driver errors may contain connection strings or login details. Keep them main-process only.
  if (error instanceof Error) {
    if (error.name === 'AbortError') throw databaseAbortError();
    if (error.name === 'TimeoutError') {
      const timeout = new Error('DATABASE_DEADLINE_EXCEEDED: database name lookup exceeded its time budget.');
      timeout.name = 'TimeoutError';
      throw timeout;
    }
    if (error.message === OWNER_CHANGED || error.message === CREDENTIAL_MISSING) throw error;
  }
  if (isCertificateValidationError(error)) throw new Error(CERTIFICATE_UNVERIFIED);
  throw new Error('DATABASE_REGISTRATION_METADATA_UNAVAILABLE: could not read accessible database names with the selected login. No profiles were created.');
}

function isCertificateValidationError(error: unknown): boolean {
  // mssql wraps Tedious/Node errors in originalError; Node can also use cause.
  // Match certificate errors only, not generic network/handshake/login failures.
  const codes = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID',
    'CERT_REVOKED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_OSSL_X509_CERT_VERIFY_FAILED']);
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  while (pending.length && seen.size < 8) {
    const value = pending.shift();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    const item = value as { code?: unknown; message?: unknown; originalError?: unknown; cause?: unknown };
    if ((typeof item.code === 'string' && codes.has(item.code)) || (typeof item.message === 'string' &&
      /self[- ]signed certificate|unable to verify (?:the first|leaf) certificate|unable to get local issuer certificate|certificate (?:has expired|is not yet valid|verify failed)|certificate chain was issued by an authority that is not trusted|(?:hostname|host name|ip)\s*(?:or ip)?[^\r\n]{0,80}(?:does not match|not in)\s*[^\r\n]{0,40}certificate/i.test(item.message))) return true;
    pending.push(item.originalError, item.cause);
  }
  return false;
}

async function currentOwner(expected: DatabaseConnectionProfile): Promise<DatabaseConnectionProfile> {
  const current = (await readDatabaseSettings()).connections.find(row => row.id === expected.id);
  if (!current || expected.credentialProfileId || current.credentialProfileId ||
      expected.authentication.type !== 'sql' || current.authentication.type !== 'sql' ||
      current.database !== expected.database || !sameDatabaseCredentialScope(current, expected)) {
    throw new Error(OWNER_CHANGED);
  }
  return current;
}

/** Only called after the IPC has checked an explicit, sender-bound registration and selected owner.
 * The owner's existing configured database is the connection context; metadata visibility is
 * governed by that SQL login. This is not a permission grant or a complete server inventory.
 */
export function listRegisteredServerDatabases(expectedOwner: DatabaseConnectionProfile, options: { signal?: AbortSignal } = {}): Promise<RegisteredDatabaseListResult> {
  const startedAt = Date.now();
  return runDatabaseOperation({ signal: options.signal, timeoutMs: METADATA_TIMEOUT_MS }, async signal => {
    try {
      const selected = await currentOwner(expectedOwner);
      const password = await getDatabasePassword(selected);
      if (password === null) throw new Error(CREDENTIAL_MISSING);
      // A concurrent edit may have happened during credential resolution. Recheck before SQL.
      const owner = await currentOwner(selected);
      if (signal.aborted) throw databaseAbortError();
      if (owner.authentication.type !== 'sql') throw new Error(OWNER_CHANGED);
      const result = await readDatabaseNames({
        server: owner.server,
        database: owner.database,
        ...(owner.port === undefined ? {} : { port: owner.port }),
        ...(owner.instanceName === undefined ? {} : { instanceName: owner.instanceName }),
        encrypt: owner.encrypt,
        trustServerCertificate: owner.trustServerCertificate,
        authentication: { type: 'sql', user: owner.authentication.user, password }
      }, signal, startedAt);
      await currentOwner(owner);
      if (signal.aborted) throw databaseAbortError();
      return { ownerId: owner.id, ...result, elapsedMs: Math.max(0, Date.now() - startedAt) };
    } catch (error) { return safeLookupError(error); }
  });
}

/** The IPC must bind the explicit user's new SQL login to an exact preview registration
 * and retain it only in short-lived memory until confirmation. No profile or secret is saved here.
 * Omit the database so the SQL login's configured default is used; never guess master.
 */
export function listRegisteredServerDatabasesWithLogin(login: RegisteredServerLogin, options: { signal?: AbortSignal } = {}): Promise<Omit<RegisteredDatabaseListResult, 'ownerId'>> {
  const startedAt = Date.now();
  return runDatabaseOperation({ signal: options.signal, timeoutMs: METADATA_TIMEOUT_MS }, async signal => {
    const endpoint = normalizeSsmsServerEndpoint(login.server);
    if (!endpoint || endpoint.server !== login.server || endpoint.port !== undefined || endpoint.instanceName ||
      (login.port !== undefined && (!Number.isInteger(login.port) || login.port < 1 || login.port > 65_535 || !!login.instanceName)) ||
      (login.instanceName !== undefined && !/^[\w$-]{1,128}$/.test(login.instanceName)) ||
      !login.user || login.user !== login.user.trim() || login.user.length > 256 || /[\x00-\x1f\x7f]/.test(login.user) ||
      typeof login.password !== 'string' || !login.password || login.password.length > 500 ||
      login.encrypt !== true || typeof login.trustServerCertificate !== 'boolean') {
      throw new Error('DATABASE_REGISTRATION_LOGIN_INVALID: enter the selected server SQL login and explicit security settings.');
    }
    if (login.trustServerCertificate && login.confirmTrustServerCertificate !== true) throw new Error(TRUST_CONFIRMATION_REQUIRED);
    if (signal.aborted) throw databaseAbortError();
    try {
      return await readDatabaseNames({ server: login.server,
        ...(login.port === undefined ? {} : { port: login.port }),
        ...(login.instanceName === undefined ? {} : { instanceName: login.instanceName }),
        encrypt: login.encrypt, trustServerCertificate: login.trustServerCertificate,
        authentication: { type: 'sql', user: login.user, password: login.password }
      }, signal, startedAt);
    } catch (error) { return safeLookupError(error); }
  });
}
