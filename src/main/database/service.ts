import { runDatabaseOperation } from './operation.js';
import {
  querySqlServer,
  testSqlServerConnection,
  type SqlServerConnection,
  type SqlServerQueryOptions,
  type SqlServerQueryResult
} from './sqlserver.js';
import { resolveSqlServerProfile, type ResolvedSqlServerProfile } from './profiles.js';
import { searchSqlServerObjects } from './metadata.js';
import type {
  DatabaseAccessMode,
  DatabaseGrowthCapture,
  DatabaseGrowthCompareRequest,
  DatabaseGrowthCompareSource,
  DatabaseGrowthComparisonResult,
  DatabaseGrowthDiagnosticsResult,
  DatabaseGrowthSnapshot,
  DatabaseObjectDetailRequest,
  DatabaseObjectDetailsResult,
  DatabaseObjectSearchInput,
  DatabaseObjectSearchResult,
  DatabaseObjectType,
  DatabaseTablePageRequest,
  DatabaseTablePageResult,
  DatabaseTableCellUpdateRequest,
  DatabaseTableCellUpdateResult,
  DatabaseWorkspaceContext
} from '../../shared/database.js';
import { readSqlServerTablePage } from './table-data.js';
import { updateSqlServerTableCell } from './table-write.js';
import { readSqlServerObjectDetails } from './object-details.js';
import { readSqlServerGrowthDiagnostics } from './growth-diagnostics.js';
import { readSqlServerGrowthCapture } from './growth-capture.js';
import { compareDatabaseGrowthCaptures } from './growth-compare.js';
import { readDatabaseGrowthSnapshot } from './growth-history.js';
import { getDatabaseWorkspaceContext } from './workspace-context.js';
import { readDatabaseSettings } from './store.js';

import { assertReadOnlySql, DatabaseServiceError } from './read-only-sql.js';
export { assertReadOnlySql, DatabaseServiceError, MAX_DATABASE_SQL_CHARS } from './read-only-sql.js';
export const MAX_DATABASE_ROWS = 200;
export const MAX_DATABASE_RESULT_BYTES = 1_000_000;
export const MAX_DATABASE_CONCURRENT_QUERIES = 4;

export type DatabaseActionInput =
  | { action: 'test'; connection?: string }
  | { action: 'list_connections' }
  | { action: 'workspace_context' }
  | { action: 'growth_diagnostics'; connection?: string }
  | { action: 'query'; connection?: string; sql: string }
  | { action: 'search_objects'; connection?: string; search?: string; types?: DatabaseObjectType[]; limit?: number; cursor?: string }
  | ({ action: 'table_page' } & DatabaseTablePageRequest)
  | ({ action: 'object_details' } & DatabaseObjectDetailRequest);

export interface DatabaseQueryOutput {
  action: 'query';
  connection: string;
  database: string;
  columns: SqlServerQueryResult['columns'];
  rows: Record<string, unknown>[];
  rowCount: number;
  elapsedMs: number;
  truncated: boolean;
}

export interface DatabaseTestOutput {
  action: 'test';
  connection: string;
  database: string;
  ok: true;
  elapsedMs: number;
}

export interface DatabaseObjectSearchOutput extends DatabaseObjectSearchResult {
  action: 'search_objects';
  connection: string;
  database: string;
}

export interface DatabaseTablePageOutput extends DatabaseTablePageResult {
  action: 'table_page';
  connection: string;
  database: string;
}

export interface DatabaseObjectDetailsOutput extends DatabaseObjectDetailsResult {
  action: 'object_details';
  connection: string;
  database: string;
}

export interface DatabaseGrowthDiagnosticsOutput extends DatabaseGrowthDiagnosticsResult {
  action: 'growth_diagnostics';
  connection: string;
}

export interface DatabaseWorkspaceContextOutput {
  action: 'workspace_context';
  context: DatabaseWorkspaceContext | null;
}

export interface DatabaseConnectionSummary {
  id: string;
  name: string;
  database: string;
  accessMode: DatabaseAccessMode;
  isDefault: boolean;
}

export interface DatabaseConnectionsOutput {
  action: 'list_connections';
  defaultConnectionId?: string;
  connections: DatabaseConnectionSummary[];
}

export type DatabaseActionOutput = DatabaseQueryOutput | DatabaseTestOutput | DatabaseObjectSearchOutput | DatabaseTablePageOutput | DatabaseObjectDetailsOutput | DatabaseGrowthDiagnosticsOutput | DatabaseWorkspaceContextOutput | DatabaseConnectionsOutput;

interface DatabaseRuntime {
  resolve(requestedId?: string): Promise<ResolvedSqlServerProfile>;
  listConnections(): Promise<{ defaultConnectionId?: string; connections: DatabaseConnectionSummary[] }>;
  query(connection: SqlServerConnection, sql: string, options?: SqlServerQueryOptions): Promise<SqlServerQueryResult>;
  searchObjects(connection: SqlServerConnection, input: DatabaseObjectSearchInput, options?: { signal?: AbortSignal }): Promise<DatabaseObjectSearchResult>;
  tablePage(connection: SqlServerConnection, input: Omit<DatabaseTablePageRequest, 'connection'>, options?: { signal?: AbortSignal }): Promise<DatabaseTablePageResult>;
  tableCellUpdate(connection: SqlServerConnection, input: Omit<DatabaseTableCellUpdateRequest, 'connection'>, options?: { signal?: AbortSignal }): Promise<DatabaseTableCellUpdateResult>;
  objectDetails(connection: SqlServerConnection, objectId: number, section: DatabaseObjectDetailRequest['section'], options?: { signal?: AbortSignal }): Promise<DatabaseObjectDetailsResult>;
  growthDiagnostics(connection: SqlServerConnection, options?: { signal?: AbortSignal }): Promise<DatabaseGrowthDiagnosticsResult>;
  workspaceContext(): DatabaseWorkspaceContext | null;
  test(connection: SqlServerConnection, options?: {signal?: AbortSignal}): Promise<{ elapsedMs: number }>;
}

const DEFAULT_RUNTIME: DatabaseRuntime = {
  resolve: (requestedId) => resolveSqlServerProfile(requestedId),
  listConnections: async () => {
    const settings = await readDatabaseSettings();
    return {
      ...(settings.defaultConnectionId ? { defaultConnectionId: settings.defaultConnectionId } : {}),
      connections: settings.connections.map(profile => ({
        id: profile.id,
        name: profile.name,
        database: profile.database,
        accessMode: profile.accessMode,
        isDefault: profile.id.toLowerCase() === settings.defaultConnectionId?.toLowerCase()
      }))
    };
  },
  query: (connection, sql, options) => querySqlServer(connection, sql, undefined, options),
  searchObjects: (connection, input, options) => searchSqlServerObjects(connection, input, options),
  tablePage: (connection, input, options) => readSqlServerTablePage(connection, input, options),
  tableCellUpdate: (connection, input, options) => updateSqlServerTableCell(connection, input, options),
  objectDetails: (connection, objectId, section, options) => readSqlServerObjectDetails(connection, objectId, section, options),
  growthDiagnostics: (connection, options) => readSqlServerGrowthDiagnostics(connection, options),
  workspaceContext: () => getDatabaseWorkspaceContext(),
  test: (connection, options) => testSqlServerConnection(connection, undefined, options)
};

interface QueryWaiter {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface QueryGate {
  active: number;
  queue: QueryWaiter[];
}

const queryGates = new Map<string, QueryGate>();

function cancelledError(): DatabaseServiceError {
  return new DatabaseServiceError('Database query was cancelled.');
}

function releaseQuerySlot(key: string, gate: QueryGate): void {
  gate.active = Math.max(0, gate.active - 1);
  while (gate.queue.length > 0 && gate.active < MAX_DATABASE_CONCURRENT_QUERIES) {
    const waiter = gate.queue.shift()!;
    waiter.signal?.removeEventListener('abort', waiter.onAbort!);
    if (waiter.signal?.aborted) {
      waiter.reject(cancelledError());
      continue;
    }
    gate.active += 1;
    waiter.resolve(() => releaseQuerySlot(key, gate));
  }
  if (gate.active === 0 && gate.queue.length === 0) queryGates.delete(key);
}

function acquireQuerySlot(key: string, signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) return Promise.reject(cancelledError());
  const gate = queryGates.get(key) ?? { active: 0, queue: [] };
  queryGates.set(key, gate);
  if (gate.active < MAX_DATABASE_CONCURRENT_QUERIES) {
    gate.active += 1;
    return Promise.resolve(() => releaseQuerySlot(key, gate));
  }
  if(gate.queue.length>=16)return Promise.reject(new DatabaseServiceError('DATABASE_BUSY: too many queued requests.'));
  return new Promise((resolve, reject) => {
    const waiter: QueryWaiter = { resolve, reject, signal };
    if (signal) {
      waiter.onAbort = () => {
        const index = gate.queue.indexOf(waiter);
        if (index >= 0) gate.queue.splice(index, 1);
        signal.removeEventListener('abort', waiter.onAbort!);
        reject(cancelledError());
        if (gate.active === 0 && gate.queue.length === 0) queryGates.delete(key);
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    }
    gate.queue.push(waiter);
  });
}


function jsonSafe(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value ?? null;
  }
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return value.toString('base64');
  if (depth >= 8) return String(value);
  if (Array.isArray(value)) return value.map((entry) => jsonSafe(entry, depth + 1));
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) result[key] = jsonSafe(entry, depth + 1);
    return result;
  }
  return String(value);
}

function boundedRows(rows: readonly Record<string, unknown>[]): { rows: Record<string, unknown>[]; truncated: boolean } {
  const kept: Record<string, unknown>[] = [];
  let bytes = 2; // []
  for (const row of rows) {
    if (kept.length >= MAX_DATABASE_ROWS) return { rows: kept, truncated: true };
    const safe = jsonSafe(row) as Record<string, unknown>;
    const encoded = JSON.stringify(safe);
    const cost = Buffer.byteLength(encoded, 'utf8') + (kept.length === 0 ? 0 : 1);
    if (bytes + cost > MAX_DATABASE_RESULT_BYTES) return { rows: kept, truncated: true };
    kept.push(safe);
    bytes += cost;
  }
  return { rows: kept, truncated: false };
}

function redactError(error: unknown, password: string): DatabaseServiceError {
  let message = error instanceof Error ? error.message : String(error);
  if (password) message = message.split(password).join('[redacted]');
  return new DatabaseServiceError(message);
}

async function executeDatabaseActionCore(
  input: DatabaseActionInput,
  runtime: DatabaseRuntime = DEFAULT_RUNTIME,
  options: { signal?: AbortSignal } = {}
): Promise<DatabaseActionOutput> {
  // Reject unsafe SQL before profile selection or credential lookup. A malformed/mutating
  // request must never cause even a secret-store read, much less reach the provider.
  const verifiedSql = input.action === 'query' ? assertReadOnlySql(input.sql) : null;
  if (input.action === 'list_connections') {
    return { action: 'list_connections', ...(await runtime.listConnections()) };
  }
  if (input.action === 'workspace_context') {
    return { action: 'workspace_context', context: runtime.workspaceContext() };
  }
  let profile: ResolvedSqlServerProfile;
  try {
    profile = await runtime.resolve(input.connection);
  } catch (error) {
    throw new DatabaseServiceError(error instanceof Error ? error.message : String(error));
  }
  const connection = profile.connection;
  const password = connection.authentication.password ?? '';
  const database = connection.database ?? '';

  try {
    if (input.action === 'test') {
      const result = await runtime.test(connection, options);
      return {
        action: 'test',
        connection: profile.id,
        database,
        ok: true,
        elapsedMs: result.elapsedMs
      };
    }

    if (input.action === 'search_objects') {
      const release = await acquireQuerySlot(profile.id, options.signal);
      try {
        const result = await runtime.searchObjects(connection, input, options);
        return {
          action: 'search_objects',
          connection: profile.id,
          database,
          ...result
        };
      } finally {
        release();
      }
    }

    if (input.action === 'table_page') {
      const release = await acquireQuerySlot(profile.id, options.signal);
      try {
        const { connection: _connection, action: _action, ...request } = input;
        const result = await runtime.tablePage(connection, request, options);
        return {
          action: 'table_page',
          connection: profile.id,
          database,
          ...result
        };
      } finally {
        release();
      }
    }

    if (input.action === 'object_details') {
      const release = await acquireQuerySlot(profile.id, options.signal);
      try {
        const result = await runtime.objectDetails(connection, input.objectId, input.section, options);
        return {
          action: 'object_details',
          connection: profile.id,
          database,
          ...result
        };
      } finally {
        release();
      }
    }

    if (input.action === 'growth_diagnostics') {
      const release = await acquireQuerySlot(profile.id, options.signal);
      try {
        const result = await runtime.growthDiagnostics(connection, options);
        return {
          action: 'growth_diagnostics',
          connection: profile.id,
          ...result
        };
      } finally {
        release();
      }
    }

    const release = await acquireQuerySlot(profile.id, options.signal);
    let result: SqlServerQueryResult;
    try {
      result = await runtime.query(connection, verifiedSql!, {
        maxRows: MAX_DATABASE_ROWS,
        maxBytes: MAX_DATABASE_RESULT_BYTES,
        ...(options.signal ? { signal: options.signal } : {})
      });
    } finally {
      release();
    }
    const bounded = boundedRows(result.rows);
    return {
      action: 'query',
      connection: profile.id,
      database,
      columns: result.columns,
      rows: bounded.rows,
      rowCount: bounded.rows.length,
      elapsedMs: result.elapsedMs,
      truncated: result.truncated || bounded.truncated
    };
  } catch (error) {
    if (error instanceof DatabaseServiceError) throw error;
    throw redactError(error, password);
  }
}

export function executeDatabaseAction(input:DatabaseActionInput,runtime:DatabaseRuntime=DEFAULT_RUNTIME,options:{signal?:AbortSignal}={}):Promise<DatabaseActionOutput>{
 return runDatabaseOperation(options,signal=>executeDatabaseActionCore(input,runtime,{signal}));
}

/** Local renderer-only structured mutation. This is intentionally not part of DatabaseActionInput/MCP. */
export async function executeDatabaseTableCellUpdate(
  input: DatabaseTableCellUpdateRequest,
  runtime: DatabaseRuntime = DEFAULT_RUNTIME,
  options: { signal?: AbortSignal } = {}
): Promise<DatabaseTableCellUpdateResult> {
  let profile: ResolvedSqlServerProfile;
  try {
    profile = await runtime.resolve(input.connection);
  } catch (error) {
    throw new DatabaseServiceError(error instanceof Error ? error.message : String(error));
  }
  if (profile.accessMode !== 'full-access') {
    throw new DatabaseServiceError(`DATABASE_READ_ONLY: connection "${profile.id}" does not allow writes.`);
  }
  const password = profile.connection.authentication.password ?? '';
  const release = await acquireQuerySlot(profile.id, options.signal);
  try {
    const { connection: _connection, ...request } = input;
    return await runtime.tableCellUpdate(profile.connection, request, options);
  } catch (error) {
    if (error instanceof DatabaseServiceError) throw error;
    throw redactError(error, password);
  } finally {
    release();
  }
}

/** Renderer-owned full growth capture. Kept out of DatabaseActionInput so the MCP surface stays small. */
export async function executeDatabaseGrowthCapture(
  connectionId: string,
  runtime: DatabaseRuntime = DEFAULT_RUNTIME,
  options: { signal?: AbortSignal } = {}
): Promise<{ connection: string; capture: DatabaseGrowthCapture }> {
  let profile: ResolvedSqlServerProfile;
  try {
    profile = await runtime.resolve(connectionId);
  } catch (error) {
    throw new DatabaseServiceError(error instanceof Error ? error.message : String(error));
  }
  const password = profile.connection.authentication.password ?? '';
  const release = await acquireQuerySlot(profile.id, options.signal);
  try {
    const capture = runtime === DEFAULT_RUNTIME
      ? await readSqlServerGrowthCapture(profile.connection, options)
      : await readSqlServerGrowthCapture(profile.connection, options, (connection, sql, queryOptions) => runtime.query(connection, sql, queryOptions));
    return { connection: profile.id, capture };
  } catch (error) {
    if (error instanceof DatabaseServiceError) throw error;
    throw redactError(error, password);
  } finally {
    release();
  }
}

function snapshotAsGrowthCapture(snapshot: DatabaseGrowthSnapshot): DatabaseGrowthCapture {
  const legacy = snapshot.captureVersion !== 2 || !snapshot.tables;
  const schemaUnavailable = !snapshot.tableFingerprints;
  return {
    captureVersion: 2,
    database: snapshot.database,
    capturedAt: snapshot.capturedAt,
    summary: snapshot.summary,
    files: snapshot.files ?? [],
    tables: snapshot.tables ?? snapshot.largestTables ?? [],
    tablesTruncated: Boolean(snapshot.tablesTruncated || legacy || snapshot.summary.tableCount !== (snapshot.tables ?? snapshot.largestTables ?? []).length),
    tableFingerprints: snapshot.tableFingerprints ?? [],
    schemaTruncated: Boolean(snapshot.schemaTruncated || schemaUnavailable || snapshot.summary.tableCount !== (snapshot.tableFingerprints ?? []).length),
    limitations: [
      ...(snapshot.limitations ?? []),
      ...(legacy ? ['This legacy snapshot contains only a bounded table list and no complete database-file capture. Table attribution and file-level comparison are incomplete.'] : []),
      ...(schemaUnavailable ? ['This snapshot predates column/index schema fingerprints. Schema drift is unavailable for this source.'] : [])
    ]
  };
}

async function resolveGrowthCompareSource(
  source: DatabaseGrowthCompareSource,
  runtime: DatabaseRuntime,
  options: { signal?: AbortSignal }
): Promise<{ connection: string; capture: DatabaseGrowthCapture; source: 'live' | 'snapshot'; snapshotId?: string }> {
  if (source.type === 'live') {
    const live = await executeDatabaseGrowthCapture(source.connection, runtime, options);
    return { ...live, source: 'live' };
  }
  const snapshot = await readDatabaseGrowthSnapshot(source.connection, source.snapshotId);
  return {
    connection: source.connection,
    capture: snapshotAsGrowthCapture(snapshot),
    source: 'snapshot',
    snapshotId: snapshot.id
  };
}

/** Live/saved-source comparison. Full attribution is computed in main before renderer truncation. */
export async function executeDatabaseGrowthComparison(
  request: DatabaseGrowthCompareRequest,
  runtime: DatabaseRuntime = DEFAULT_RUNTIME,
  options: { signal?: AbortSignal } = {}
): Promise<DatabaseGrowthComparisonResult> {
  const [baseline, current] = await Promise.all([
    resolveGrowthCompareSource(request.baseline, runtime, options),
    resolveGrowthCompareSource(request.current, runtime, options)
  ]);
  return compareDatabaseGrowthCaptures(
    baseline.connection,
    baseline.capture,
    current.connection,
    current.capture,
    {
      ...(request.baselineAsOf ? { baselineAsOf: request.baselineAsOf } : {}),
      baselineSource: baseline.source,
      ...(baseline.snapshotId ? { baselineSnapshotId: baseline.snapshotId } : {}),
      currentSource: current.source,
      ...(current.snapshotId ? { currentSnapshotId: current.snapshotId } : {})
    }
  );
}

export type { DatabaseRuntime };
