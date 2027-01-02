import { beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { IpcMainInvokeEvent } from 'electron';
import type { DatabaseConnectionProfile } from '../src/shared/database.js';

const f = vi.hoisted(() => ({
  query: vi.fn(), nativeAvailable:vi.fn(), nativeList:vi.fn(),nativeValidate:vi.fn(),nativeSave:vi.fn(), list: vi.fn(), listLogin: vi.fn(), saveLogin: vi.fn(), discover: vi.fn(), read: vi.fn(), readLocal: vi.fn(), dialog: vi.fn(), save: vi.fn(),
  settings: vi.fn(), presence: vi.fn(), secure: vi.fn(), password: vi.fn(),
  bind: vi.fn(), remove: vi.fn(), clear: vi.fn()
}));
vi.mock('electron', () => ({
  app: { getPath: () => '/synthetic/appdata' },
  BrowserWindow: { fromWebContents: () => null },
  dialog: { showOpenDialog: f.dialog }
}));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn() }));
vi.mock('../src/main/secrets.js', () => ({ secureStorageStatus: f.secure }));
vi.mock('../src/cos-erp-db/investigation/service.js', () => ({ executeColumnSearch: f.query }));
vi.mock('../src/main/database/service.js', () => ({}));
vi.mock('../src/main/database/registered-database-list.js', () => ({ listRegisteredServerDatabases: f.list, listRegisteredServerDatabasesWithLogin: f.listLogin }));
vi.mock('../src/main/database/ssms-native/broker.js',()=>({isSsmsNativeBrokerAvailable:f.nativeAvailable,listSsmsNativeDatabases:f.nativeList,validateSsmsNativeReference:f.nativeValidate}));
vi.mock('../src/main/database/incident-watch.js', () => ({ stopIncidentWatch: vi.fn() }));
vi.mock('../src/main/database/store.js', () => ({
  readDatabaseSettings: f.settings, saveRegisteredDatabaseAliases: f.save, saveRegisteredDatabaseOwnerAndAliases: f.saveLogin,
  saveDatabaseProfile: vi.fn(), saveRegisteredSsmsProfiles:f.nativeSave, removeDatabaseProfile: f.remove
}));
vi.mock('../src/main/database/credentials.js', () => ({
  databasePasswordPresence: f.presence, bindLegacyDatabaseCredential: f.bind,
  setDatabasePassword: f.password, clearDatabasePassword: f.clear
}));
vi.mock('../src/main/database/ssms-registered-servers.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/main/database/ssms-registered-servers.js')>(),
  discoverSsmsRegisteredServerFiles: f.discover,
  readLocalSsmsRegisteredServers: f.readLocal,
  readSsmsRegisteredServerFile: f.read
}));

const owner: DatabaseConnectionProfile = {
  id: 'owner', name: 'Owner', provider: 'sqlserver', accessMode: 'read-only',
  server: 'SYNTHETIC', database: 'Existing', authentication: { type: 'sql', user: 'Reader' },
  encrypt: true, trustServerCertificate: false
};
const candidate = (id: string, database: string | null) => ({
  id, name: database ?? 'Server only', groupPath: ['Demo'], server: 'SYNTHETIC', database,
  username: 'Reader', authentication: 'sql', status: 'needs-credential', warnings: []
});
const makeSender = (id: number) => {
  const sender = Object.assign(new EventEmitter(), { id, isDestroyed: () => false });
  return { sender } as unknown as IpcMainInvokeEvent;
};
type Handler = (payload: unknown, event: IpcMainInvokeEvent) => Promise<unknown>;
let handlers: Map<string, Handler>;
const call = (channel: string, payload: unknown, event: IpcMainInvokeEvent) => handlers.get(channel)!(payload, event);
beforeEach(async () => {
  vi.clearAllMocks();
  handlers = new Map();
  f.settings.mockResolvedValue({ connections: [owner], defaultConnectionId: owner.id });
  f.presence.mockResolvedValue({ owner: true });
  f.secure.mockResolvedValue({ available: true, detail: null });
  f.discover.mockResolvedValue([{ path: '/synthetic/appdata/Microsoft/RegSrvr.xml', name: 'RegSrvr.xml', sizeBytes: 10, modifiedAt: '2026-01-01' }]);
  f.read.mockResolvedValue({ entries: [candidate('ssms-row-1','NewA'), candidate('ssms-row-2','NewB')], warnings: [] });
  f.readLocal.mockResolvedValue({ entries: [candidate('ssms-row-1','NewA')], warnings: [] });
  f.dialog.mockResolvedValue({ canceled:true, filePaths:[] });
  f.list.mockResolvedValue({ ownerId:'owner', databases:['NewA','NewB','Existing'], truncated:false, elapsedMs:12 });
  f.nativeAvailable.mockResolvedValue(true);
  f.nativeList.mockResolvedValue({databases:['NewA','NewB'],truncated:false,elapsedMs:6});
  f.nativeValidate.mockResolvedValue(undefined);
  f.nativeSave.mockResolvedValue({profileIds:['ssms-a','ssms-b'],settings:{connections:[owner]}});
  f.listLogin.mockResolvedValue({databases:['NewA','NewB'],truncated:false,elapsedMs:5});
  f.saveLogin.mockImplementation(async (drafts, save) => {
    await save({...owner,id:'fresh-owner',server:drafts.server,database:drafts.databases[0].database,encrypt:drafts.encrypt,trustServerCertificate:drafts.trustServerCertificate});
    return {profileIds:['fresh-owner','fresh-alias'],settings:{connections:[owner]}};
  });
  f.save.mockImplementation(async (_drafts, beforeCommit) => {
    await beforeCommit([owner]);
    return { profileIds: ['new-a','new-b'], settings: { connections:[owner] } };
  });
  const { registerDatabaseIpc } = await import('../src/main/database/ipc.js');
  registerDatabaseIpc((channel, handler) => { handlers.set(channel, handler); });
});
it('cancels only same sender/request and forwards AbortSignal; no database connection', async () => {
  const requestId = randomUUID();
  const a = makeSender(1), b = makeSender(2);
  let signal: AbortSignal | undefined;
  f.query.mockImplementation((_id, _search, options) => new Promise(resolve => {
    signal=options.signal;
    signal?.addEventListener('abort', () => resolve({ done:true }), { once:true });
  }));
  const pending = call('database:investigator:columns', { id: 'owner', search:'Ma_Test', requestId }, a);
  expect(signal?.aborted).toBe(false);
  await expect(call('database:investigator:cancel',{requestId},b)).resolves.toBe(false);
  expect(signal?.aborted).toBe(false);
  await expect(call('database:investigator:columns',{id:'owner',search:'Ma_Test',requestId},a)).rejects.toThrow(/Duplicate/);
  await expect(call('database:investigator:cancel',{requestId},a)).resolves.toBe(true);
  await pending;
  expect(signal?.aborted).toBe(true);
  await expect(call('database:investigator:cancel',{requestId},a)).resolves.toBe(false);
});
it('rejects arbitrary and cross-sender registration file IDs and revalidates exact batch before save', async () => {
  const a=makeSender(1), b=makeSender(2);
  const files = await call('database:registeredServersDiscover', undefined, a) as Array<{id:string}>;
  await expect(call('database:registeredServersPreview',{fileId:files[0]!.id},b)).rejects.toThrow(/Refresh/);
  await expect(call('database:registeredServersPreview',{filePath:'/arbitrary.xml'},a)).rejects.toThrow();
  const preview = await call('database:registeredServersPreview',{fileId:files[0]!.id},a) as {previewId:string};
  const selections=[
    {rowId:'ssms-row-1',database:'NewA',reuseSourceId:'owner'},
    {rowId:'ssms-row-2',database:'NewB',reuseSourceId:'owner'}
  ];
  await expect(call('database:registeredServersApply',{previewId:preview.previewId,selections},b)).rejects.toThrow(/Refresh/);
  await expect(call('database:registeredServersApply',{previewId:preview.previewId,selections:[{...selections[0],database:'NotApproved'}]},a)).rejects.toThrow(/changed|Select a database/);
  expect(f.save).not.toHaveBeenCalled();
  f.presence.mockResolvedValueOnce({owner:false});
  await expect(call('database:registeredServersApply',{previewId:preview.previewId,selections},a)).rejects.toThrow(/changed/);
  expect(f.save).not.toHaveBeenCalled();
  const applied=await call('database:registeredServersApply',{previewId:preview.previewId,selections},a);
  expect(applied).toMatchObject({profileIds:['new-a','new-b']});
  expect(f.save).toHaveBeenCalledTimes(1);
  expect(f.save.mock.calls[0]![0]).toMatchObject([
    {database:'NewA',credentialProfileId:'owner',expectedOwner:owner},
    {database:'NewB',credentialProfileId:'owner',expectedOwner:owner}
  ]);
  await expect(call('database:registeredServersApply',{previewId:preview.previewId,selections},a)).rejects.toThrow(/Refresh/);
  expect(f.password).not.toHaveBeenCalled();
});


it('previews local registrations directly, never opens a picker, and invalidates stale automatic preview', async () => {
  const a=makeSender(1);
  const preview=await call('database:registeredServersPreview',{automatic:true},a) as {previewId:string;entries:unknown[]};
  expect(f.readLocal).toHaveBeenCalledWith('/synthetic/appdata');
  expect(preview.entries).toMatchObject([{database:'NewA', decision:'reuse-credential'}]);
  expect(f.dialog).not.toHaveBeenCalled();
  expect(f.read).not.toHaveBeenCalled();
  expect(f.save).not.toHaveBeenCalled();
  const files=await call('database:registeredServersDiscover',undefined,a) as Array<{id:string}>;
  await expect(call('database:registeredServersPreview',{automatic:true,fileId:files[0]!.id},a)).rejects.toThrow(/Choose automatic/);
  let resolve!: (value:unknown)=>void;
  f.readLocal.mockImplementationOnce(()=>new Promise(done=>{resolve=done;}));
  const older=call('database:registeredServersPreview',{automatic:true},a);
  const fresh=await call('database:registeredServersPreview',{fileId:files[0]!.id},a) as {previewId:string};
  resolve({ entries:[candidate('ssms-row-1','Older')],warnings:[] });
  await expect(older).resolves.toBeNull();
  await expect(call('database:registeredServersApply',{previewId:preview.previewId,selections:[{rowId:'ssms-row-1',database:'NewA',reuseSourceId:'owner'}]},a)).rejects.toThrow(/Refresh/);
  expect(fresh.previewId).not.toBe(preview.previewId);
  expect(f.save).not.toHaveBeenCalled();
});


it('lists DB names only after an explicit compatible row+owner click; atomic apply supports multiple exact DBs for one row', async () => {
  const a=makeSender(1),b=makeSender(2);
  f.readLocal.mockResolvedValueOnce({entries:[candidate('ssms-row-1',null)],warnings:[]});
  const preview=await call('database:registeredServersPreview',{automatic:true},a) as {previewId:string};
  const request={previewId:preview.previewId,rowId:'ssms-row-1',reuseSourceId:'owner'};
  expect(f.list).not.toHaveBeenCalled();
  await expect(call('database:registeredServersListDatabases',request,b)).rejects.toThrow(/Refresh/);
  await expect(call('database:registeredServersListDatabases',{...request,reuseSourceId:'other'},a)).rejects.toThrow(/changed/);
  expect(f.list).not.toHaveBeenCalled();
  const result=await call('database:registeredServersListDatabases',{...request,requestId:randomUUID()},a) as {listId:string;databases:string[]};
  expect(f.list).toHaveBeenCalledWith(owner,expect.objectContaining({signal:expect.any(AbortSignal)}));
  expect(result.databases).toEqual(['NewA','NewB','Existing']);
  const selection={rowId:request.rowId,reuseSourceId:'owner',listId:result.listId};
  const apply=(selections:unknown[],event=a)=>call('database:registeredServersApply',{previewId:preview.previewId,selections},event);
  await expect(apply([{...selection,database:'NewA'}],b)).rejects.toThrow(/Refresh/);
  await expect(apply([{...selection,database:'Unknown'}])).rejects.toThrow(/does not contain/);
  await expect(apply([{...selection,database:'newa'}])).rejects.toThrow(/does not contain/);
  await expect(apply([{...selection,database:'NewA '}])).rejects.toThrow(/exact listed/);
  await expect(apply([{...selection,database:'Existing'}])).rejects.toThrow(/changed/);
  await expect(apply([{...selection,database:'NewA',listId:randomUUID()}])).rejects.toThrow(/expired/);
  await expect(apply([{...selection,database:'NewA'},{...selection,database:'NewA'}])).rejects.toThrow(/only once/);
  expect(f.save).not.toHaveBeenCalled();
  await expect(apply([{...selection,database:'NewA'},{...selection,database:'NewB'}])).resolves.toMatchObject({profileIds:['new-a','new-b']});
  expect(f.save).toHaveBeenCalledTimes(1);
  expect(f.save.mock.calls[0]![0]).toMatchObject([{database:'NewA',credentialProfileId:'owner'},{database:'NewB',credentialProfileId:'owner'}]);
});

it('refetch invalidates earlier database list; cancelling or replacing a preview discards late metadata', async () => {
  const a=makeSender(1),b=makeSender(2);
  f.readLocal.mockResolvedValue({entries:[candidate('ssms-row-1',null)],warnings:[]});
  const preview=await call('database:registeredServersPreview',{automatic:true},a) as {previewId:string};
  const request={previewId:preview.previewId,rowId:'ssms-row-1',reuseSourceId:'owner'};
  const first=await call('database:registeredServersListDatabases',request,a) as {listId:string};
  let complete!: (value:unknown)=>void;
  let started!:()=>void;
  const began=new Promise<void>(resolve=>{started=resolve});
  let signal:AbortSignal|undefined;
  f.list.mockImplementationOnce((_owner,options)=>new Promise(resolve=>{signal=options.signal;complete=resolve;started();}));
  const requestId=randomUUID();
  const waiting=call('database:registeredServersListDatabases',{...request,requestId},a);
  const rejected=expect(waiting).rejects.toThrow(/cancelled or superseded/);
  await began;
  await expect(call('database:investigator:cancel',{requestId},b)).resolves.toBe(false);
  await expect(call('database:investigator:cancel',{requestId},a)).resolves.toBe(true);
  expect(signal?.aborted).toBe(true);
  complete({ownerId:'owner',databases:['NewA'],truncated:false,elapsedMs:1});
  await rejected;
  const apply=(listId:string)=>call('database:registeredServersApply',{previewId:preview.previewId,selections:[{rowId:request.rowId,database:'NewA',reuseSourceId:'owner',listId}]},a);
  await expect(apply(first.listId)).rejects.toThrow(/expired/);
  const second=await call('database:registeredServersListDatabases',request,a) as {listId:string};
  // Same server/login but different configured DB is a different authorized list context.
  f.settings.mockResolvedValueOnce({connections:[{...owner,database:'ChangedContext'}],defaultConnectionId:'owner'});
  await expect(apply(second.listId)).rejects.toThrow(/expired/);
  await call('database:registeredServersPreview',{automatic:true},a);
  await expect(apply(second.listId)).rejects.toThrow(/Refresh/);
  expect(f.save).not.toHaveBeenCalled();
});

it('uses an existing-profile registration as an explicit server anchor but rejects changed authentication before querying', async () => {
  const a=makeSender(1);
  f.readLocal.mockResolvedValueOnce({entries:[candidate('ssms-row-1','Existing')],warnings:[]});
  const preview=await call('database:registeredServersPreview',{automatic:true},a) as {previewId:string};
  const request={previewId:preview.previewId,rowId:'ssms-row-1',reuseSourceId:'owner'};
  f.settings.mockResolvedValueOnce({connections:[{...owner,authentication:{type:'sql',user:'Different'}}],defaultConnectionId:'owner'});
  await expect(call('database:registeredServersListDatabases',request,a)).rejects.toThrow(/changed/);
  expect(f.list).not.toHaveBeenCalled();
  const fetched=await call('database:registeredServersListDatabases',request,a) as {listId:string};
  expect(f.list).toHaveBeenCalledTimes(1);
  await expect(call('database:registeredServersApply',{previewId:preview.previewId,selections:[{rowId:request.rowId,database:'Existing',reuseSourceId:'owner',listId:fetched.listId}]},a)).rejects.toThrow(/changed/);
  expect(f.save).not.toHaveBeenCalled();
  await expect(call('database:registeredServersApply',{previewId:preview.previewId,selections:[{rowId:request.rowId,database:'NewA',reuseSourceId:'owner',listId:fetched.listId}]},a)).resolves.toMatchObject({profileIds:['new-a','new-b']});
});


it('switching to another server invalidates the prior list and prevents fallback bypass once server listing begins', async () => {
  const a=makeSender(1);
  f.readLocal.mockResolvedValueOnce({entries:[
    candidate('ssms-row-1','NewA'),
    {...candidate('ssms-row-2',null),server:'SYNTHETIC_TWO'}
  ],warnings:[]});
  const secondOwner={...owner,id:'owner2',name:'Owner 2',server:'SYNTHETIC_TWO'};
  f.settings.mockResolvedValue({connections:[owner,secondOwner],defaultConnectionId:'owner'});
  f.presence.mockResolvedValue({owner:true,owner2:true});
  const preview=await call('database:registeredServersPreview',{automatic:true},a) as {previewId:string};
  const first=await call('database:registeredServersListDatabases',{previewId:preview.previewId,rowId:'ssms-row-1',reuseSourceId:'owner'},a) as {listId:string};
  f.list.mockResolvedValueOnce({ownerId:'owner2',databases:['DbTwo'],truncated:false,elapsedMs:1});
  await call('database:registeredServersListDatabases',{previewId:preview.previewId,rowId:'ssms-row-2',reuseSourceId:'owner2'},a);
  const selection={rowId:'ssms-row-1',database:'NewA',reuseSourceId:'owner'};
  await expect(call('database:registeredServersApply',{previewId:preview.previewId,selections:[{...selection,listId:first.listId}]},a)).rejects.toThrow(/expired/);
  await expect(call('database:registeredServersApply',{previewId:preview.previewId,selections:[selection]},a)).rejects.toThrow(/Select a database/);
  expect(f.save).not.toHaveBeenCalled();
});

const newRegistration = () => ({...candidate('ssms-row-1',null),server:'NEW_SYNTHETIC'});
const fakePassword = 'synthetic password only';
async function newLoginPreview(event: IpcMainInvokeEvent) {
  f.readLocal.mockResolvedValueOnce({entries:[newRegistration()],warnings:[]});
  return await call('database:registeredServersPreview',{automatic:true},event) as {previewId:string};
}
function loginRequest(previewId:string,requestId=randomUUID()) {
  return {previewId,rowId:'ssms-row-1',user:'Reader',password:fakePassword,requestId};
}
function loginApply(previewId:string,listId:string,databases:string[]) {
  return {previewId,rowId:'ssms-row-1',listId,selections:databases.map(database=>({database}))};
}

it('new explicit login lists only registered server default context, holds no persisted credential, then confirms multiple exact databases once', async () => {
  const a=makeSender(1), b=makeSender(2);
  const {previewId}=await newLoginPreview(a);
  expect(f.listLogin).not.toHaveBeenCalled();
  await expect(call('database:registeredServersListDatabasesWithLogin',loginRequest(previewId),b)).rejects.toThrow(/Refresh/);
  await expect(call('database:registeredServersListDatabasesWithLogin',{...loginRequest(previewId),server:'ARBITRARY'},a)).rejects.toThrow(/registered server/);
  await expect(call('database:registeredServersListDatabasesWithLogin',{...loginRequest(previewId),user:'Different'},a)).rejects.toThrow(/Could not read/);
  expect(f.listLogin).not.toHaveBeenCalled();
  const input=loginRequest(previewId);
  const result=await call('database:registeredServersListDatabasesWithLogin',input,a) as {listId:string;databases:string[]};
  expect(input.password).toBe('');
  expect(f.listLogin).toHaveBeenCalledWith({server:'NEW_SYNTHETIC',encrypt:true,trustServerCertificate:false,user:'Reader',password:fakePassword},expect.objectContaining({signal:expect.any(AbortSignal)}));
  expect(JSON.stringify(result)).not.toContain(fakePassword);
  expect(result.databases).toEqual(['NewA','NewB']);
  expect(f.password).not.toHaveBeenCalled();
  expect(f.saveLogin).not.toHaveBeenCalled();
  await expect(call('database:registeredServersApplyWithLogin',loginApply(previewId,result.listId,['NewA']),b)).rejects.toThrow(/expired/);
  await expect(call('database:registeredServersApplyWithLogin',loginApply(previewId,result.listId,['Unlisted']),a)).rejects.toThrow(/distinct database/);
  await expect(call('database:registeredServersApplyWithLogin',loginApply(previewId,result.listId,['NewA','newa']),a)).rejects.toThrow(/distinct database/);
  expect(f.password).not.toHaveBeenCalled();
  await expect(call('database:registeredServersApplyWithLogin',loginApply(previewId,result.listId,['NewA','NewB']),a)).resolves.toMatchObject({profileIds:['fresh-owner','fresh-alias']});
  expect(f.saveLogin).toHaveBeenCalledTimes(1);
  expect(f.saveLogin.mock.calls[0]![0]).toMatchObject({server:'NEW_SYNTHETIC',authentication:{type:'sql',user:'Reader'},encrypt:true,trustServerCertificate:false,databases:[{database:'NewA'},{database:'NewB'}]});
  expect(f.password).toHaveBeenCalledTimes(1);
  expect(f.password).toHaveBeenCalledWith(expect.objectContaining({id:'fresh-owner',database:'NewA'}),fakePassword);
  await expect(call('database:registeredServersApplyWithLogin',loginApply(previewId,result.listId,['NewA']),a)).rejects.toThrow(/expired/);
});

it('cancel or revoke exact temporary login, including cancellation after list completion, prevents any store call', async () => {
  const a=makeSender(1),b=makeSender(2);
  const {previewId}=await newLoginPreview(a);
  const firstInput=loginRequest(previewId);
  const first=await call('database:registeredServersListDatabasesWithLogin',firstInput,a) as {listId:string};
  await expect(call('database:registeredServersRevokeLogin',{previewId,listId:first.listId},b)).resolves.toBe(false);
  await expect(call('database:registeredServersRevokeLogin',{previewId,listId:randomUUID()},a)).resolves.toBe(false);
  await expect(call('database:registeredServersRevokeLogin',{previewId,listId:first.listId},a)).resolves.toBe(true);
  await expect(call('database:registeredServersApplyWithLogin',loginApply(previewId,first.listId,['NewA']),a)).rejects.toThrow(/expired/);
  const secondInput=loginRequest(previewId);
  const second=await call('database:registeredServersListDatabasesWithLogin',secondInput,a) as {listId:string};
  await expect(call('database:investigator:cancel',{requestId:secondInput.requestId},a)).resolves.toBe(true);
  await expect(call('database:registeredServersApplyWithLogin',loginApply(previewId,second.listId,['NewA']),a)).rejects.toThrow(/expired/);
  let complete!:(value:unknown)=>void;let started!:()=>void;
  const began=new Promise<void>(resolve=>{started=resolve;});
  f.listLogin.mockImplementationOnce((_login,_opts)=>new Promise(resolve=>{complete=resolve;started();}));
  const pendingInput=loginRequest(previewId);
  const pending=call('database:registeredServersListDatabasesWithLogin',pendingInput,a);
  const rejected=expect(pending).rejects.toThrow(/cancelled or expired/);
  await began;
  await expect(call('database:registeredServersRevokeLogin',{previewId,requestId:pendingInput.requestId},a)).resolves.toBe(true);
  complete({databases:['NewA'],truncated:false,elapsedMs:1});
  await rejected;
  expect(f.password).not.toHaveBeenCalled();
  expect(f.saveLogin).not.toHaveBeenCalled();
});

it('temporary login has absolute expiry, refresh invalidates it, and driver failure messages cannot expose credentials', async () => {
  const a=makeSender(1);
  const {previewId}=await newLoginPreview(a);
  f.listLogin.mockRejectedValueOnce(new Error('driver error password='+fakePassword));
  await expect(call('database:registeredServersListDatabasesWithLogin',loginRequest(previewId),a)).rejects.toThrow('Could not read databases with the selected login.');
  expect(f.password).not.toHaveBeenCalled();
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const first=await call('database:registeredServersListDatabasesWithLogin',loginRequest(previewId),a) as {listId:string};
    vi.setSystemTime(new Date('2026-01-01T00:05:01Z'));
    await expect(call('database:registeredServersApplyWithLogin',loginApply(previewId,first.listId,['NewA']),a)).rejects.toThrow(/expired/);
  } finally { vi.useRealTimers(); }
  const second=await call('database:registeredServersListDatabasesWithLogin',loginRequest(previewId),a) as {listId:string};
  await newLoginPreview(a);
  await expect(call('database:registeredServersApplyWithLogin',loginApply(previewId,second.listId,['NewA']),a)).rejects.toThrow(/expired/);
  expect(f.password).not.toHaveBeenCalled();
  expect(f.saveLogin).not.toHaveBeenCalled();
});


it('certificate failure is sanitized and never automatically retries; explicitly confirmed trust stays bound to selected list and save', async () => {
  const a=makeSender(1), b=makeSender(2);
  f.readLocal.mockResolvedValueOnce({entries:[{...newRegistration(),encrypt:false,trustServerCertificate:true}],warnings:[]});
  const {previewId}=await call('database:registeredServersPreview',{automatic:true},a) as {previewId:string};
  const verified={encrypt:true,trustServerCertificate:false,acknowledgeRisk:false};
  const trust={encrypt:true,trustServerCertificate:true,acknowledgeRisk:true};
  const certError='DATABASE_TLS_CERTIFICATE_UNVERIFIED: SQL Server certificate could not be verified. Review the certificate or explicitly choose Trust Server Certificate if authorized.';
  f.listLogin.mockRejectedValueOnce(new Error(certError));
  await expect(call('database:registeredServersListDatabasesWithLogin',{...loginRequest(previewId),security:verified},a)).rejects.toThrow(certError);
  expect(f.listLogin).toHaveBeenCalledTimes(1);
  expect(f.listLogin.mock.calls[0]![0]).toMatchObject({encrypt:true,trustServerCertificate:false});
  await expect(call('database:registeredServersListDatabasesWithLogin',{...loginRequest(previewId),security:{...trust,acknowledgeRisk:false}},a)).rejects.toThrow(/explicit acknowledgement/);
  await expect(call('database:registeredServersListDatabasesWithLogin',{...loginRequest(previewId),security:{...trust,encrypt:false}},a)).rejects.toThrow(/registered server/);
  expect(f.listLogin).toHaveBeenCalledTimes(1);
  const listed=await call('database:registeredServersListDatabasesWithLogin',{...loginRequest(previewId),security:trust},a) as {listId:string};
  expect(f.listLogin).toHaveBeenCalledTimes(2);
  expect(f.listLogin.mock.calls[1]![0]).toMatchObject({encrypt:true,trustServerCertificate:true,confirmTrustServerCertificate:true});
  expect(f.password).not.toHaveBeenCalled();
  await expect(call('database:registeredServersApplyWithLogin',loginApply(previewId,listed.listId,['NewA']),b)).rejects.toThrow(/expired/);
  await expect(call('database:registeredServersApplyWithLogin',{...loginApply(previewId,listed.listId,['NewA']),security:verified},a)).rejects.toThrow();
  expect(f.saveLogin).not.toHaveBeenCalled();
  await expect(call('database:registeredServersApplyWithLogin',loginApply(previewId,listed.listId,['NewA','NewB']),a)).resolves.toMatchObject({profileIds:['fresh-owner','fresh-alias']});
  expect(f.saveLogin.mock.calls[0]![0]).toMatchObject({encrypt:true,trustServerCertificate:true,confirmTrustServerCertificate:true});
  expect(f.password).toHaveBeenCalledWith(expect.objectContaining({encrypt:true,trustServerCertificate:true}),fakePassword);
});

const nativeCandidate=()=>({...candidate('ssms-row-1',null),nativeSource:{sourceRelativePath:'Microsoft/SQL Server Management Studio/18.0/RegSrvr.xml',sourceSha256:'a'.repeat(64)},nativeCredentialHint:'saved'});
const nativePreview=async(a:IpcMainInvokeEvent)=>{
  f.readLocal.mockResolvedValue({entries:[nativeCandidate()],warnings:[]});
  return await call('database:registeredServersPreview',{automatic:true},a) as {previewId:string;entries:Array<Record<string,unknown>>};
};
it('native SSMS preview exposes capability only, deliberately lists exact named DBs, saves references without COS credentials',async()=>{
  const a=makeSender(1),b=makeSender(2),preview=await nativePreview(a);
  expect(preview.entries[0]).toMatchObject({nativeAvailable:true,nativeCredentialAvailable:true});
  expect(preview.entries[0]).not.toHaveProperty('nativeSource');
  expect(f.nativeList).not.toHaveBeenCalled();
  const request={previewId:preview.previewId,rowId:'ssms-row-1',requestId:randomUUID()};
  await expect(call('database:registeredServersListDatabasesWithSsms',request,b)).rejects.toThrow(/Refresh/);
  await expect(call('database:registeredServersListDatabasesWithSsms',{...request,server:'ARBITRARY'},a)).rejects.toThrow();
  const result=await call('database:registeredServersListDatabasesWithSsms',request,a) as {listId:string};
  expect(result).toMatchObject({databases:['NewA','NewB'],configuredDatabases:[]});
  const ref=f.nativeList.mock.calls[0]![0];
  expect(ref).toMatchObject({sourceSha256:'a'.repeat(64),server:'SYNTHETIC',username:'Reader',authentication:'sql'});
  const selection={previewId:preview.previewId,rowId:'ssms-row-1',listId:result.listId,selections:[{database:'NewA'},{database:'NewB'}]};
  await expect(call('database:registeredServersApplyWithSsms',selection,b)).rejects.toThrow(/expired/);
  await expect(call('database:registeredServersApplyWithSsms',{...selection,selections:[{database:'newa'}]},a)).rejects.toThrow(/distinct/);
  await expect(call('database:registeredServersApplyWithSsms',{...selection,selections:[{database:'NewA'},{database:'NewA'}]},a)).rejects.toThrow(/distinct/);
  await expect(call('database:registeredServersApplyWithSsms',selection,a)).resolves.toMatchObject({profileIds:['ssms-a','ssms-b']});
  expect(f.nativeValidate).toHaveBeenCalledWith(ref);
  expect(f.nativeSave).toHaveBeenCalledWith(ref,[{database:'NewA',name:'Server only · NewA'},{database:'NewB',name:'Server only · NewB'}]);
  await expect(call('database:registeredServersApplyWithSsms',selection,a)).rejects.toThrow(/expired/);
  expect(f.password).not.toHaveBeenCalled();expect(f.saveLogin).not.toHaveBeenCalled();expect(f.listLogin).not.toHaveBeenCalled();
});
it('native SSMS changed registration fails closed; supersede, revoke and expiry prevent applying lists',async()=>{
  const a=makeSender(1),preview=await nativePreview(a);
  const request={previewId:preview.previewId,rowId:'ssms-row-1',requestId:randomUUID()};
  const result=await call('database:registeredServersListDatabasesWithSsms',request,a) as {listId:string};
  const selection={previewId:preview.previewId,rowId:'ssms-row-1',listId:result.listId,selections:[{database:'NewA'}]};
  f.nativeValidate.mockRejectedValueOnce(new Error('DATABASE_SSMS_REFERENCE_CHANGED: secret driver text'));
  await expect(call('database:registeredServersApplyWithSsms',selection,a)).rejects.toThrow('DATABASE_SSMS_REFERENCE_CHANGED: The SSMS registration changed or is no longer available.');
  expect(f.nativeSave).not.toHaveBeenCalled();
  await expect(call('database:registeredServersRevokeSsmsList',{previewId:preview.previewId,listId:result.listId},a)).resolves.toBe(false);
  await expect(call('database:registeredServersApplyWithSsms',selection,a)).rejects.toThrow(/expired/);
  const next=await call('database:registeredServersListDatabasesWithSsms',{...request,requestId:randomUUID()},a) as {listId:string};
  const now=Date.now();const clock=vi.spyOn(Date,'now').mockReturnValue(now+301000);
  try {await expect(call('database:registeredServersApplyWithSsms',{...selection,listId:next.listId},a)).rejects.toThrow(/expired/);}finally{clock.mockRestore();}
  expect(f.nativeSave).not.toHaveBeenCalled();
});
it('native SSMS missing saved auth and unsupported broker do not fallback or leak driver errors',async()=>{
  const a=makeSender(1), preview=await nativePreview(a);
  const request={previewId:preview.previewId,rowId:'ssms-row-1',requestId:randomUUID()};
  f.nativeList.mockRejectedValueOnce(new Error('DATABASE_SSMS_SAVED_AUTH_UNAVAILABLE: secret'));
  await expect(call('database:registeredServersListDatabasesWithSsms',request,a)).rejects.toThrow(/^DATABASE_SSMS_SAVED_AUTH_UNAVAILABLE: SSMS saved authentication is unavailable\.$/);
  expect(f.listLogin).not.toHaveBeenCalled();expect(f.list).not.toHaveBeenCalled();
  f.nativeAvailable.mockResolvedValueOnce(false);
  await expect(call('database:registeredServersListDatabasesWithSsms',{...request,requestId:randomUUID()},a)).rejects.toThrow(/DATABASE_SSMS_NATIVE_UNAVAILABLE/);
  expect(f.nativeList).toHaveBeenCalledTimes(1);
});
it('native SSMS in-flight supersession and cancellation reject late results and completed list revoke prevents applying',async()=>{
  const a=makeSender(1),preview=await nativePreview(a);
  const request={previewId:preview.previewId,rowId:'ssms-row-1',requestId:randomUUID()};
  let signal:AbortSignal|undefined,resolveList:((value:unknown)=>void)|undefined;
  f.nativeList.mockImplementationOnce((_ref,options)=>new Promise(resolve=>{signal=options.signal;resolveList=resolve;}));
  const pending=call('database:registeredServersListDatabasesWithSsms',request,a);
  const rejected=expect(pending).rejects.toThrow(/cancelled or superseded/);
  await vi.waitFor(()=>expect(signal).toBeDefined());
  const next=await call('database:registeredServersListDatabasesWithSsms',{...request,requestId:randomUUID()},a) as {listId:string};
  expect(signal?.aborted).toBe(true);
  resolveList!({databases:['WrongServerDB'],truncated:false,elapsedMs:6});
  await rejected;
  await expect(call('database:registeredServersRevokeSsmsList',{previewId:preview.previewId,listId:next.listId},a)).resolves.toBe(true);
  await expect(call('database:registeredServersApplyWithSsms',{previewId:preview.previewId,rowId:'ssms-row-1',listId:next.listId,selections:[{database:'NewA'}]},a)).rejects.toThrow(/expired/);
  expect(f.nativeSave).not.toHaveBeenCalled();
});
