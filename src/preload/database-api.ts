import type { RegisteredDatabaseListResult } from '../main/database/registered-database-list.js';
import type { RegisteredServerImportPreview } from '../main/database/registered-server-preview.js';
import type {
  DatabaseConnectionTestResult,
  DatabaseGrowthCapture,
  DatabaseGrowthComparisonResult,
  DatabaseGrowthCompareRequest,
  DatabaseGrowthHistoryResult,
  DatabaseGrowthDiagnosticsResult,
  DatabaseGrowthSnapshotInput,
  DatabaseObjectDetailRequest,
  DatabaseObjectDetailsResult,
  DatabaseObjectSearchRequest,
  DatabaseObjectSearchResult,
  DatabaseProfileDraft,
  DatabaseProfileSaveResult,
  DatabaseSettingsState,
  DatabaseTableCellUpdateRequest,
  DatabaseTableCellUpdateResult,
  DatabaseTablePageRequest,
  DatabaseTablePageResult,
  DatabaseWorkspaceContext,
  DatabaseWorkspaceContextInput
} from '../shared/database.js';
import type {
  DatabaseColumnProfileRequest,
  DatabaseColumnProfileResult,
  DatabaseColumnSearchResult,
  DatabaseDeadlockHistoryResult,
  DatabaseFieldConsumerRequest,
  DatabaseFieldConsumersResult,
  DatabaseIncidentHistoryResult,
  DatabaseIncidentCauseTraceRequest,
  DatabaseIncidentCauseTraceResult,
  DatabaseIncidentWatchStatus,
  DatabaseJobsResult,
  DatabaseHealthGateResult,
  DatabaseLivePerformanceResult,
  DatabaseQueryStoreRequest,
  DatabaseQueryStoreResult,
  DatabaseSchemaCompareRequest,
  DatabaseSchemaCompareResult,
  DatabaseServerIncidentHistoryResult,
  DatabaseSourceTraceRequest,
  DatabaseSourceTraceResult
} from '../cos-erp-db/investigation/types.js';

type Reply<T> = { ok: true; data: T } | { ok: false; error: string };
type Call = <T>(channel: string, payload?: unknown) => Promise<Reply<T>>;

/** Fork-owned preload surface. The upstream preload keeps only one spread hook. */
export function createDatabaseApi(call: Call) {
  return {
    getDatabaseState: () => call<DatabaseSettingsState>('database:getState'),
    discoverDatabaseRegisteredServers: () => call<Array<{ id: string; name: string; sizeBytes: number; modifiedAt: string }>>('database:registeredServersDiscover'),
    previewDatabaseLocalRegisteredServers: () => call<(RegisteredServerImportPreview & { previewId: string; entries: Array<RegisteredServerImportPreview["entries"][number] & {nativeAvailable?:boolean;nativeCredentialAvailable?:boolean}> }) | null>('database:registeredServersPreview', { automatic: true }),
    previewDatabaseRegisteredServers: (fileId?: string) => call<(RegisteredServerImportPreview & { previewId: string; entries: Array<RegisteredServerImportPreview["entries"][number] & {nativeAvailable?:boolean;nativeCredentialAvailable?:boolean}> }) | null>('database:registeredServersPreview', fileId ? { fileId } : {}),
    listRegisteredServerDatabases: (request: { previewId: string; rowId: string; reuseSourceId: string }, requestId?: string) => call<RegisteredDatabaseListResult & { listId: string }>('database:registeredServersListDatabases', { ...request, ...(requestId ? { requestId } : {}) }),
    listRegisteredServerDatabasesWithSsms: (request:{previewId:string;rowId:string},requestId:string) => call<{databases:string[];truncated:boolean;elapsedMs:number;listId:string;configuredDatabases:string[]}>('database:registeredServersListDatabasesWithSsms',{...request,requestId}),
    revokeRegisteredServerSsmsList: (request:{previewId:string;listId?:string;requestId?:string}) => call<boolean>('database:registeredServersRevokeSsmsList',request),
    applyRegisteredServerDatabasesWithSsms: (request:{previewId:string;rowId:string;listId:string;selections:Array<{database:string;name?:string}>}) => call<{state:DatabaseSettingsState;profileIds:string[]}>('database:registeredServersApplyWithSsms',request),
    listRegisteredServerDatabasesWithLogin: (request: { previewId: string; rowId: string; user: string; password: string; security?: { encrypt: true; trustServerCertificate: boolean; acknowledgeRisk: boolean } }, requestId: string) => call<Omit<RegisteredDatabaseListResult, 'ownerId'> & { listId: string }>('database:registeredServersListDatabasesWithLogin', { ...request, requestId }),
    revokeRegisteredServerLogin: (request: { previewId: string; listId?: string; requestId?: string }) => call<boolean>('database:registeredServersRevokeLogin', request),
    applyRegisteredServerDatabasesWithLogin: (request: { previewId: string; rowId: string; listId: string; selections: Array<{ database: string; name?: string }> }) => call<{ state: DatabaseSettingsState; profileIds: string[] }>('database:registeredServersApplyWithLogin', request),
    applyDatabaseRegisteredServers: (request: { previewId: string; selections: Array<{ rowId: string; database: string; reuseSourceId: string; listId?: string; name?: string }> }) => call<{ state: DatabaseSettingsState; profileIds: string[] }>('database:registeredServersApply', request),
    saveDatabaseProfile: (profile: DatabaseProfileDraft, password?: string) => call<DatabaseProfileSaveResult>(
      'database:profileSave',
      { profile, ...(password === undefined ? {} : { password }) }
    ),
    removeDatabaseProfile: (id: string) => call<DatabaseSettingsState>('database:profileRemove', { id }),
    setDatabasePassword: (id: string, value: string) => call<DatabaseSettingsState>('database:passwordSet', { id, value }),
    testDatabaseConnection: (id: string) => call<DatabaseConnectionTestResult>('database:test', { id }),
    searchDatabaseColumns: (id: string, search: string, requestId?: string) => call<DatabaseColumnSearchResult>('database:investigator:columns', { id, search, ...(requestId ? { requestId } : {}) }),
    profileDatabaseColumn: (request: DatabaseColumnProfileRequest, requestId?: string) => call<DatabaseColumnProfileResult>('database:investigator:columnProfile', { ...request, ...(requestId ? { requestId } : {}) }),
    readDatabaseFieldConsumers: (request: DatabaseFieldConsumerRequest, requestId?: string) => call<DatabaseFieldConsumersResult>('database:investigator:fieldConsumers', { ...request, ...(requestId ? { requestId } : {}) }),
    traceDatabaseSource: (request: DatabaseSourceTraceRequest, requestId?: string) => call<DatabaseSourceTraceResult>('database:investigator:sourceTrace', { ...request, ...(requestId ? { requestId } : {}) }),
    traceDatabaseIncidentCause: (request: DatabaseIncidentCauseTraceRequest, requestId?: string) => call<DatabaseIncidentCauseTraceResult>('database:investigator:incidentCauseTrace', { ...request, ...(requestId ? { requestId } : {}) }),
    readDatabaseLivePerformance: (id: string, requestId?: string) => call<DatabaseLivePerformanceResult>('database:investigator:performance', { id, ...(requestId ? { requestId } : {}) }),
    readDatabaseQueryStore: (request: DatabaseQueryStoreRequest, requestId?: string) => call<DatabaseQueryStoreResult>('database:investigator:queryStore', { ...request, ...(requestId ? { requestId } : {}) }),
    readDatabaseDeadlocks: (id: string, requestId?: string) => call<DatabaseDeadlockHistoryResult>('database:investigator:deadlocks', { id, ...(requestId ? { requestId } : {}) }),
    readDatabaseHealthGate: (id: string, requestId?: string) => call<DatabaseHealthGateResult>('database:investigator:healthGate', { id, ...(requestId ? { requestId } : {}) }),
    readDatabaseJobs: (id: string, requestId?: string) => call<DatabaseJobsResult>('database:investigator:jobs', { id, ...(requestId ? { requestId } : {}) }),
    compareDatabaseSchemas: (request: DatabaseSchemaCompareRequest, requestId?: string) => call<DatabaseSchemaCompareResult>('database:investigator:schemaCompare', { ...request, ...(requestId ? { requestId } : {}) }),
    captureDatabaseIncident: (id: string, requestId?: string) => call<DatabaseIncidentHistoryResult>('database:investigator:incidentCapture', { id, ...(requestId ? { requestId } : {}) }),
    cancelDatabaseInvestigation: (requestId: string) => call<boolean>('database:investigator:cancel', { requestId }),
    readDatabaseIncidentHistory: (id: string) => call<DatabaseIncidentHistoryResult>('database:investigator:incidentHistory', { id }),
    readDatabaseServerIncidentHistory: (id: string, requestId?: string) => call<DatabaseServerIncidentHistoryResult>('database:investigator:serverIncidentHistory', { id, ...(requestId ? { requestId } : {}) }),
    deleteDatabaseIncident: (id: string, snapshotId: string) => call<DatabaseIncidentHistoryResult>('database:investigator:incidentDelete', { id, snapshotId }),
    clearDatabaseIncidentHistory: (id: string) => call<DatabaseIncidentHistoryResult>('database:investigator:incidentClear', { id }),
    readDatabaseIncidentWatchStatus: (id: string) => call<DatabaseIncidentWatchStatus>('database:investigator:incidentWatchStatus', { id }),
    startDatabaseIncidentWatch: (id: string) => call<DatabaseIncidentWatchStatus>('database:investigator:incidentWatchStart', { id }),
    stopDatabaseIncidentWatch: (id: string) => call<DatabaseIncidentWatchStatus>('database:investigator:incidentWatchStop', { id }),
    readDatabaseGrowthDiagnostics: (id: string) => call<DatabaseGrowthDiagnosticsResult>('database:growthDiagnostics', { id }),
    readDatabaseGrowthCapture: (id: string) => call<DatabaseGrowthCapture>('database:growthCapture', { id }),
    compareDatabaseGrowth: (request: DatabaseGrowthCompareRequest) => call<DatabaseGrowthComparisonResult>('database:growthCompare', request),
    readDatabaseGrowthHistory: (id: string) => call<DatabaseGrowthHistoryResult>('database:growthHistory', { id }),
    saveDatabaseGrowthSnapshot: (id: string, snapshot: DatabaseGrowthSnapshotInput) => call<DatabaseGrowthHistoryResult>('database:growthSnapshotSave', { id, snapshot }),
    deleteDatabaseGrowthSnapshot: (id: string, snapshotId: string) => call<DatabaseGrowthHistoryResult>('database:growthSnapshotDelete', { id, snapshotId }),
    clearDatabaseGrowthHistory: (id: string) => call<DatabaseGrowthHistoryResult>('database:growthHistoryClear', { id }),
    searchDatabaseObjects: (request: DatabaseObjectSearchRequest) => call<DatabaseObjectSearchResult>('database:objectsSearch', request),
    readDatabaseTablePage: (request: DatabaseTablePageRequest) => call<DatabaseTablePageResult>('database:tablePage', request),
    updateDatabaseTableCell: (request: DatabaseTableCellUpdateRequest) => call<DatabaseTableCellUpdateResult>('database:tableCellUpdate', request),
    readDatabaseObjectDetails: (request: DatabaseObjectDetailRequest) => call<DatabaseObjectDetailsResult>('database:objectDetails', request),
    setDatabaseWorkspaceContext: (context: DatabaseWorkspaceContextInput | null) => call<DatabaseWorkspaceContext | null>('database:workspaceContextSet', context)
  };
}

export type DatabaseApi = ReturnType<typeof createDatabaseApi>;
