import { z } from 'zod';
import { app, BrowserWindow, dialog, type IpcMainInvokeEvent } from 'electron';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { discoverSsmsRegisteredServerFiles, readLocalSsmsRegisteredServers, readSsmsRegisteredServerFile, type RegisteredServerCandidate, type RegisteredServersPreview } from './ssms-registered-servers.js';
import { matchRegisteredDatabaseSelection, matchRegisteredServerLogin, matchRegisteredServerPreview, sameRegisteredServerLoginIdentity, type RegisteredServerImportPreview } from './registered-server-preview.js';
import { listRegisteredServerDatabases, listRegisteredServerDatabasesWithLogin, type RegisteredDatabaseListResult } from './registered-database-list.js';
import { listSsmsNativeDatabases, validateSsmsNativeReference, isSsmsNativeBrokerAvailable } from './ssms-native/broker.js';
import { sameDatabaseCredentialScope } from './profile-credential-scope.js';
import type {
  DatabaseConnectionProfile,
  SsmsNativeReference,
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
  DatabaseProfileSaveResult,
  DatabaseSettingsState,
  DatabaseTableCellUpdateRequest,
  DatabaseTableCellUpdateResult,
  DatabaseTablePageRequest,
  DatabaseTablePageResult,
  DatabaseWorkspaceContext,
  DatabaseWorkspaceContextInput
} from '../../shared/database.js';
import { logInfo } from '../logger.js';
import { secureStorageStatus } from '../secrets.js';
import {
  executeDatabaseAction,
  executeDatabaseGrowthCapture,
  executeDatabaseGrowthComparison,
  executeDatabaseTableCellUpdate
} from './service.js';
import { MAX_DATABASE_OBJECT_PAGE_SIZE, MAX_DATABASE_OBJECT_SEARCH_CHARS } from './metadata.js';
import { MAX_DATABASE_TABLE_FILTERS, MAX_DATABASE_TABLE_PAGE_SIZE } from './table-data.js';
import { setDatabaseWorkspaceContext } from './workspace-context.js';
import {
  bindLegacyDatabaseCredential,
  clearDatabasePassword,
  databasePasswordPresence,
  setDatabasePassword
} from './credentials.js';
import { readDatabaseSettings, removeDatabaseProfile, saveDatabaseProfile, saveRegisteredDatabaseAliases, saveRegisteredDatabaseOwnerAndAliases, saveRegisteredSsmsProfiles } from './store.js';
import {
  clearDatabaseGrowthHistory,
  databaseGrowthSnapshotInputSchema,
  deleteDatabaseGrowthSnapshot,
  readDatabaseGrowthHistory,
  saveDatabaseGrowthSnapshot
} from './growth-history.js';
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
} from '../../cos-erp-db/investigation/types.js';
import {
  captureIncident,
  clearIncidentHistory,
  deleteIncident,
  executeColumnProfile,
  executeColumnSearch,
  executeDeadlocks,
  executeFieldConsumers,
  executeIncidentCauseTrace,
  executeJobs,
  executeHealthGate,
  executeLivePerformance,
  executeQueryStore,
  executeSchemaCompare,
  executeServerIncidentHistory,
  executeSourceTrace,
  readIncidentHistory
} from '../../cos-erp-db/investigation/service.js';
import {
  readIncidentWatchStatus,
  startIncidentWatch,
  stopIncidentWatch
} from './incident-watch.js';

type RegisterHandler = <T>(channel: string, handler: (payload: unknown, event: IpcMainInvokeEvent) => Promise<T>) => void;

const profileIdArg = z.object({
  id: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/i)
}).strict();

export async function databaseSettingsState(): Promise<DatabaseSettingsState> {
  const settings = await readDatabaseSettings();
  return {
    settings,
    passwordStored: await databasePasswordPresence(settings.connections),
    secureStorage: await secureStorageStatus()
  };
}

/** Fixed, validated renderer boundary owned by COS-ERP-DB; main ipc.ts only registers it. */
export function registerDatabaseIpc(handle: RegisterHandler): void {
  // The renderer generates an opaque requestId; cancellation only affects the same sender's request.
  const activeInvestigations = new Map<string, AbortController>();
  const requestIdSchema = z.string().uuid();
  const requestEnvelope = z.object({ requestId: requestIdSchema.optional() }).passthrough();
  const investigate = <T>(channel: string, operation: (payload: unknown, options: { signal?: AbortSignal; requestId?: string }, event: IpcMainInvokeEvent) => Promise<T>): void => {
    handle<T>(channel, async (payload, event) => {
      // The one secret-bearing channel must release the raw IPC payload reference even
      // when its request envelope is invalid. All other requests remain unchanged.
      let parsed: ReturnType<typeof requestEnvelope.parse>;
      try {
        parsed = requestEnvelope.parse(payload);
      } finally {
        if (channel === 'database:registeredServersListDatabasesWithLogin' && payload && typeof payload === 'object') {
          (payload as Record<string, unknown>).password = '';
        }
      }
      const { requestId, ...request } = parsed;
      if (!requestId) return operation(request, {}, event);
      const key = `${event.sender.id}:${requestId}`;
      if (activeInvestigations.has(key)) throw new Error('Duplicate investigation request.');
      const controller = new AbortController();
      activeInvestigations.set(key, controller);
      const destroyed = () => controller.abort();
      event.sender.once('destroyed', destroyed);
      try {
        return await operation(request, { signal: controller.signal, requestId }, event);
      } finally {
        activeInvestigations.delete(key);
        if (!event.sender.isDestroyed()) event.sender.removeListener('destroyed', destroyed);
      }
    });
  };
  handle<boolean>('database:investigator:cancel', async (payload, event) => {
    const { requestId } = z.object({ requestId: requestIdSchema }).strict().parse(payload);
    const controller = activeInvestigations.get(`${event.sender.id}:${requestId}`);
    controller?.abort();
    const preview = importPreviews.get(event.sender.id);
    const temporary = preview?.loginRequest?.requestId === requestId;
    if (preview && temporary) clearLogin(preview, event.sender.id);
    const native = preview?.nativeRequest?.requestId === requestId;
    if (preview && native) clearNativeList(preview, event.sender.id);
    return !!controller || !!temporary || !!native;
  });

  // No arbitrary renderer-provided path. Preview uses local SSMS registration discovery,
  // native file picker or an opaque discovered ID scoped to this sender.
  const discoveredFiles = new Map<number, Map<string, string>>();
  type RegisteredListEvidence = {
    listId: string;
    owner: DatabaseConnectionProfile;
    databases: ReadonlySet<string>;
    expiresAt: number;
  };
  type TemporaryLogin = {
    listId: string; requestId: string; rowId: string; candidate: RegisteredServerCandidate;
    security: { encrypt: true; trustServerCertificate: boolean; acknowledgeRisk: boolean };
    password: string; databases: ReadonlySet<string>; expiresAt: number;
    timer: ReturnType<typeof setTimeout>;
  };
  type ImportPreview = {
    previewId: string;
    parsed: RegisteredServersPreview;
    result: RegisteredServerImportPreview;
    listRequests: Map<string, string>;
    lists: Map<string, RegisteredListEvidence>;
    loginRequest?: { requestId: string; listId: string };
    login?: TemporaryLogin;
    nativeRequest?: {requestId:string; listId:string};
    nativeList?: {listId:string; rowId:string; reference:SsmsNativeReference; databases:ReadonlySet<string>; expiresAt:number};
  };
  const importPreviews = new Map<number, ImportPreview>();
  const clearLogin = (preview: ImportPreview, senderId: number) => {
    if (preview.loginRequest) activeInvestigations.get(`${senderId}:${preview.loginRequest.requestId}`)?.abort();
    preview.loginRequest = undefined;
    if (preview.login) {
      clearTimeout(preview.login.timer);
      preview.login.password = '';
      preview.login = undefined;
    }
  };
  const clearNativeList = (preview:ImportPreview,senderId:number) => {
    if (preview.nativeRequest) activeInvestigations.get(`${senderId}:${preview.nativeRequest.requestId}`)?.abort();
    preview.nativeRequest=undefined;
    preview.nativeList=undefined;
  };
  const nativeReference = (row:RegisteredServerCandidate | undefined): SsmsNativeReference | undefined => {
    if (!row?.nativeSource || !['saved','windows'].includes(row.nativeCredentialHint ?? '') ||
        (row.authentication !== 'sql' && row.authentication !== 'windows') ||
        (row.authentication==='sql' && !row.username) ||
        ['conflict','duplicate','missing-server'].includes(row.status)) return undefined;
    return {...row.nativeSource,groupPath:row.groupPath,name:row.name,server:row.server,
      ...(row.port===undefined?{}:{port:row.port}),...(row.instanceName===undefined?{}:{instanceName:row.instanceName}),
      authentication:row.authentication,username:row.username,
      ...(row.encrypt===undefined?{}:{encrypt:row.encrypt}),
      ...(row.trustServerCertificate===undefined?{}:{trustServerCertificate:row.trustServerCertificate})};
  };
  const sameNativeReference=(a:SsmsNativeReference,b:SsmsNativeReference) =>
    a.sourceRelativePath===b.sourceRelativePath && a.sourceSha256===b.sourceSha256 &&
    JSON.stringify(a.groupPath)===JSON.stringify(b.groupPath) && a.name===b.name && a.server===b.server &&
    a.port===b.port && a.instanceName===b.instanceName && a.authentication===b.authentication &&
    a.username===b.username && a.encrypt===b.encrypt && a.trustServerCertificate===b.trustServerCertificate;
  const safeNativeError=(error:unknown):Error => {
    const message=error instanceof Error?error.message:'';
    const known:Record<string,string>={
      DATABASE_SSMS_NATIVE_UNAVAILABLE:'The native SSMS broker is unavailable.',
      DATABASE_SSMS_REFERENCE_CHANGED:'The SSMS registration changed or is no longer available. Refresh the registration.',
      DATABASE_SSMS_SAVED_AUTH_UNAVAILABLE:'SSMS saved authentication is unavailable.',
      DATABASE_SSMS_NATIVE_QUERY_FAILED:'The native SSMS connection or database listing failed.',
      DATABASE_SSMS_NATIVE_SQL_GUARD_UNAVAILABLE:'The native SQL safety guard is unavailable.'
    };
    const code=Object.keys(known).find(key=>message===key || message.startsWith(key+':'));
    return new Error(code?code+': '+known[code]:'DATABASE_SSMS_NATIVE_QUERY_FAILED: The native SSMS operation failed.');
  };
  const dropPreview = (senderId: number) => {
    const old = importPreviews.get(senderId);
    if (old) {clearLogin(old, senderId);clearNativeList(old,senderId);}
    importPreviews.delete(senderId);
  };
  const listKey = (rowId: string, ownerId: string) => JSON.stringify([rowId, ownerId]);
  const eligibleListRow = (row: RegisteredServerImportPreview['entries'][number] | undefined, ownerId: string) =>
    !!row && ['needs-database', 'reuse-credential', 'existing-profile'].includes(row.decision)
      && row.credentialProfileIds.includes(ownerId);
  const requireListOwner = (preview: ImportPreview, rowId: string, ownerId: string, state: DatabaseSettingsState, fresh = matchRegisteredServerPreview(preview.parsed, state.settings.connections, state.passwordStored)): DatabaseConnectionProfile => {
    const row = preview.result.entries.find(item => item.id === rowId);
    const current = fresh.entries.find(item => item.id === rowId);
    const owner = state.settings.connections.find(item => item.id === ownerId);
    if (!eligibleListRow(row, ownerId) || !eligibleListRow(current, ownerId) || !owner || owner.credentialProfileId ||
        owner.authentication.type !== 'sql' || state.passwordStored[ownerId] !== true) {
      throw new Error('Registration or credential changed. Refresh the preview and choose a compatible stored credential.');
    }
    return owner;
  };
  const importPreviewRequests = new Map<number, string>();
  handle<Array<{ id: string; name: string; sizeBytes: number; modifiedAt: string }>>('database:registeredServersDiscover', async (_payload, event) => {
    const senderId = event.sender.id;
    const appDataDir = app.getPath('appData');
    const found = await discoverSsmsRegisteredServerFiles(appDataDir);
    if (event.sender.isDestroyed()) return [];
    if (!discoveredFiles.has(senderId)) event.sender.once('destroyed', () => discoveredFiles.delete(senderId));
    const index = new Map<string, string>();
    discoveredFiles.set(senderId, index);
    return found.map(file => {
      const id = randomUUID();
      index.set(id, file.path);
      return { id, name: path.relative(appDataDir, file.path), sizeBytes: file.sizeBytes, modifiedAt: file.modifiedAt };
    });
  });
  handle<(RegisteredServerImportPreview & { previewId: string }) | null>('database:registeredServersPreview', async (payload, event) => {
    const { fileId, automatic } = z.object({
      fileId: z.string().uuid().optional(), automatic: z.literal(true).optional()
    }).strict().refine(input => !(input.fileId && input.automatic), 'Choose automatic preview or one specific file.').parse(payload ?? {});
    const senderId = event.sender.id;
    if (!importPreviewRequests.has(senderId)) event.sender.once('destroyed', () => {
      dropPreview(senderId);
      importPreviewRequests.delete(senderId);
    });
    const previewId = randomUUID();
    importPreviewRequests.set(senderId, previewId);
    dropPreview(senderId);
    let filePath: string | undefined;
    if (fileId) {
      filePath = discoveredFiles.get(event.sender.id)?.get(fileId);
      if (!filePath) throw new Error('Refresh Registered Servers discovery before selecting a file.');
    } else if (!automatic) {
      const owner = BrowserWindow.fromWebContents(event.sender);
      const options: Electron.OpenDialogOptions = {
        title: 'Choose SSMS Registered Servers export',
        properties: ['openFile'],
        filters: [{ name: 'SSMS Registered Servers', extensions: ['regsrvr', 'xml'] }]
      };
      const chosen = owner && !owner.isDestroyed() ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
      if (chosen.canceled) return null;
      filePath = chosen.filePaths[0];
    }
    if (!automatic && !filePath) return null;
    try {
      const parsed = automatic
        ? await readLocalSsmsRegisteredServers(app.getPath('appData'))
        : await readSsmsRegisteredServerFile(filePath!);
      const state = await databaseSettingsState();
      const matched = matchRegisteredServerPreview(parsed, state.settings.connections, state.passwordStored);
      const brokerAvailable=await isSsmsNativeBrokerAvailable().catch(()=>false);
      const result={...matched,entries:matched.entries.map(row=>{
        const {nativeSource: _origin,...publicRow}=row;
        const nativeCredentialAvailable=!!nativeReference(row);
        return {...publicRow,nativeCredentialAvailable,nativeAvailable:nativeCredentialAvailable && brokerAvailable};
      })};
      if (event.sender.isDestroyed() || importPreviewRequests.get(senderId) !== previewId) return null;
      importPreviews.set(senderId, { previewId, parsed, result, listRequests: new Map(), lists: new Map() });
      return { ...result, previewId };
    } catch {
      if (event.sender.isDestroyed() || importPreviewRequests.get(senderId) !== previewId) return null;
      throw new Error('Registered Servers preview failed. Choose a valid local RegSrvr.xml or .regsrvr export.');
    }
  });

  investigate<RegisteredDatabaseListResult & { listId: string }>('database:registeredServersListDatabases', async (payload, options, event) => {
    const request = z.object({
      previewId: z.string().uuid(),
      rowId: z.string().regex(/^ssms-row-[1-9][0-9]{0,3}$/),
      reuseSourceId: profileIdArg.shape.id
    }).strict().parse(payload);
    const senderId = event.sender.id;
    const preview = importPreviews.get(senderId);
    if (preview?.previewId !== request.previewId) throw new Error('Refresh Registered Servers preview before listing databases.');
    const key = listKey(request.rowId, request.reuseSourceId);
    const listId = randomUUID();
    // This workflow selects one server at a time. A new list request invalidates
    // every previous server/owner list and any in-flight result in this preview.
    clearLogin(preview, senderId);
    clearNativeList(preview,senderId);
    preview.listRequests.clear();
    preview.lists.clear();
    preview.listRequests.set(key, listId);
    const assertCurrent = () => {
      if (options.signal?.aborted || event.sender.isDestroyed() ||
          importPreviews.get(senderId) !== preview || preview.listRequests.get(key) !== listId) {
        throw new Error('Database list request was cancelled or superseded.');
      }
    };
    const owner = requireListOwner(preview, request.rowId, request.reuseSourceId, await databaseSettingsState());
    assertCurrent();
    const result = await listRegisteredServerDatabases(owner, options);
    assertCurrent();
    if (result.ownerId !== owner.id) throw new Error('Database list owner did not match the selected registration.');
    // The service only returns visible, accessible database names. These names are not
    // a permanent grant; bind this result to this preview, exact owner and request.
    const databases = [...new Set(result.databases.filter(name =>
      !!name && name.length <= 256 && name === name.trim() && !/[\x00-\x1f\x7f]/.test(name)))];
    if (databases.length > 256) throw new Error('Unexpected database list size.');
    preview.lists.set(key, { listId, owner, databases: new Set(databases), expiresAt: Date.now() + 5 * 60_000 });
    return { ...result, databases, listId };
  });

  investigate<Omit<RegisteredDatabaseListResult, 'ownerId'> & { listId: string }>('database:registeredServersListDatabasesWithLogin', async (payload, options, event) => {
    const parsed = z.object({
      previewId: z.string().uuid(),
      rowId: z.string().regex(/^ssms-row-[1-9][0-9]{0,3}$/),
      user: z.string().min(1).max(256).refine(user => user === user.trim()),
      password: z.string().min(1).max(500),
      security: z.object({
        encrypt: z.literal(true), trustServerCertificate: z.boolean(), acknowledgeRisk: z.boolean()
      }).strict().optional()
    }).strict().safeParse(payload);
    if (payload && typeof payload === 'object') (payload as Record<string, unknown>).password = '';
    if (!parsed.success) throw new Error('Choose the registered server and enter its SQL login.');
    const request = parsed.data;
    const security = request.security ?? { encrypt: true as const, trustServerCertificate: false, acknowledgeRisk: false };
    if (security.trustServerCertificate && !security.acknowledgeRisk) {
      request.password = '';
      throw new Error('Trust Server Certificate requires explicit acknowledgement of the certificate validation risk.');
    }
    const senderId = event.sender.id;
    const preview = importPreviews.get(senderId);
    if (!options.requestId || preview?.previewId !== request.previewId) {
      request.password = '';
      throw new Error('Refresh Registered Servers preview before entering a login.');
    }
    clearLogin(preview, senderId);
    clearNativeList(preview,senderId);
    preview.listRequests.clear();
    preview.lists.clear();
    const listId = randomUUID();
    const requestId = options.requestId;
    const expiresAt = Date.now() + 5 * 60_000;
    preview.listRequests.set('temporary-login', listId);
    preview.loginRequest = { requestId, listId };
    const assertCurrent = () => {
      if (options.signal?.aborted || event.sender.isDestroyed() || Date.now() >= expiresAt ||
          importPreviews.get(senderId) !== preview || preview.loginRequest?.listId !== listId) {
        throw new Error('Database list request was cancelled or expired.');
      }
    };
    try {
      const row = preview.result.entries.find(item => item.id === request.rowId);
      const parsedRow = preview.parsed.entries.find(item => item.id === request.rowId);
      if (!row || row.decision !== 'needs-credential' || !parsedRow) {
        throw new Error('Choose a registration that needs a new SQL login.');
      }
      const state = await databaseSettingsState();
      // Reject existing/changed login or unsafe TLS registration. Use only exact parsed endpoint.
      const candidate = matchRegisteredServerLogin(parsedRow, request.user, state.settings.connections, state.passwordStored, security);
      if (candidate.encrypt !== true || candidate.trustServerCertificate !== security.trustServerCertificate) {
        throw new Error('Selected certificate policy changed.');
      }
      assertCurrent();
      const result = await listRegisteredServerDatabasesWithLogin({
        server: candidate.server,
        ...(candidate.port === undefined ? {} : { port: candidate.port }),
        ...(candidate.instanceName === undefined ? {} : { instanceName: candidate.instanceName }),
        encrypt: candidate.encrypt === true, trustServerCertificate: candidate.trustServerCertificate === true,
        ...(security.trustServerCertificate ? { confirmTrustServerCertificate: security.acknowledgeRisk } : {}),
        user: request.user, password: request.password
      }, options);
      assertCurrent();
      const databases = [...new Set(result.databases.filter(name =>
        !!name && name.length <= 128 && name === name.trim() && !/[\x00-\x1f\x7f]/.test(name)))];
      if (databases.length > 256) throw new Error('Unexpected database list size.');
      const timer = setTimeout(() => {
        if (preview.login?.listId === listId) clearLogin(preview, senderId);
      }, Math.max(0, expiresAt - Date.now()));
      timer.unref?.();
      preview.login = { listId, requestId, rowId: request.rowId, candidate, security, password: request.password,
        databases: new Set(databases), expiresAt, timer };
      return { databases, truncated: result.truncated, elapsedMs: result.elapsedMs, listId };
    } catch (error) {
      const cancelled = options.signal?.aborted || importPreviews.get(senderId) !== preview || preview.loginRequest?.listId !== listId;
      if (preview.loginRequest?.listId === listId) clearLogin(preview, senderId);
      // Never pass driver/validation exception text from a request containing a password.
      if (cancelled) {
        throw new Error('Database list request was cancelled or expired.');
      }
      const certificateError = 'DATABASE_TLS_CERTIFICATE_UNVERIFIED: SQL Server certificate could not be verified. Review the certificate or explicitly choose Trust Server Certificate if authorized.';
      if (error instanceof Error && error.message === certificateError) throw new Error(certificateError);
      throw new Error('Could not read databases with the selected login. Verify the registration, SQL login, encrypted connection and login default database. No profiles were created.');
    } finally {
      request.password = '';
      if (payload && typeof payload === 'object') (payload as Record<string, unknown>).password = '';
    }
  });

  handle<boolean>('database:registeredServersRevokeLogin', async (payload, event) => {
    const request = z.object({
      previewId: z.string().uuid(), listId: z.string().uuid().optional(), requestId: z.string().uuid().optional()
    }).strict().refine(value => !!value.listId || !!value.requestId, 'Choose the exact login session to discard.').parse(payload);
    const preview = importPreviews.get(event.sender.id);
    const pending = preview?.loginRequest;
    if (!preview || preview.previewId !== request.previewId || !pending ||
        (request.listId !== undefined && request.listId !== pending.listId) ||
        (request.requestId !== undefined && request.requestId !== pending.requestId)) return false;
    clearLogin(preview, event.sender.id);
    return true;
  });

  handle<{ state: DatabaseSettingsState; profileIds: string[] }>('database:registeredServersApplyWithLogin', async (payload, event) => {
    const request = z.object({
      previewId: z.string().uuid(), rowId: z.string().regex(/^ssms-row-[1-9][0-9]{0,3}$/), listId: z.string().uuid(),
      selections: z.array(z.object({
        database: z.string().min(1).max(128).refine(value => value === value.trim(), 'Choose the exact listed database name.'),
        name: z.string().trim().min(1).max(120).optional()
      }).strict()).min(1).max(32)
    }).strict().parse(payload);
    const senderId = event.sender.id;
    const preview = importPreviews.get(senderId);
    const login = preview?.login;
    if (!preview || preview.previewId !== request.previewId || !login || login.listId !== request.listId ||
        login.rowId !== request.rowId || login.expiresAt <= Date.now() || !login.password) {
      if (preview && login && login.expiresAt <= Date.now()) clearLogin(preview, senderId);
      throw new Error('Login session expired. Enter the SQL login again.');
    }
    if (new Set(request.selections.map(item => item.database.toLowerCase())).size !== request.selections.length ||
        request.selections.some(item => !login.databases.has(item.database))) {
      throw new Error('Choose distinct database names from the returned list.');
    }
    let password = '';
    try {
      const state = await databaseSettingsState();
      const parsedRow = preview.parsed.entries.find(item => item.id === request.rowId);
      if (!parsedRow || !login.candidate.username) throw new Error('Registration expired.');
      const candidate = matchRegisteredServerLogin(parsedRow, login.candidate.username, state.settings.connections, state.passwordStored, login.security);
      if (candidate.encrypt !== login.candidate.encrypt || candidate.trustServerCertificate !== login.candidate.trustServerCertificate ||
          candidate.encrypt !== true || candidate.trustServerCertificate !== login.security.trustServerCertificate) {
        throw new Error('Selected certificate policy changed.');
      }
      const used = new Set(state.settings.connections.map(item => item.name.toLowerCase()));
      const databases = request.selections.map(item => {
        const base = (candidate.name + ' · ' + item.database).slice(0, 120);
        let name = item.name ?? base;
        if (!item.name) for (let n = 2; used.has(name.toLowerCase()); n++) {
          const suffix = ' (' + n + ')'; name = base.slice(0, 120 - suffix.length) + suffix;
        }
        used.add(name.toLowerCase());
        return { name, database: item.database };
      });
      if (importPreviews.get(senderId) !== preview || preview.login !== login ||
          event.sender.isDestroyed() || login.expiresAt <= Date.now() || !login.password) {
        throw new Error('Login session expired.');
      }
      // Consume this exact token once, before entering the queued commit. Do not keep a live
      // credential in the preview cache while metadata/secure storage commit is pending.
      password = login.password;
      const expiresAt = login.expiresAt;
      dropPreview(senderId);
      const saved = await saveRegisteredDatabaseOwnerAndAliases({
        server: candidate.server,
        ...(candidate.port === undefined ? {} : { port: candidate.port }),
        ...(candidate.instanceName === undefined ? {} : { instanceName: candidate.instanceName }),
        encrypt: candidate.encrypt === true, trustServerCertificate: candidate.trustServerCertificate === true,
        ...(login.security.trustServerCertificate ? { confirmTrustServerCertificate: login.security.acknowledgeRisk } : {}),
        authentication: { type: 'sql', user: candidate.username! }, databases
      }, async owner => {
        if (Date.now() >= expiresAt || event.sender.isDestroyed() || !password) throw new Error('Login session expired.');
        await setDatabasePassword(owner, password);
      }, ownerId => clearDatabasePassword(ownerId));
      // The commit already succeeded; if a subsequent state read fails, do not tell the user
      // the confirmed save failed. Return the committed metadata and known credential flags.
      const committedState = await databaseSettingsState().catch(() => ({
        settings: saved.settings, secureStorage: state.secureStorage,
        passwordStored: { ...state.passwordStored, ...Object.fromEntries(saved.profileIds.map(id => [id, true])) }
      }));
      return { state: committedState, profileIds: saved.profileIds };
    } catch (error) {
      if (importPreviews.get(senderId) === preview && preview.login === login) clearLogin(preview, senderId);
      if (error instanceof Error && error.message === 'Could not save connections and could not clean up the new credential slot. No new profile is available; review secure storage before retrying.') {
        throw new Error(error.message);
      }
      throw new Error('Could not save the selected read-only profiles. Verify the current registration, credentials and connection limits; refresh before trying again.');
    } finally {
      password = '';
    }
  });

  investigate<{databases:string[];truncated:boolean;elapsedMs:number;listId:string;configuredDatabases:string[]}>('database:registeredServersListDatabasesWithSsms',async(payload,options,event)=>{
    const request=z.object({previewId:z.string().uuid(),rowId:z.string().regex(/^ssms-row-[1-9][0-9]{0,3}$/)}).strict().parse(payload);
    const senderId=event.sender.id, preview=importPreviews.get(senderId);
    if (!preview || preview.previewId!==request.previewId || !options.requestId) throw new Error('Refresh Registered Servers preview before listing databases.');
    const reference=nativeReference(preview.parsed.entries.find(row=>row.id===request.rowId));
    if (!reference) throw safeNativeError(new Error('DATABASE_SSMS_SAVED_AUTH_UNAVAILABLE'));
    clearLogin(preview,senderId);clearNativeList(preview,senderId);
    preview.listRequests.clear();preview.lists.clear();
    const listId=randomUUID();
    preview.nativeRequest={requestId:options.requestId,listId};
    // Also block the old exact-registration fallback after a deliberate native list attempt.
    preview.listRequests.set('native',listId);
    const current=()=>!options.signal?.aborted && !event.sender.isDestroyed() &&
      importPreviews.get(senderId)===preview && preview.nativeRequest?.listId===listId;
    try {
      if (!await isSsmsNativeBrokerAvailable()) throw new Error('DATABASE_SSMS_NATIVE_UNAVAILABLE');
      if (!current()) throw new Error('Cancelled');
      const result=await listSsmsNativeDatabases(reference,options);
      const state=await databaseSettingsState();
      if (!current()) throw new Error('Cancelled');
      const databases=[...new Set(result.databases.filter(name=>name.length>0 && name.length<=128 && name===name.trim() && !/[\x00-\x1f\x7f]/.test(name)))];
      if(databases.length>256) throw new Error('Invalid database list');
      // Match the store's duplicate rule as well as identical native references. An
      // already configured direct profile must not appear as a selectable duplicate.
      const configuredDatabases=databases.filter(database=>state.settings.connections.some(profile=>{
        if(profile.database.toLowerCase()!==database.toLowerCase()) return false;
        if(reference.authentication==='sql' && sameRegisteredServerLoginIdentity({server:reference.server,port:reference.port,instanceName:reference.instanceName,username:reference.username},profile)) return true;
        if(profile.authentication.type!=='ssms') return false;
        const prior=profile.authentication.reference;
        return sameNativeReference(prior,reference) || (prior.authentication===reference.authentication && prior.username===reference.username &&
          prior.server.toLowerCase()===reference.server.toLowerCase() && prior.port===reference.port &&
          (prior.instanceName?.toLowerCase()??'')===(reference.instanceName?.toLowerCase()??''));
      }));
      preview.nativeList={listId,rowId:request.rowId,reference,databases:new Set(databases),expiresAt:Date.now()+5*60_000};
      return {...result,databases,listId,configuredDatabases};
    } catch(error) {
      const cancelled=!current();
      if(preview.nativeRequest?.listId===listId) clearNativeList(preview,senderId);
      if(cancelled) throw new Error('Database list request was cancelled or superseded.');
      throw safeNativeError(error);
    }
  });
  handle<boolean>('database:registeredServersRevokeSsmsList',async(payload,event)=>{
    const request=z.object({previewId:z.string().uuid(),listId:z.string().uuid().optional(),requestId:z.string().uuid().optional()}).strict().parse(payload);
    const preview=importPreviews.get(event.sender.id);
    if(!preview || preview.previewId!==request.previewId || (!request.listId && !request.requestId) ||
      (request.listId && preview.nativeRequest?.listId!==request.listId) ||
      (request.requestId && preview.nativeRequest?.requestId!==request.requestId)) return false;
    clearNativeList(preview,event.sender.id);
    return true;
  });
  handle<{state:DatabaseSettingsState;profileIds:string[]}>('database:registeredServersApplyWithSsms',async(payload,event)=>{
    const request=z.object({previewId:z.string().uuid(),rowId:z.string().regex(/^ssms-row-[1-9][0-9]{0,3}$/),listId:z.string().uuid(),
      selections:z.array(z.object({database:z.string().min(1).max(128).refine(value=>value===value.trim()),name:z.string().trim().min(1).max(120).optional()}).strict()).min(1).max(32)
    }).strict().parse(payload);
    const senderId=event.sender.id,preview=importPreviews.get(senderId), evidence=preview?.nativeList;
    const current=()=>!!preview && !!evidence && preview.previewId===request.previewId && evidence.rowId===request.rowId &&
      evidence.listId===request.listId && evidence.expiresAt>Date.now() && importPreviews.get(senderId)===preview &&
      preview.nativeList===evidence && !event.sender.isDestroyed();
    if(!preview || !evidence || !current()) throw new Error('SSMS database list expired. Refresh and select again.');
    if(new Set(request.selections.map(item=>item.database.toLowerCase())).size!==request.selections.length ||
       request.selections.some(item=>!evidence.databases.has(item.database))) throw new Error('Choose distinct database names from the returned list.');
    const state=await databaseSettingsState();
    try {await validateSsmsNativeReference(evidence.reference);}catch(error){
      if(current()) clearNativeList(preview,senderId);
      throw safeNativeError(error);
    }
    if(!current()) throw new Error('SSMS database list expired. Refresh and select again.');
    const used=new Set(state.settings.connections.map(profile=>profile.name.toLowerCase()));
    const selections=request.selections.map(item=>{
      const base=(evidence.reference.name+' · '+item.database).slice(0,120);
      let name=item.name??base;
      if(!item.name)for(let n=2;used.has(name.toLowerCase());n++){const suffix=' ('+n+')';name=base.slice(0,120-suffix.length)+suffix;}
      used.add(name.toLowerCase());
      return {name,database:item.database};
    });
    dropPreview(senderId);
    let saved;
    try {saved=await saveRegisteredSsmsProfiles(evidence.reference,selections);}catch {throw new Error('Could not save the selected SSMS references. Refresh and verify existing connection profiles.');}
    return {profileIds:saved.profileIds,state:await databaseSettingsState().catch(()=>({
      settings:saved.settings,secureStorage:state.secureStorage,
      passwordStored:{...state.passwordStored,...Object.fromEntries(saved.profileIds.map(id=>[id,false]))}
    }))};
  });

  handle<{ state: DatabaseSettingsState; profileIds: string[] }>('database:registeredServersApply', async (payload, event) => {
    const request = z.object({
      previewId: z.string().uuid(),
      selections: z.array(z.object({
        rowId: z.string().regex(/^ssms-row-[1-9][0-9]{0,3}$/),
        database: z.string().min(1).max(256).refine(value => value === value.trim(), 'Choose the exact listed database name.'),
        reuseSourceId: profileIdArg.shape.id,
        listId: z.string().uuid().optional(),
        name: z.string().trim().min(1).max(120).optional()
      }).strict()).min(1).max(32)
    }).strict().parse(payload);
    const senderId = event.sender.id;
    const preview = importPreviews.get(senderId);
    if (preview?.previewId !== request.previewId) throw new Error('Refresh Registered Servers preview before confirming import.');
    if (new Set(request.selections.map(item => JSON.stringify([item.rowId, item.database]))).size !== request.selections.length) {
      throw new Error('Select each database in a registration only once.');
    }
    // Recheck current profile metadata and stored flags; never trust an earlier renderer preview.
    const state = await databaseSettingsState();
    const refreshed = matchRegisteredServerPreview(preview.parsed, state.settings.connections, state.passwordStored);
    const drafts = request.selections.map(selection => {
      const row = preview.result.entries.find(item => item.id === selection.rowId);
      const current = refreshed.entries.find(item => item.id === selection.rowId);
      const owner = requireListOwner(preview, selection.rowId, selection.reuseSourceId, state, refreshed);
      let selectedRow = current;
      if (selection.listId) {
        const evidence = preview.lists.get(listKey(selection.rowId, selection.reuseSourceId));
        if (!evidence || evidence.listId !== selection.listId || evidence.expiresAt <= Date.now() ||
            !evidence.databases.has(selection.database) || evidence.owner.database !== owner.database ||
            !sameDatabaseCredentialScope(evidence.owner, owner)) {
          throw new Error('Database list expired or does not contain the selected database. Refresh the list and confirm again.');
        }
        const parsedRow = preview.parsed.entries.find(item => item.id === selection.rowId);
        if (!parsedRow) throw new Error('Registration preview expired.');
        selectedRow = matchRegisteredDatabaseSelection(parsedRow, selection.database, state.settings.connections, state.passwordStored);
      } else if (preview.listRequests.size || !row || row.decision !== 'reuse-credential' || row.database !== selection.database ||
          !current || current.decision !== 'reuse-credential' || current.database !== selection.database) {
        // Compatibility fallback: registered exact database only, never a typed arbitrary name.
        throw new Error('Select a database from the server list or the exact registered database.');
      }
      if (!selectedRow || selectedRow.decision !== 'reuse-credential' || selectedRow.database !== selection.database ||
          !selectedRow.credentialProfileIds.includes(owner.id)) {
        throw new Error('Registration or credential changed. Refresh the preview and confirm again.');
      }
      return { name: selection.name ?? selectedRow.suggestedName ?? row?.suggestedName ?? selectedRow.name,
        database: selection.database, credentialProfileId: owner.id, expectedOwner: owner };
    });
    if (importPreviews.get(senderId) !== preview || event.sender.isDestroyed()) {
      throw new Error('Registration preview expired. Refresh and confirm again.');
    }
    dropPreview(senderId);
    const saved = await saveRegisteredDatabaseAliases(drafts, async owners => {
      const present = await databasePasswordPresence(owners);
      if (owners.some(owner => present[owner.id] !== true)) {
        throw new Error('A selected stored credential is no longer available. Refresh and confirm again.');
      }
    });
    return { state: await databaseSettingsState(), profileIds: saved.profileIds };
  });

  handle('database:getState', async () => databaseSettingsState());

  handle<DatabaseProfileSaveResult>('database:profileSave', async payload => {
    const parsed = z.object({
      profile: z.unknown(),
      password: z.string().max(500).optional()
    }).strict().parse(payload);
    const before = await readDatabaseSettings();
    const requestedId = parsed.profile && typeof parsed.profile === 'object' && !Array.isArray(parsed.profile)
      ? (parsed.profile as Record<string, unknown>).id
      : undefined;
    const existing = typeof requestedId === 'string'
      ? before.connections.find(profile => profile.id.toLowerCase() === requestedId.toLowerCase())
      : undefined;
    const requestedAlias = parsed.profile && typeof parsed.profile === 'object' && !Array.isArray(parsed.profile)
      ? (parsed.profile as Record<string, unknown>).credentialProfileId : undefined;
    if (typeof requestedAlias === 'string' && requestedAlias !== existing?.credentialProfileId) {
      throw new Error('Create shared-credential connections through the explicit Registered Servers confirmation.');
    }
    if (parsed.password !== undefined && (typeof requestedAlias === 'string' ||
        (existing?.credentialProfileId && requestedAlias !== null))) {
      throw new Error('Detach this shared credential explicitly before setting a password.');
    }
    // Bind V0 string credentials to the OLD endpoint before metadata can change. If the next
    // save changes server/login identity, the resolver will refuse the old password during the
    // gap before a replacement credential is committed.
    if(existing?.authentication.type==='ssms' && parsed.password!==undefined) throw new Error('SSMS-linked profiles do not store a COS password.');
    if (existing && existing.authentication.type!=='ssms' && !existing.credentialProfileId) await bindLegacyDatabaseCredential(existing);
    const saved = await saveDatabaseProfile(parsed.profile);
    const profile = saved.settings.connections.find(candidate => candidate.id === saved.profileId);
    if (!profile) throw new Error('Saved database connection could not be resolved');
    if (parsed.password !== undefined) await setDatabasePassword(profile, parsed.password);
    logInfo(`database profile saved: ${saved.profileId}`);
    return { state: await databaseSettingsState(), profileId: saved.profileId };
  });

  handle<DatabaseSettingsState>('database:profileRemove', async payload => {
    const { id } = profileIdArg.parse(payload);
    stopIncidentWatch(id);
    // Secret first: if secure-storage cleanup fails, keep visible metadata rather than leaving a
    // hidden credential that could resurrect when the same profile id is created again.
    const settings=await readDatabaseSettings();
    const profile=settings.connections.find(item=>item.id===id);
    await removeDatabaseProfile(id, profile?.authentication.type==='ssms'?undefined:()=>clearDatabasePassword(id));
    logInfo(`database profile removed: ${id}`);
    return databaseSettingsState();
  });

  handle<DatabaseSettingsState>('database:passwordSet', async payload => {
    const { id, value } = profileIdArg.extend({ value: z.string().max(500) }).parse(payload);
    const settings = await readDatabaseSettings();
    const profile = settings.connections.find(profile => profile.id === id);
    if (!profile) throw new Error('Database connection not found');
    if(profile.authentication.type==='ssms') throw new Error('SSMS-linked profiles do not store a COS password.');
    if (profile.credentialProfileId) throw new Error('Detach this shared credential explicitly before setting a password.');
    await setDatabasePassword(profile, value);
    logInfo(value === '' ? `database password cleared: ${id}` : `database password stored: ${id}`);
    return databaseSettingsState();
  });

  handle<DatabaseConnectionTestResult>('database:test', async payload => {
    const { id } = profileIdArg.parse(payload);
    const result = await executeDatabaseAction({ action: 'test', connection: id });
    if (result.action !== 'test') throw new Error('Unexpected database test result');
    return { connection: result.connection, database: result.database, elapsedMs: result.elapsedMs };
  });

  investigate<DatabaseColumnSearchResult>('database:investigator:columns', async (payload, options) => {
    const parsed = profileIdArg.extend({ search: z.string().trim().min(1).max(256) }).strict().parse(payload);
    return executeColumnSearch(parsed.id, parsed.search, options);
  });

  investigate<DatabaseColumnProfileResult>('database:investigator:columnProfile', async (payload, options) => {
    const parsed = z.object({
      connection: profileIdArg.shape.id,
      objectId: z.number().int().positive(),
      column: z.string().min(1).max(256)
    }).strict().parse(payload) as DatabaseColumnProfileRequest;
    return executeColumnProfile(parsed, options);
  });

  investigate<DatabaseFieldConsumersResult>('database:investigator:fieldConsumers', async (payload, options) => {
    const parsed = z.object({
      connection: profileIdArg.shape.id,
      objectId: z.number().int().positive(),
      column: z.string().min(1).max(256)
    }).strict().parse(payload) as DatabaseFieldConsumerRequest;
    return executeFieldConsumers(parsed, options);
  });

  investigate<DatabaseLivePerformanceResult>('database:investigator:performance', async (payload, options) => {
    const { id } = profileIdArg.parse(payload);
    return executeLivePerformance(id, options);
  });

  investigate<DatabaseQueryStoreResult>('database:investigator:queryStore', async (payload, options) => {
    const parsed = z.object({
      connection: profileIdArg.shape.id,
      hours: z.union([z.literal(1), z.literal(6), z.literal(24), z.literal(168)]).optional(),
      sort: z.enum(['duration', 'cpu', 'reads', 'executions']).optional()
    }).strict().parse(payload) as DatabaseQueryStoreRequest;
    return executeQueryStore(parsed, options);
  });

  investigate<DatabaseDeadlockHistoryResult>('database:investigator:deadlocks', async (payload, options) => {
    const { id } = profileIdArg.parse(payload);
    return executeDeadlocks(id, options);
  });

  investigate<DatabaseSourceTraceResult>('database:investigator:sourceTrace', async (payload, options) => {
    const parsed = z.object({
      connection: profileIdArg.shape.id,
      objectId: z.number().int().positive(),
      column: z.string().min(1).max(256),
      sourceRoot: z.string().trim().min(1).max(4096)
    }).strict().parse(payload) as DatabaseSourceTraceRequest;
    return executeSourceTrace(parsed, options);
  });

  investigate<DatabaseIncidentCauseTraceResult>('database:investigator:incidentCauseTrace', async (payload, options) => {
    const parsed = z.object({
      connection: profileIdArg.shape.id,
      sql: z.string().trim().min(1).max(8_000),
      sourceRoot: z.string().trim().min(1).max(4096)
    }).strict().parse(payload) as DatabaseIncidentCauseTraceRequest;
    return executeIncidentCauseTrace(parsed, options);
  });

  investigate<DatabaseHealthGateResult>('database:investigator:healthGate', async (payload, options) => {
    const { id } = profileIdArg.parse(payload);
    return executeHealthGate(id, options);
  });

  investigate<DatabaseJobsResult>('database:investigator:jobs', async (payload, options) => {
    const { id } = profileIdArg.parse(payload);
    return executeJobs(id, options);
  });

  investigate<DatabaseSchemaCompareResult>('database:investigator:schemaCompare', async (payload, options) => {
    const parsed = z.object({
      baselineConnection: profileIdArg.shape.id,
      currentConnection: profileIdArg.shape.id
    }).strict().parse(payload) as DatabaseSchemaCompareRequest;
    return executeSchemaCompare(parsed, options);
  });

  investigate<DatabaseIncidentHistoryResult>('database:investigator:incidentCapture', async (payload, options) => {
    const { id } = profileIdArg.parse(payload);
    return captureIncident(id, options);
  });

  handle<DatabaseIncidentHistoryResult>('database:investigator:incidentHistory', async payload => {
    const { id } = profileIdArg.parse(payload);
    return readIncidentHistory(id);
  });

  investigate<DatabaseServerIncidentHistoryResult>('database:investigator:serverIncidentHistory', async (payload, options) => {
    const { id } = profileIdArg.parse(payload);
    return executeServerIncidentHistory(id, options);
  });

  handle<DatabaseIncidentHistoryResult>('database:investigator:incidentDelete', async payload => {
    const parsed = z.object({ id: profileIdArg.shape.id, snapshotId: z.string().uuid() }).strict().parse(payload);
    return deleteIncident(parsed.id, parsed.snapshotId);
  });

  handle<DatabaseIncidentHistoryResult>('database:investigator:incidentClear', async payload => {
    const { id } = profileIdArg.parse(payload);
    return clearIncidentHistory(id);
  });

  handle<DatabaseIncidentWatchStatus>('database:investigator:incidentWatchStatus', async payload => {
    const { id } = profileIdArg.parse(payload);
    return readIncidentWatchStatus(id);
  });

  handle<DatabaseIncidentWatchStatus>('database:investigator:incidentWatchStart', async payload => {
    const { id } = profileIdArg.parse(payload);
    return startIncidentWatch(id);
  });

  handle<DatabaseIncidentWatchStatus>('database:investigator:incidentWatchStop', async payload => {
    const { id } = profileIdArg.parse(payload);
    return stopIncidentWatch(id);
  });

  handle<DatabaseGrowthDiagnosticsResult>('database:growthDiagnostics', async payload => {
    const { id } = profileIdArg.parse(payload);
    const result = await executeDatabaseAction({ action: 'growth_diagnostics', connection: id });
    if (result.action !== 'growth_diagnostics') throw new Error('Unexpected database growth diagnostics result');
    const { action: _action, connection: _connection, ...diagnostics } = result;
    return diagnostics;
  });

  handle<DatabaseGrowthCapture>('database:growthCapture', async payload => {
    const { id } = profileIdArg.parse(payload);
    return (await executeDatabaseGrowthCapture(id)).capture;
  });

  handle<DatabaseGrowthComparisonResult>('database:growthCompare', async payload => {
    const source = z.discriminatedUnion('type', [
      z.object({ type: z.literal('live'), connection: profileIdArg.shape.id }).strict(),
      z.object({
        type: z.literal('snapshot'),
        connection: profileIdArg.shape.id,
        snapshotId: z.string().uuid()
      }).strict()
    ]);
    const parsed = z.object({
      baseline: source,
      current: source,
      baselineAsOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
    }).strict().refine(
      value => JSON.stringify(value.baseline) !== JSON.stringify(value.current),
      'Baseline and current database sources must be different.'
    ).parse(payload) as DatabaseGrowthCompareRequest;
    return executeDatabaseGrowthComparison(parsed);
  });

  handle<DatabaseGrowthHistoryResult>('database:growthHistory', async payload => {
    const { id } = profileIdArg.parse(payload);
    return readDatabaseGrowthHistory(id);
  });

  handle<DatabaseGrowthHistoryResult>('database:growthSnapshotSave', async payload => {
    const parsed = z.object({
      id: profileIdArg.shape.id,
      snapshot: databaseGrowthSnapshotInputSchema
    }).strict().parse(payload) as { id: string; snapshot: DatabaseGrowthSnapshotInput };
    return saveDatabaseGrowthSnapshot(parsed.id, parsed.snapshot);
  });

  handle<DatabaseGrowthHistoryResult>('database:growthSnapshotDelete', async payload => {
    const parsed = z.object({
      id: profileIdArg.shape.id,
      snapshotId: z.string().uuid()
    }).strict().parse(payload);
    return deleteDatabaseGrowthSnapshot(parsed.id, parsed.snapshotId);
  });

  handle<DatabaseGrowthHistoryResult>('database:growthHistoryClear', async payload => {
    const { id } = profileIdArg.parse(payload);
    return clearDatabaseGrowthHistory(id);
  });

  handle<DatabaseObjectSearchResult>('database:objectsSearch', async payload => {
    const parsed = z.object({
      connection: z.string().min(1).max(64),
      search: z.string().max(MAX_DATABASE_OBJECT_SEARCH_CHARS).optional(),
      types: z.array(z.enum(['table', 'view', 'procedure', 'function', 'synonym'])).min(1).max(5).optional(),
      limit: z.number().int().min(1).max(MAX_DATABASE_OBJECT_PAGE_SIZE).optional(),
      cursor: z.string().min(1).max(1024).optional()
    }).strict().parse(payload) as DatabaseObjectSearchRequest;
    const result = await executeDatabaseAction({ action: 'search_objects', ...parsed });
    if (result.action !== 'search_objects') throw new Error('Unexpected database object search result');
    return {
      objects: result.objects,
      hasMore: result.hasMore,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      elapsedMs: result.elapsedMs
    };
  });

  handle<DatabaseTablePageResult>('database:tablePage', async payload => {
    const filterValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);
    const parsed = z.object({
      connection: z.string().min(1).max(64),
      objectId: z.number().int().positive(),
      limit: z.number().int().min(1).max(MAX_DATABASE_TABLE_PAGE_SIZE).optional(),
      cursor: z.string().min(1).max(4096).optional(),
      sort: z.object({
        column: z.string().min(1).max(256),
        direction: z.enum(['asc', 'desc'])
      }).strict().optional(),
      filters: z.array(z.object({
        column: z.string().min(1).max(256),
        operator: z.enum(['eq', 'starts_with', 'contains', 'gte', 'lte', 'is_null']),
        value: filterValue.optional()
      }).strict()).max(MAX_DATABASE_TABLE_FILTERS).optional()
    }).strict().parse(payload) as DatabaseTablePageRequest;
    const result = await executeDatabaseAction({ action: 'table_page', ...parsed });
    if (result.action !== 'table_page') throw new Error('Unexpected database table page result');
    const { action: _action, connection: _connection, database: _database, ...page } = result;
    return page;
  });

  handle<DatabaseTableCellUpdateResult>('database:tableCellUpdate', async payload => {
    const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
    const parsed = z.object({
      connection: z.string().min(1).max(64),
      objectId: z.number().int().positive(),
      column: z.string().min(1).max(256),
      primaryKey: z.record(z.string().min(1).max(256), scalar).refine(row => Object.keys(row).length > 0 && Object.keys(row).length <= 16, 'Primary key must contain between 1 and 16 columns.'),
      originalValue: scalar,
      value: scalar
    }).strict().parse(payload) as DatabaseTableCellUpdateRequest;
    return executeDatabaseTableCellUpdate(parsed);
  });

  handle<DatabaseObjectDetailsResult>('database:objectDetails', async payload => {
    const parsed = z.object({
      connection: z.string().min(1).max(64),
      objectId: z.number().int().positive(),
      section: z.enum(['columns', 'keys_indexes', 'ddl', 'dependencies'])
    }).strict().parse(payload) as DatabaseObjectDetailRequest;
    const result = await executeDatabaseAction({ action: 'object_details', ...parsed });
    if (result.action !== 'object_details') throw new Error('Unexpected database object details result');
    const { action: _action, connection: _connection, database: _database, ...details } = result;
    return details;
  });

  handle<DatabaseWorkspaceContext | null>('database:workspaceContextSet', async payload => {
    const filterValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);
    const schema = z.object({
      connection: z.string().min(1).max(64),
      object: z.object({
        objectId: z.number().int().positive(),
        schema: z.string().min(1).max(256),
        name: z.string().min(1).max(256),
        type: z.enum(['table', 'view', 'procedure', 'function', 'synonym'])
      }).strict().optional(),
      tab: z.enum(['data', 'columns', 'keys_indexes', 'ddl', 'dependencies']).optional(),
      filters: z.array(z.object({
        column: z.string().min(1).max(256),
        operator: z.enum(['eq', 'starts_with', 'contains', 'gte', 'lte', 'is_null']),
        value: filterValue.optional()
      }).strict()).max(MAX_DATABASE_TABLE_FILTERS).optional(),
      sort: z.object({ column: z.string().min(1).max(256), direction: z.enum(['asc', 'desc']) }).strict().optional(),
      page: z.number().int().min(1).max(1_000_000_000).optional(),
      selectedRows: z.array(z.record(z.string(), z.unknown())).max(20).optional()
    }).strict();
    const parsed = z.union([schema, z.null()]).parse(payload) as DatabaseWorkspaceContextInput | null;
    return setDatabaseWorkspaceContext(parsed);
  });
}
