import type { SqlServerConnection } from '../../main/database/sqlserver.js';
import {
  GROWTH_DATA_CRITICAL_PERCENT,
  GROWTH_DATA_WARNING_PERCENT,
  GROWTH_LOG_CRITICAL_PERCENT,
  GROWTH_LOG_WARNING_PERCENT,
  readSqlServerGrowthDiagnostics
} from '../../main/database/growth-diagnostics.js';
import {
  readSqlServerDeadlocks,
  readSqlServerDiagnosticHistory,
  readSqlServerJobs,
  readSqlServerLivePerformance,
  readSqlServerQueryStore
} from './sqlserver-investigator.js';
import type { DatabaseHealthCheck, DatabaseHealthGateResult } from './types.js';

function settledError(result: PromiseSettledResult<unknown>): string {
  if (result.status !== 'rejected') return '';
  return result.reason instanceof Error ? result.reason.message : String(result.reason);
}

function overallStatus(checks: readonly DatabaseHealthCheck[]): DatabaseHealthGateResult['status'] {
  if (checks.some(check => check.status === 'critical')) return 'critical';
  if (checks.some(check => check.status === 'attention' || check.status === 'unavailable')) return 'attention';
  return 'healthy';
}

export async function readDatabaseHealthGate(
  connectionId: string,
  connection: SqlServerConnection
): Promise<DatabaseHealthGateResult> {
  const startedAt = Date.now();
  const capturedAt = new Date().toISOString();
  const [queryStore, live, deadlocks, jobs, growth, serverHistory] = await Promise.allSettled([
    readSqlServerQueryStore(connectionId, connection, { hours: 1, sort: 'reads' }),
    readSqlServerLivePerformance(connectionId, connection),
    readSqlServerDeadlocks(connectionId, connection),
    readSqlServerJobs(connectionId, connection),
    readSqlServerGrowthDiagnostics(connection),
    readSqlServerDiagnosticHistory(connectionId, connection)
  ]);
  const checks: DatabaseHealthCheck[] = [];
  const limitations: string[] = [];

  if (queryStore.status === 'fulfilled') {
    const value = queryStore.value;
    const healthy = value.available && value.actualState === 'READ_WRITE';
    const storage = value.currentStorageMb !== null && value.maxStorageMb !== null
      ? 'storage=' + value.currentStorageMb.toFixed(1) + '/' + value.maxStorageMb.toFixed(1) + ' MB'
      : null;
    checks.push({
      id: 'query-store',
      status: healthy ? 'ok' : 'attention',
      summary: healthy ? 'Query Store is capturing history.' : 'Query Store historical capture needs attention.',
      detail: [
        'actual=' + (value.actualState ?? 'unknown'),
        'desired=' + (value.desiredState ?? 'unknown'),
        'readonlyReason=' + (value.readonlyReason ?? 'n/a'),
        storage
      ].filter(Boolean).join(', ')
    });
    limitations.push(...value.limitations);
  } else {
    checks.push({
      id: 'query-store',
      status: 'unavailable',
      summary: 'Query Store health could not be read.',
      detail: settledError(queryStore)
    });
    limitations.push('Query Store health could not be captured.');
  }

  if (live.status === 'fulfilled') {
    const value = live.value;
    const incidentCount = value.incidentSessions.filter(session => session.reasonMask !== 0).length;
    checks.push({
      id: 'runtime',
      status: value.blockedRequestCount > 0 ? 'critical' : incidentCount > 0 ? 'attention' : 'ok',
      summary: value.blockedRequestCount > 0
        ? value.blockedRequestCount + ' request(s) are blocked.'
        : incidentCount > 0
          ? incidentCount + ' long-running/open-transaction session(s) need review.'
          : 'No current blocking or threshold incident was detected.',
      detail: 'active=' + value.activeRequestCount + ', blocked=' + value.blockedRequestCount +
        ', rootBlockers=' + value.rootBlockerSessionIds.join(',')
    });
    limitations.push(...value.limitations);
  } else {
    checks.push({
      id: 'runtime',
      status: 'unavailable',
      summary: 'Live runtime health could not be read.',
      detail: settledError(live)
    });
    limitations.push('Live runtime health could not be captured.');
  }

  if (deadlocks.status === 'fulfilled') {
    const value = deadlocks.value;
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const recent = value.events.filter(event => {
      const time = event.happenedAt ? Date.parse(event.happenedAt) : Number.NaN;
      return Number.isFinite(time) && time >= cutoff;
    });
    checks.push({
      id: 'deadlocks',
      status: !value.available ? 'unavailable' : recent.length ? 'attention' : 'ok',
      summary: !value.available
        ? 'Deadlock history is unavailable.'
        : recent.length
          ? recent.length + ' deadlock event(s) were found in the last 24 hours.'
          : 'No deadlock event with a timestamp in the last 24 hours was found.',
      detail: 'returnedEvents=' + value.events.length
    });
    limitations.push(...value.limitations);
  } else {
    checks.push({
      id: 'deadlocks',
      status: 'unavailable',
      summary: 'Deadlock history could not be read.',
      detail: settledError(deadlocks)
    });
    limitations.push('Deadlock history could not be captured.');
  }

  if (jobs.status === 'fulfilled') {
    const value = jobs.value;
    checks.push({
      id: 'jobs',
      status: !value.available ? 'unavailable' : value.failedJobCount > 0 ? 'attention' : 'ok',
      summary: !value.available
        ? 'SQL Agent job state is unavailable.'
        : value.failedJobCount > 0
          ? value.failedJobCount + ' SQL Agent job(s) have a failed last outcome.'
          : 'No failed SQL Agent last outcome was found.',
      detail: 'failed=' + value.failedJobCount + ', disabled=' + value.disabledJobCount
    });
    limitations.push(...value.limitations);
  } else {
    checks.push({
      id: 'jobs',
      status: 'unavailable',
      summary: 'SQL Agent job state could not be read.',
      detail: settledError(jobs)
    });
    limitations.push('SQL Agent job state could not be captured.');
  }

  if (growth.status === 'fulfilled') {
    const value = growth.value;
    const used = value.log.available ? value.summary.logUsedPercent : null;
    const reuseCritical = value.log.stateAvailable && ['LOG_BACKUP', 'ACTIVE_TRANSACTION'].includes(value.log.reuseWait);
    const reuseAttention = value.log.stateAvailable && !['NOTHING', 'UNKNOWN', ''].includes(value.log.reuseWait);
    const status = reuseCritical || (used !== null && used >= GROWTH_LOG_CRITICAL_PERCENT) ? 'critical'
      : used === null || !value.log.stateAvailable ? 'unavailable'
      : used >= GROWTH_LOG_WARNING_PERCENT || reuseAttention ? 'attention' : 'ok';
    checks.push({
      id: 'storage-log',
      status,
      summary: status === 'critical' ? 'Transaction log usage or reuse requires immediate attention.'
        : status === 'unavailable' ? 'Transaction-log usage or reuse could not be fully measured.'
        : status === 'attention' ? 'Transaction log usage or reuse needs review.'
        : 'Measured transaction-log usage and reuse are below health thresholds.',
      detail: 'logUsed=' + (used === null ? 'unavailable' : used.toFixed(1) + '%')
        + ', recovery=' + (value.log.stateAvailable ? value.log.recoveryModel : 'unavailable')
        + ', reuseWait=' + (value.log.stateAvailable ? value.log.reuseWait : 'unavailable')
    });
    const dataPercent = value.summary.dataUsedMb !== null && value.summary.dataMb > 0
      ? value.summary.dataUsedMb / value.summary.dataMb * 100 : null;
    const noGrowth = value.findings.some(finding => finding.id.startsWith('autogrowth-disabled:'));
    const dataStatus = noGrowth || (dataPercent !== null && value.summary.dataMb >= 128 && dataPercent >= GROWTH_DATA_CRITICAL_PERCENT)
      ? 'critical' : dataPercent === null ? 'unavailable'
      : value.summary.dataMb >= 128 && dataPercent >= GROWTH_DATA_WARNING_PERCENT ? 'attention' : 'ok';
    checks.push({
      id: 'storage-data',
      status: dataStatus,
      summary: dataStatus === 'unavailable' ? 'Used data-file space could not be fully measured.'
        : dataStatus === 'critical' ? 'Data-file space pressure requires attention.'
        : dataStatus === 'attention' ? 'Data files have little free allocated space.'
        : 'Measured data-file use is below the diagnostic threshold.',
      detail: 'dataUsed=' + (dataPercent === null ? 'unavailable' : dataPercent.toFixed(1) + '%')
        + '; allocated free space is not physical disk free space.'
    });
    checks.push({
      id: 'storage-table-coverage',
      status: value.tableStorageAvailable && value.summary.tableCount !== null ? 'ok' : 'unavailable',
      summary: value.tableStorageAvailable && value.summary.tableCount !== null ? 'Bounded current table metadata was measured.' : 'Table storage coverage is unavailable.',
      detail: 'visibleTables=' + (value.summary.tableCount ?? 'unavailable') + ', measuredLargest=' + value.largestTables.length
    });
    limitations.push(...value.limitations);
  } else {
    checks.push({
      id: 'storage-log',
      status: 'unavailable',
      summary: 'Storage/log health could not be read.',
      detail: settledError(growth)
    }, {
      id: 'storage-data',
      status: 'unavailable',
      summary: 'Data-file health could not be read.',
      detail: 'Storage metadata is unavailable.'
    }, {
      id: 'storage-table-coverage',
      status: 'unavailable',
      summary: 'Table storage coverage is unavailable.',
      detail: 'Storage metadata is unavailable.'
    });
    limitations.push('Storage/log health could not be captured.');
  }

  if (serverHistory.status === 'fulfilled') {
    const value = serverHistory.value;
    checks.push({
      id: 'server-history',
      status: value.available ? 'ok' : 'unavailable',
      summary: value.available
        ? 'Persistent LinkQDiagnostics incident history is available.'
        : 'Persistent LinkQDiagnostics incident history is not installed or unavailable.',
      detail: 'captures=' + value.captures.length
    });
    limitations.push(...value.limitations);
  } else {
    checks.push({
      id: 'server-history',
      status: 'unavailable',
      summary: 'Persistent incident history could not be read.',
      detail: settledError(serverHistory)
    });
    limitations.push('Persistent incident history could not be captured.');
  }

  return {
    connection: connectionId,
    database: connection.database ?? '',
    capturedAt,
    status: overallStatus(checks),
    checks,
    limitations: [...new Set(limitations)],
    elapsedMs: Date.now() - startedAt
  };
}
