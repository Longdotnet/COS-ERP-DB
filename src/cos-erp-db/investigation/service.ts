import { runDatabaseOperation, databaseOperationSignal, type DatabaseOperationOptions } from '../../main/database/operation.js';
import { randomUUID } from 'node:crypto';
import type {
  DatabaseColumnProfileRequest,
  DatabaseColumnProfileResult,
  DatabaseColumnSearchResult,
  DatabaseDataTimelineRequest,
  DatabaseDataTimelineResult,
  DatabaseFieldConsumerRequest,
  DatabaseFieldConsumersResult,
  DatabaseDeploymentCompareResult,
  DatabaseDeploymentFingerprint,
  DatabaseHealthGateResult,
  DatabaseIncidentHistoryResult,
  DatabaseIncidentCauseTraceRequest,
  DatabaseIncidentCauseTraceResult,
  DatabaseIncidentSnapshot,
  DatabaseJobsResult,
  DatabaseLivePerformanceResult,
  DatabaseDeadlockHistoryResult,
  DatabaseQueryStoreRequest,
  DatabaseQueryStoreResult,
  DatabaseSchemaCompareRequest,
  DatabaseSchemaCompareResult,
  DatabaseServerIncidentHistoryResult,
  DatabaseSourceTraceRequest,
  DatabaseSourceTraceResult,
  DatabaseTableScaleProfileRequest,
  DatabaseTableScaleProfileResult
} from './types.js';
import { resolveSqlServerProfile } from '../../main/database/profiles.js';
import { readSqlServerGrowthDiagnostics } from '../../main/database/growth-diagnostics.js';
import {
  compareSqlServerSchemas,
  profileSqlServerColumn,
  readSqlServerDeadlocks,
  readSqlServerFieldConsumers,
  readSqlServerJobs,
  readSqlServerDiagnosticHistory,
  readSqlServerLivePerformance,
  readSqlServerQueryStore,
  profileSqlServerTableScale,
  searchSqlServerColumns
} from './sqlserver-investigator.js';
import { traceApplicationSource } from './source-trace.js';
import { traceApplicationObjectTerms } from './source-trace.js';
import { extractIncidentCauseCandidates } from './incident-cause.js';
import { readDatabaseHealthGate } from './health-gate.js';
import { readDatabaseDeploymentFingerprint } from './deployment-fingerprint.js';
import { readDatabaseDataTimeline } from './data-timeline.js';
import {
  deleteDatabaseIncidentSnapshot,
  clearDatabaseIncidentHistory,
  readDatabaseIncidentHistory,
  saveDatabaseIncidentSnapshot
} from './incident-history.js';

async function resolved(connectionId?: string) {
  try {
    return await resolveSqlServerProfile(connectionId);
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error));
  }
}

function redact(error: unknown, password: string): Error {
  let message = error instanceof Error ? error.message : String(error);
  if (password) message = message.split(password).join('[redacted]');
  return new Error(message);
}

async function executeColumnSearchCore(connectionId: string, search: string): Promise<DatabaseColumnSearchResult> {
  const profile = await resolved(connectionId);
  try {
    return await searchSqlServerColumns(profile.id, profile.connection, search);
  } catch (error) {
    throw redact(error, profile.connection.authentication.password ?? '');
  }
}

async function executeColumnProfileCore(request: DatabaseColumnProfileRequest): Promise<DatabaseColumnProfileResult> {
  const profile = await resolved(request.connection);
  try {
    return await profileSqlServerColumn(profile.id, profile.connection, request.objectId, request.column);
  } catch (error) {
    throw redact(error, profile.connection.authentication.password ?? '');
  }
}

async function executeTableScaleProfileCore(request: DatabaseTableScaleProfileRequest): Promise<DatabaseTableScaleProfileResult> {
  const profile = await resolved(request.connection);
  try {
    return await profileSqlServerTableScale(profile.id, profile.connection, request.objectId);
  } catch (error) {
    throw redact(error, profile.connection.authentication.password ?? '');
  }
}

async function executeFieldConsumersCore(request: DatabaseFieldConsumerRequest): Promise<DatabaseFieldConsumersResult> {
  const profile = await resolved(request.connection);
  try {
    return await readSqlServerFieldConsumers(profile.id, profile.connection, request.objectId, request.column);
  } catch (error) {
    throw redact(error, profile.connection.authentication.password ?? '');
  }
}

async function executeLivePerformanceCore(connectionId: string): Promise<DatabaseLivePerformanceResult> {
  const profile = await resolved(connectionId);
  try {
    return await readSqlServerLivePerformance(profile.id, profile.connection);
  } catch (error) {
    throw redact(error, profile.connection.authentication.password ?? '');
  }
}

async function executeQueryStoreCore(request: DatabaseQueryStoreRequest): Promise<DatabaseQueryStoreResult> {
  const profile = await resolved(request.connection);
  try {
    return await readSqlServerQueryStore(profile.id, profile.connection, { hours: request.hours, sort: request.sort });
  } catch (error) {
    throw redact(error, profile.connection.authentication.password ?? '');
  }
}

async function executeDeadlocksCore(connectionId: string): Promise<DatabaseDeadlockHistoryResult> {
  const profile = await resolved(connectionId);
  try {
    return await readSqlServerDeadlocks(profile.id, profile.connection);
  } catch (error) {
    throw redact(error, profile.connection.authentication.password ?? '');
  }
}

async function executeSourceTraceCore(request: DatabaseSourceTraceRequest): Promise<DatabaseSourceTraceResult> {
  const profile = await resolved(request.connection);
  try {
    const flow = await readSqlServerFieldConsumers(profile.id, profile.connection, request.objectId, request.column);
    return await traceApplicationSource(profile.id, profile.connection.database ?? '', flow, request.sourceRoot, { signal: databaseOperationSignal() });
  } catch (error) {
    throw redact(error, profile.connection.authentication.password ?? '');
  }
}

async function executeIncidentCauseTraceCore(request: DatabaseIncidentCauseTraceRequest): Promise<DatabaseIncidentCauseTraceResult> {
  const startedAt = Date.now();
  const profile = await resolved(request.connection);
  const sql = request.sql.slice(0, 8_000);
  const candidates = extractIncidentCauseCandidates(sql);
  const limitations: string[] = [];
  let confirmedField: DatabaseColumnProfileResult['column'] | null = null;
  let consumers: DatabaseFieldConsumersResult['consumers'] = [];
  let source: DatabaseIncidentCauseTraceResult['source'] = null;

  try {
    const columnCandidates = candidates.filter(candidate => candidate.kind === 'column').slice(0, 6);
    for (const candidate of columnCandidates) {
      const search = await searchSqlServerColumns(profile.id, profile.connection, candidate.name);
      const matches = search.matches.filter(match =>
        match.column.toLowerCase() === candidate.name.toLowerCase()
        && (!candidate.table || match.table.toLowerCase() === candidate.table.toLowerCase())
        && (!candidate.schema || match.schema.toLowerCase() === candidate.schema.toLowerCase()));
      const exact = candidate.schema
        ? matches[0]
        : matches.length === 1
          ? matches[0]
          : undefined;
      if (!candidate.schema && matches.length > 1) {
        limitations.push(`Column ${candidate.name} matched multiple schemas for ${candidate.table ?? 'the detected table'}; no field was auto-selected.`);
      }
      if (!exact) continue;
      confirmedField = exact;
      const flow = await readSqlServerFieldConsumers(profile.id, profile.connection, exact.objectId, exact.column);
      consumers = flow.consumers;
      const traced = await traceApplicationSource(profile.id, profile.connection.database ?? '', flow, request.sourceRoot, { signal: databaseOperationSignal() });
      source = {
        sourceRoot: traced.sourceRoot,
        searchedFiles: traced.searchedFiles,
        skippedFiles: traced.skippedFiles,
        matches: traced.matches,
        truncated: traced.truncated,
        limitations: traced.limitations,
        elapsedMs: traced.elapsedMs
      };
      limitations.push(...flow.limitations);
      break;
    }

    if (!source) {
      const procedure = candidates.find(candidate => candidate.kind === 'procedure');
      const table = candidates.find(candidate => candidate.kind === 'table');
      if (procedure || table) {
        source = await traceApplicationObjectTerms(request.sourceRoot, {
          procedures: procedure
            ? [procedure.name, ...(procedure.schema ? [`${procedure.schema}.${procedure.name}`] : [])]
            : [],
          table: table?.name ?? null
        }, { signal: databaseOperationSignal() });
      }
    }
  } catch (error) {
    throw redact(error, profile.connection.authentication.password ?? '');
  }

  if (!candidates.length) limitations.push('No reliable stored procedure, table or explicit DML column could be extracted from this SQL text.');
  else if (!confirmedField && candidates.some(candidate => candidate.kind === 'column')) {
    limitations.push('Explicit SQL columns were found but could not be confirmed against the selected database metadata.');
  }
  if (!source) limitations.push('Source trace was not run because the statement did not contain a reliable object or confirmed field candidate.');

  return {
    connection: profile.id,
    database: profile.connection.database ?? '',
    candidates,
    confirmedField,
    consumers,
    source,
    limitations: [...new Set(limitations)],
    elapsedMs: Date.now() - startedAt
  };
}

async function executeJobsCore(connectionId: string): Promise<DatabaseJobsResult> {
  const profile = await resolved(connectionId);
  try {
    return await readSqlServerJobs(profile.id, profile.connection);
  } catch (error) {
    throw redact(error, profile.connection.authentication.password ?? '');
  }
}

async function executeServerIncidentHistoryCore(connectionId?: string): Promise<DatabaseServerIncidentHistoryResult> {
  const profile = await resolved(connectionId);
  try {
    return await readSqlServerDiagnosticHistory(profile.id, profile.connection);
  } catch (error) {
    throw redact(error, profile.connection.authentication.password ?? '');
  }
}

async function executeSchemaCompareCore(request: DatabaseSchemaCompareRequest): Promise<DatabaseSchemaCompareResult> {
  if (request.baselineConnection.toLowerCase() === request.currentConnection.toLowerCase()) {
    throw new Error('Baseline and Current must be different database connections.');
  }
  const [baseline, current] = await Promise.all([
    resolved(request.baselineConnection),
    resolved(request.currentConnection)
  ]);
  try {
    return await compareSqlServerSchemas(
      baseline.id,
      baseline.connection,
      current.id,
      current.connection
    );
  } catch (error) {
    throw redact(redact(error, baseline.connection.authentication.password ?? ''), current.connection.authentication.password ?? '');
  }
}

async function executeHealthGateCore(connectionId?: string): Promise<DatabaseHealthGateResult> {
  const profile = await resolved(connectionId);
  try {
    return await readDatabaseHealthGate(profile.id, profile.connection);
  } catch (error) {
    throw redact(error, profile.connection.authentication.password ?? '');
  }
}

async function executeDeploymentFingerprintCore(connectionId?: string): Promise<DatabaseDeploymentFingerprint> {
  const profile = await resolved(connectionId);
  try {
    return await readDatabaseDeploymentFingerprint(profile.id, profile.connection);
  } catch (error) {
    throw redact(error, profile.connection.authentication.password ?? '');
  }
}

async function executeDeploymentCompareCore(request: DatabaseSchemaCompareRequest): Promise<DatabaseDeploymentCompareResult> {
  if (request.baselineConnection.toLowerCase() === request.currentConnection.toLowerCase()) {
    throw new Error('Baseline and Current must be different database connections.');
  }
  const [baseline, current] = await Promise.all([
    resolved(request.baselineConnection),
    resolved(request.currentConnection)
  ]);
  try {
    const [baselineFingerprint, currentFingerprint, schema] = await Promise.all([
      readDatabaseDeploymentFingerprint(baseline.id, baseline.connection),
      readDatabaseDeploymentFingerprint(current.id, current.connection),
      compareSqlServerSchemas(baseline.id, baseline.connection, current.id, current.connection)
    ]);
    const comparable = baselineFingerprint.complete && currentFingerprint.complete;
    return {
      baseline: baselineFingerprint,
      current: currentFingerprint,
      exactFingerprintMatch: comparable && baselineFingerprint.fingerprint && currentFingerprint.fingerprint
        ? baselineFingerprint.fingerprint === currentFingerprint.fingerprint
        : null,
      schemaHashMatch: comparable && baselineFingerprint.schemaHash && currentFingerprint.schemaHash
        ? baselineFingerprint.schemaHash === currentFingerprint.schemaHash
        : null,
      moduleHashMatch: baselineFingerprint.moduleHash && currentFingerprint.moduleHash
        ? baselineFingerprint.moduleHash === currentFingerprint.moduleHash
        : null,
      configurationHashMatch: baselineFingerprint.configurationHash && currentFingerprint.configurationHash
        ? baselineFingerprint.configurationHash === currentFingerprint.configurationHash
        : null,
      schema,
      limitations: [
        ...baselineFingerprint.limitations.map(item => 'Baseline: ' + item),
        ...currentFingerprint.limitations.map(item => 'Current: ' + item),
        ...schema.limitations
      ]
    };
  } catch (error) {
    throw redact(redact(error, baseline.connection.authentication.password ?? ''), current.connection.authentication.password ?? '');
  }
}

async function executeDataTimelineCore(request: DatabaseDataTimelineRequest): Promise<DatabaseDataTimelineResult> {
  const profile = await resolved(request.connection);
  try {
    return await readDatabaseDataTimeline(
      profile.id,
      profile.connection,
      request.objectId,
      request.subject,
      request.limit
    );
  } catch (error) {
    throw redact(error, profile.connection.authentication.password ?? '');
  }
}

async function diagnoseIncidentCore(connectionId?: string): Promise<DatabaseIncidentSnapshot> {
  const profile = await resolved(connectionId);
  const capturedAt = new Date().toISOString();
  const [growthSettled, performanceSettled, jobsSettled] = await Promise.allSettled([
    readSqlServerGrowthDiagnostics(profile.connection),
    readSqlServerLivePerformance(profile.id, profile.connection),
    readSqlServerJobs(profile.id, profile.connection)
  ]);
  const limitations: string[] = [];
  const growth = growthSettled.status === 'fulfilled' ? growthSettled.value : null;
  const performance = performanceSettled.status === 'fulfilled' ? performanceSettled.value : null;
  const jobs = jobsSettled.status === 'fulfilled' ? jobsSettled.value : null;
  if (!growth) limitations.push(`Storage/log diagnostics failed: ${growthSettled.status === 'rejected' ? (growthSettled.reason instanceof Error ? growthSettled.reason.message : String(growthSettled.reason)) : 'unknown error'}`);
  if (!performance) limitations.push(`Live performance capture failed: ${performanceSettled.status === 'rejected' ? (performanceSettled.reason instanceof Error ? performanceSettled.reason.message : String(performanceSettled.reason)) : 'unknown error'}`);
  if (!jobs) limitations.push(`SQL Agent capture failed: ${jobsSettled.status === 'rejected' ? (jobsSettled.reason instanceof Error ? jobsSettled.reason.message : String(jobsSettled.reason)) : 'unknown error'}`);
  limitations.push(...(growth?.limitations ?? []), ...(performance?.limitations ?? []), ...(jobs?.limitations ?? []));
  const snapshot: DatabaseIncidentSnapshot = {
    id: randomUUID(),
    connection: profile.id,
    database: profile.connection.database ?? '',
    capturedAt,
    savedAt: null,
    summary: {
      totalMb: growth?.summary.totalMb ?? null,
      dataUsedMb: growth?.summary.dataUsedMb ?? null,
      logUsedPercent: growth?.summary.logUsedPercent ?? null,
      activeRequestCount: performance?.activeRequestCount ?? 0,
      blockedRequestCount: performance?.incidentSessions.filter(session => (session.reasonMask & 1) !== 0).length ?? 0,
      failedJobCount: jobs?.available ? jobs.failedJobCount : null
    },
    requests: (performance?.incidentSessions ?? []).slice(0, 80),
    jobs: (jobs?.jobs ?? []).slice(0, 200),
    findings: (growth?.findings ?? []).map(finding => ({ severity: finding.severity, title: finding.title, detail: finding.detail })),
    limitations: [...new Set(limitations)].map(item => {
      const password = profile.connection.authentication.password ?? '';
      return password ? item.split(password).join('[redacted]') : item;
    })
  };
  return snapshot;
}

async function diagnoseIncidentForWatchCore(connectionId: string): Promise<DatabaseIncidentSnapshot> {
  const profile = await resolved(connectionId);
  let performance: DatabaseLivePerformanceResult;
  try {
    performance = await readSqlServerLivePerformance(profile.id, profile.connection);
  } catch (error) {
    throw redact(error, profile.connection.authentication.password ?? '');
  }

  const hasIncident = performance.incidentSessions.some(session => session.reasonMask !== 0);
  if (!hasIncident) {
    return {
      id: randomUUID(),
      connection: profile.id,
      database: profile.connection.database ?? '',
      capturedAt: performance.capturedAt,
      savedAt: null,
      summary: {
        totalMb: null,
        dataUsedMb: null,
        logUsedPercent: null,
        activeRequestCount: performance.activeRequestCount,
        blockedRequestCount: performance.incidentSessions.filter(session => (session.reasonMask & 1) !== 0).length,
        failedJobCount: null
      },
      requests: performance.incidentSessions.slice(0, 80),
      jobs: [],
      findings: [],
      limitations: performance.limitations
    };
  }

  const [growthSettled, jobsSettled] = await Promise.allSettled([
    readSqlServerGrowthDiagnostics(profile.connection),
    readSqlServerJobs(profile.id, profile.connection)
  ]);
  const growth = growthSettled.status === 'fulfilled' ? growthSettled.value : null;
  const jobs = jobsSettled.status === 'fulfilled' ? jobsSettled.value : null;
  const limitations = [
    ...performance.limitations,
    ...(growth?.limitations ?? []),
    ...(jobs?.limitations ?? [])
  ];
  if (!growth && growthSettled.status === 'rejected') {
    limitations.push(`Storage/log diagnostics failed: ${growthSettled.reason instanceof Error ? growthSettled.reason.message : String(growthSettled.reason)}`);
  }
  if (!jobs && jobsSettled.status === 'rejected') {
    limitations.push(`SQL Agent capture failed: ${jobsSettled.reason instanceof Error ? jobsSettled.reason.message : String(jobsSettled.reason)}`);
  }

  const password = profile.connection.authentication.password ?? '';
  return {
    id: randomUUID(),
    connection: profile.id,
    database: profile.connection.database ?? '',
    capturedAt: performance.capturedAt,
    savedAt: null,
    summary: {
      totalMb: growth?.summary.totalMb ?? null,
      dataUsedMb: growth?.summary.dataUsedMb ?? null,
      logUsedPercent: growth?.summary.logUsedPercent ?? null,
      activeRequestCount: performance.activeRequestCount,
      blockedRequestCount: performance.incidentSessions.filter(session => (session.reasonMask & 1) !== 0).length,
      failedJobCount: jobs?.available ? jobs.failedJobCount : null
    },
    requests: performance.incidentSessions.slice(0, 80),
    jobs: (jobs?.jobs ?? []).slice(0, 200),
    findings: (growth?.findings ?? []).map(finding => ({ severity: finding.severity, title: finding.title, detail: finding.detail })),
    limitations: [...new Set(limitations)].map(item => password ? item.split(password).join('[redacted]') : item)
  };
}

async function captureIncidentCore(connectionId: string): Promise<DatabaseIncidentHistoryResult> {
  const snapshot=await diagnoseIncidentCore(connectionId); databaseOperationSignal()?.throwIfAborted(); return saveDatabaseIncidentSnapshot(snapshot);
}

export function readIncidentHistory(connectionId: string): Promise<DatabaseIncidentHistoryResult> {
  return readDatabaseIncidentHistory(connectionId);
}

export function deleteIncident(connectionId: string, snapshotId: string): Promise<DatabaseIncidentHistoryResult> {
  return deleteDatabaseIncidentSnapshot(connectionId, snapshotId);
}

export function clearIncidentHistory(connectionId: string): Promise<DatabaseIncidentHistoryResult> {
  return clearDatabaseIncidentHistory(connectionId);
}


export function executeColumnSearch(connectionId: string, search: string, options: DatabaseOperationOptions = {}): Promise<DatabaseColumnSearchResult> {
  return runDatabaseOperation(options, () => executeColumnSearchCore(connectionId, search));
}

export function executeColumnProfile(request: DatabaseColumnProfileRequest, options: DatabaseOperationOptions = {}): Promise<DatabaseColumnProfileResult> {
  return runDatabaseOperation(options, () => executeColumnProfileCore(request));
}

export function executeTableScaleProfile(request: DatabaseTableScaleProfileRequest, options: DatabaseOperationOptions = {}): Promise<DatabaseTableScaleProfileResult> {
  return runDatabaseOperation(options, () => executeTableScaleProfileCore(request));
}

export function executeFieldConsumers(request: DatabaseFieldConsumerRequest, options: DatabaseOperationOptions = {}): Promise<DatabaseFieldConsumersResult> {
  return runDatabaseOperation(options, () => executeFieldConsumersCore(request));
}

export function executeLivePerformance(connectionId: string, options: DatabaseOperationOptions = {}): Promise<DatabaseLivePerformanceResult> {
  return runDatabaseOperation(options, () => executeLivePerformanceCore(connectionId));
}

export function executeQueryStore(request: DatabaseQueryStoreRequest, options: DatabaseOperationOptions = {}): Promise<DatabaseQueryStoreResult> {
  return runDatabaseOperation(options, () => executeQueryStoreCore(request));
}

export function executeDeadlocks(connectionId: string, options: DatabaseOperationOptions = {}): Promise<DatabaseDeadlockHistoryResult> {
  return runDatabaseOperation(options, () => executeDeadlocksCore(connectionId));
}

export function executeSourceTrace(request: DatabaseSourceTraceRequest, options: DatabaseOperationOptions = {}): Promise<DatabaseSourceTraceResult> {
  return runDatabaseOperation(options, () => executeSourceTraceCore(request));
}

export function executeIncidentCauseTrace(request: DatabaseIncidentCauseTraceRequest, options: DatabaseOperationOptions = {}): Promise<DatabaseIncidentCauseTraceResult> {
  return runDatabaseOperation(options, () => executeIncidentCauseTraceCore(request));
}

export function executeJobs(connectionId: string, options: DatabaseOperationOptions = {}): Promise<DatabaseJobsResult> {
  return runDatabaseOperation(options, () => executeJobsCore(connectionId));
}

export function executeServerIncidentHistory(connectionId?: string, options: DatabaseOperationOptions = {}): Promise<DatabaseServerIncidentHistoryResult> {
  return runDatabaseOperation(options, () => executeServerIncidentHistoryCore(connectionId));
}

export function executeSchemaCompare(request: DatabaseSchemaCompareRequest, options: DatabaseOperationOptions = {}): Promise<DatabaseSchemaCompareResult> {
  return runDatabaseOperation(options, () => executeSchemaCompareCore(request));
}

export function executeHealthGate(connectionId?: string, options: DatabaseOperationOptions = {}): Promise<DatabaseHealthGateResult> {
  return runDatabaseOperation(options, () => executeHealthGateCore(connectionId));
}

export function executeDeploymentFingerprint(connectionId?: string, options: DatabaseOperationOptions = {}): Promise<DatabaseDeploymentFingerprint> {
  return runDatabaseOperation(options, () => executeDeploymentFingerprintCore(connectionId));
}

export function executeDeploymentCompare(request: DatabaseSchemaCompareRequest, options: DatabaseOperationOptions = {}): Promise<DatabaseDeploymentCompareResult> {
  return runDatabaseOperation(options, () => executeDeploymentCompareCore(request));
}

export function executeDataTimeline(request: DatabaseDataTimelineRequest, options: DatabaseOperationOptions = {}): Promise<DatabaseDataTimelineResult> {
  return runDatabaseOperation(options, () => executeDataTimelineCore(request));
}

export function diagnoseIncident(connectionId?: string, options: DatabaseOperationOptions = {}): Promise<DatabaseIncidentSnapshot> {
  return runDatabaseOperation(options, () => diagnoseIncidentCore(connectionId));
}

export function diagnoseIncidentForWatch(connectionId: string, options: DatabaseOperationOptions = {}): Promise<DatabaseIncidentSnapshot> {
  return runDatabaseOperation(options, () => diagnoseIncidentForWatchCore(connectionId));
}

export function captureIncident(connectionId: string, options: DatabaseOperationOptions = {}): Promise<DatabaseIncidentHistoryResult> {
  return runDatabaseOperation(options, () => captureIncidentCore(connectionId));
}
