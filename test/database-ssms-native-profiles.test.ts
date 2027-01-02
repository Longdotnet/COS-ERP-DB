import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import type { SsmsNativeReference } from '../src/shared/database.js';
vi.mock('electron',()=>({safeStorage:{isAsyncEncryptionAvailable:vi.fn(async()=>true),getSelectedStorageBackend:vi.fn(()=> 'gnome_libsecret')}}));
const {makeTempDir,removeTempDir}=await import('./helpers.js');
const {initDatabaseStore,resetDatabaseStoreForTests,saveDatabaseProfile,saveRegisteredSsmsProfiles,readDatabaseSettings}=await import('../src/main/database/store.js');
const {initDatabaseCredentials,resetDatabaseCredentialsForTests,getDatabasePassword,databasePasswordPresence,setDatabasePassword}=await import('../src/main/database/credentials.js');
const {resolveSqlServerProfile}=await import('../src/main/database/profiles.js');
let dir:string;
const ref:SsmsNativeReference={
 sourceRelativePath:'Microsoft/SQL Server Management Studio/RegSrvr.xml', sourceSha256:'a'.repeat(64),
 groupPath:['DatabaseEngineServerGroup','Synthetic'],name:'Fixture',server:'fixture.invalid',port:1444,
 authentication:'sql',username:'ExactUser',encrypt:true,trustServerCertificate:true
};
const selections=[{name:'Fixture A',database:'A'},{name:'Fixture B',database:'B'}];
beforeEach(async()=>{dir=await makeTempDir('cos-native-ref-');initDatabaseStore(dir);initDatabaseCredentials(dir);});
afterEach(async()=>{resetDatabaseStoreForTests();resetDatabaseCredentialsForTests();await removeTempDir(dir);});
describe('native SSMS reference profiles',()=>{
 it('atomically saves two read-only references, no alias or secret, resolver binds exact selected DB',async()=>{
  const saved=await saveRegisteredSsmsProfiles(ref,selections);
  expect(saved.profileIds).toHaveLength(2);
  for(const [i,profile] of saved.settings.connections.entries()){
   expect(profile).toMatchObject({accessMode:'read-only',authentication:{type:'ssms',user:'ExactUser',reference:ref}});
   expect(profile.credentialProfileId).toBeUndefined();
   expect(await getDatabasePassword(profile)).toBeNull();
   await expect(setDatabasePassword(profile,'synthetic-only')).rejects.toThrow(/remain with SSMS/);
   const resolved=await resolveSqlServerProfile(profile.id);
   expect(resolved.connection.authentication).toMatchObject({type:'ssms',reference:ref,database:selections[i]!.database});
   expect(JSON.stringify(resolved)).not.toContain('password');
  }
  expect(await databasePasswordPresence(saved.settings.connections)).toEqual(Object.fromEntries(saved.profileIds.map(id=>[id,false])));
  await expect(fs.stat(path.join(dir,'database-secrets.bin'))).rejects.toMatchObject({code:'ENOENT'});
 });
 it('keeps native reference immutable except label/default; rejects generic create, DB/endpoint/policy/owner edits',async()=>{
  const saved=await saveRegisteredSsmsProfiles(ref,selections);
  const profile=saved.settings.connections[1]!;
  const {provider:_provider,...draft}=profile;
  await expect(saveDatabaseProfile({...draft,id:undefined,name:'Forged native'})).rejects.toThrow(/confirmed registration import/);
  for(const change of [{database:'Wrong'},{server:'other.invalid'},{accessMode:'full-access'},{trustServerCertificate:false},{credentialProfileId:'other'},{authentication:{type:'sql',user:'Other'}}]){
   await expect(saveDatabaseProfile({...draft,...change})).rejects.toThrow();
  }
  const renamed=await saveDatabaseProfile({...draft,name:'New label',makeDefault:true});
  expect(renamed.settings.connections[1]).toEqual({...profile,name:'New label'});
  expect(renamed.settings.defaultConnectionId).toBe(profile.id);
 });
 it('rejects invalid source, duplicate/case-only DBs and existing identity atomically',async()=>{
  for(const change of [{sourceRelativePath:'../RegSrvr.xml'},{sourceSha256:'bad'},{username:null},{groupPath:[]}]){
   await expect(saveRegisteredSsmsProfiles({...ref,...change},selections)).rejects.toThrow();
  }
  await expect(saveRegisteredSsmsProfiles(ref,[...selections,{name:'C',database:'a'}])).rejects.toThrow(/already configured/);
  expect((await readDatabaseSettings()).connections).toEqual([]);
  await saveDatabaseProfile({name:'Manual',database:'A',server:ref.server,port:ref.port,encrypt:true,trustServerCertificate:false,authentication:{type:'sql',user:'ExactUser'}});
  await expect(saveRegisteredSsmsProfiles(ref,selections)).rejects.toThrow(/already configured/);
  expect((await readDatabaseSettings()).connections).toHaveLength(1);
 });
 it('does not silently replace a prior native reference when the source file changes',async()=>{
  const saved=await saveRegisteredSsmsProfiles(ref,selections);
  await expect(saveRegisteredSsmsProfiles({...ref,sourceSha256:'b'.repeat(64)},[{name:'Refreshed A',database:'a'}])).rejects.toThrow(/already configured/);
  expect(await readDatabaseSettings()).toEqual(saved.settings);
 });
 it('keeps native Windows identity separate from NTLM and stores no password',async()=>{
  const saved=await saveRegisteredSsmsProfiles({...ref,authentication:'windows',username:null},selections);
  expect(saved.settings.connections[0]?.authentication).toMatchObject({type:'ssms',user:'Windows',reference:{authentication:'windows',username:null}});
  expect(await getDatabasePassword(saved.settings.connections[0]!)).toBeNull();
 });
});
