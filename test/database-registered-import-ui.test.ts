import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type { DatabaseConnectionProfile,DatabaseSettingsState } from '../src/shared/database.js';
import type { RegisteredServerImportRow,RegisteredServerImportPreview } from '../src/main/database/registered-server-preview.js';
import { createRegisteredServersImport } from '../src/cos-erp-db/renderer/database-registered-import.js';

const seedProfile=(id:string):DatabaseConnectionProfile=>({id,name:id,server:'demo.invalid',database:'DEMO_ORIGINAL',provider:'sqlserver',accessMode:'full-access',encrypt:true,trustServerCertificate:false,authentication:{type:'sql',user:'demo'}});
const state:DatabaseSettingsState={settings:{connections:[seedProfile('owner-1'),seedProfile('owner-2')],defaultConnectionId:'owner-1'},passwordStored:{'owner-1':true,'owner-2':true},secureStorage:{available:true,detail:null}};
const row=(id:string,name:string,db:string|null,extra:Partial<RegisteredServerImportRow>={}):RegisteredServerImportRow=>({
 id,name,groupPath:['Demo'],server:'demo.invalid',database:db,authentication:'sql',username:'demo',status:'needs-credential',
 warnings:[],decision:'reuse-credential',credentialProfileIds:['owner-1'],identityProfileIds:['owner-1'],...extra
});
const fixture:RegisteredServerImportPreview&{previewId:string}={previewId:'e1579b91-8e13-4a0b-8576-9414a20e8864',groups:[],warnings:[],entries:[
 row('ssms-row-1','Registration A','DB_A',{suggestedName:'Registration A · DB_A'}),
 row('ssms-row-2','Registration B','DB_B',{credentialProfileIds:['owner-1','owner-2'],identityProfileIds:['owner-1','owner-2']}),
 row('ssms-row-3','Already exists','DEMO_ORIGINAL',{decision:'existing-profile',matchingProfileId:'owner-1'}),
 row('ssms-row-4','Unspecified DB',null,{decision:'needs-database'}),
 row('ssms-row-5','Windows auth','DB_WIN',{decision:'skipped',authentication:'windows',status:'unsupported',credentialProfileIds:[]}),
 row('ssms-row-6','Conflict','DB_CONFLICT',{decision:'conflict',credentialProfileIds:[]})
]};
let dom:JSDOM;
beforeEach(()=>{
 dom=new JSDOM('<main id="import"></main>',{url:'http://localhost',pretendToBeVisual:true});
 vi.stubGlobal('window',dom.window);vi.stubGlobal('document',dom.window.document);
 dom.window.HTMLElement.prototype.scrollIntoView=vi.fn();
});
afterEach(()=>{dom.window.close();vi.unstubAllGlobals();});
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
const button=(text:string)=>Array.from(document.querySelectorAll('button')).find(button=>(button.textContent?.includes(text)||button.getAttribute('aria-label')?.includes(text))) as HTMLButtonElement;
const checkbox=(name:string)=>document.querySelector(`input[type="checkbox"][aria-label="Chọn ${name}"]`) as HTMLInputElement;
function setup(fail=false){
 const openExisting=vi.fn(),manual=vi.fn(),applied=vi.fn();
 const api={
  previewDatabaseLocalRegisteredServers:vi.fn(async()=>({ok:true as const,data:{...fixture,sources:[{name:'Demo.regsrvr',modifiedAt:'2030-01-01'},{name:'Another.regsrvr',modifiedAt:'2029-01-01'}]}})),
  discoverDatabaseRegisteredServers:vi.fn(async()=>({ok:true as const,data:[{id:'opaque-file-id',name:'Demo.regsrvr',sizeBytes:1000,modifiedAt:'2030-01-01'}]})),
  previewDatabaseRegisteredServers:vi.fn(async()=>({ok:true as const,data:fixture})),
  listRegisteredServerDatabases:vi.fn(async()=>({ok:true as const,data:{databases:['DB_A','DB_NEW','DEMO_ORIGINAL'],truncated:false,listId:'server-list-token',ownerId:'owner-1'}})),
  applyDatabaseRegisteredServers:vi.fn(async()=>fail?{ok:false as const,error:'Refresh the preview'}:{ok:true as const,data:{state,profileIds:['new-a','new-b']}})
 };
 createRegisteredServersImport(document.getElementById('import')!,api,()=> 'vi',()=>state,openExisting,manual,applied);
 return {api,openExisting,manual,applied};
}
it('server click lists DB once using a single selected owner, then applies exact listed names and token only on final confirm',async()=>{
 const {api,applied}=setup();
 button('Lấy danh sách server đã đăng ký trong SSMS').click();await tick();
 expect(api.previewDatabaseLocalRegisteredServers).toHaveBeenCalledTimes(1);
 expect(api.listRegisteredServerDatabases).not.toHaveBeenCalled();
 button('Xem database').click();await tick();
 const owner=document.querySelector('select[aria-label="Thông tin xác thực server"]') as HTMLSelectElement;
 owner.value='owner-1';owner.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
 button('Lấy danh sách database').click();await tick();
 expect(api.listRegisteredServerDatabases).toHaveBeenCalledTimes(1);
 expect(api.listRegisteredServerDatabases).toHaveBeenCalledWith({previewId:fixture.previewId,rowId:'ssms-row-1',reuseSourceId:'owner-1'},expect.any(String));
 expect(checkbox('DB_A').checked).toBe(false);expect(checkbox('DB_NEW').checked).toBe(false);expect(checkbox('DEMO_ORIGINAL').disabled).toBe(true);
 checkbox('DB_A').click();checkbox('DB_NEW').click();
 button('Xem lại danh sách nhập').click();expect(api.applyDatabaseRegisteredServers).not.toHaveBeenCalled();
 expect(document.body.textContent).toContain('DB_NEW');
 button('Xác nhận nhập kết nối').click();await tick();
 expect(api.applyDatabaseRegisteredServers).toHaveBeenCalledWith({previewId:fixture.previewId,selections:[
  {rowId:'ssms-row-1',database:'DB_A',reuseSourceId:'owner-1',name:'Registration A · DB_A',listId:'server-list-token'},
  {rowId:'ssms-row-1',database:'DB_NEW',reuseSourceId:'owner-1',name:'Registration A · DB_NEW',listId:'server-list-token'}
 ]});expect(applied).toHaveBeenCalledWith(state,['new-a','new-b']);
});
it('failed apply keeps error and clears stale preview token; no success',async()=>{
 const {api,applied}=setup(true);button('Lấy danh sách server đã đăng ký trong SSMS').click();await tick();button('Xem database').click();await tick();
 const owner=document.querySelector('select[aria-label="Thông tin xác thực server"]') as HTMLSelectElement;owner.value='owner-1';owner.dispatchEvent(new dom.window.Event('change',{bubbles:true}));button('Lấy danh sách database').click();await tick();checkbox('DB_NEW').click();button('Xem lại danh sách nhập').click();button('Xác nhận nhập kết nối').click();await tick();
 expect(api.applyDatabaseRegisteredServers).toHaveBeenCalledTimes(1);expect(applied).not.toHaveBeenCalled();expect(document.body.textContent).toContain('Refresh the preview');expect(document.body.textContent).not.toContain('Đã lưu');expect(button('Tải lại danh sách server')).toBeTruthy();
});

it('no stored owner: password is entered only in native form, cleared immediately, server list is not persisted until confirm',async()=>{
 const api={previewDatabaseLocalRegisteredServers:vi.fn(async()=>({ok:true as const,data:{...fixture,entries:[row('fresh','Fresh server',null,{decision:'needs-credential',credentialProfileIds:[],identityProfileIds:[]})]}})),
 listRegisteredServerDatabasesWithLogin:vi.fn(async()=>({ok:true as const,data:{databases:['NEW_A','NEW_B'],truncated:false,elapsedMs:10,listId:'temp-list'}})),
 applyRegisteredServerDatabasesWithLogin:vi.fn(async()=>({ok:true as const,data:{state,profileIds:['new-a','new-b']}})),revokeRegisteredServerLogin:vi.fn(async()=>true)};
 const applied=vi.fn();createRegisteredServersImport(document.getElementById('import')!,api,()=> 'vi',()=>state,vi.fn(),vi.fn(),applied);
 button('Lấy danh sách server đã đăng ký trong SSMS').click();await tick();button('Xem database').click();await tick();
 const password=document.querySelector('input[type=password]') as HTMLInputElement;expect(password.autocomplete).toBe('new-password');expect(password.value).toBe('');password.value='synthetic-only-123';
 password.closest('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));expect(password.value).toBe('');await tick();
 expect(api.listRegisteredServerDatabasesWithLogin).toHaveBeenCalledWith({previewId:fixture.previewId,rowId:'fresh',user:'demo',password:'synthetic-only-123',security:{encrypt:true,trustServerCertificate:false,acknowledgeRisk:false}},expect.any(String));expect(document.body.textContent).not.toContain('synthetic-only-123');expect(api.applyRegisteredServerDatabasesWithLogin).not.toHaveBeenCalled();
 checkbox('NEW_A').click();checkbox('NEW_B').click();button('Xem lại danh sách nhập').click();expect(api.applyRegisteredServerDatabasesWithLogin).not.toHaveBeenCalled();button('Xác nhận nhập kết nối').click();await tick();
 expect(api.applyRegisteredServerDatabasesWithLogin).toHaveBeenCalledWith({previewId:fixture.previewId,rowId:'fresh',listId:'temp-list',selections:[{database:'NEW_A',name:'Fresh server · NEW_A'},{database:'NEW_B',name:'Fresh server · NEW_B'}]});expect(applied).toHaveBeenCalledTimes(1);
});
it('no owner: leaving temporary login revokes the exact token and hides password/list',async()=>{
 const api={previewDatabaseLocalRegisteredServers:vi.fn(async()=>({ok:true as const,data:{...fixture,entries:[row('fresh','Fresh server',null,{decision:'needs-credential',credentialProfileIds:[],identityProfileIds:[]})]}})),listRegisteredServerDatabasesWithLogin:vi.fn(async()=>({ok:true as const,data:{databases:['NEW_A'],truncated:false,elapsedMs:10,listId:'temp-list'}})),applyRegisteredServerDatabasesWithLogin:vi.fn(),revokeRegisteredServerLogin:vi.fn(async()=>true)};
 const ui=createRegisteredServersImport(document.getElementById('import')!,api,()=> 'vi',()=>state,vi.fn(),vi.fn(),vi.fn());button('Lấy danh sách server đã đăng ký trong SSMS').click();await tick();button('Xem database').click();const password=document.querySelector('input[type=password]') as HTMLInputElement;password.value='test-only';password.closest('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await tick();ui.cancel();expect(api.revokeRegisteredServerLogin).toHaveBeenCalledWith({previewId:fixture.previewId,listId:'temp-list'});expect(checkbox('NEW_A')).toBeNull();expect(api.applyRegisteredServerDatabasesWithLogin).not.toHaveBeenCalled();
});

it('existing matching profile without password opens existing credential editor instead of creating a duplicate temporary login',async()=>{
 const api={previewDatabaseLocalRegisteredServers:vi.fn(async()=>({ok:true as const,data:{...fixture,entries:[row('existing','Existing server','DEMO_ORIGINAL',{decision:'existing-profile',matchingProfileId:'owner-1',credentialProfileIds:[]})]}})),listRegisteredServerDatabasesWithLogin:vi.fn(),applyRegisteredServerDatabasesWithLogin:vi.fn()};const existing=vi.fn();createRegisteredServersImport(document.getElementById('import')!,api,()=> 'vi',()=>state,existing,vi.fn(),vi.fn());button('Lấy danh sách server đã đăng ký trong SSMS').click();await tick();button('Xem database').click();expect(document.querySelector('input[type=password]')).toBeNull();button('Mở kết nối có sẵn để bổ sung mật khẩu').click();expect(existing).toHaveBeenCalledWith('owner-1');expect(api.listRegisteredServerDatabasesWithLogin).not.toHaveBeenCalled();
});

it('leaving before submitting clears unsent native password input',async()=>{
 const api={previewDatabaseLocalRegisteredServers:vi.fn(async()=>({ok:true as const,data:{...fixture,entries:[row('fresh','Fresh server',null,{decision:'needs-credential',credentialProfileIds:[],identityProfileIds:[]})]}})),listRegisteredServerDatabasesWithLogin:vi.fn(),applyRegisteredServerDatabasesWithLogin:vi.fn()};const ui=createRegisteredServersImport(document.getElementById('import')!,api,()=> 'vi',()=>state,vi.fn(),vi.fn(),vi.fn());button('Lấy danh sách server đã đăng ký trong SSMS').click();await tick();button('Xem database').click();const password=document.querySelector('input[type=password]') as HTMLInputElement;password.value='synthetic-unsent';ui.cancel();expect(password.value).toBe('');expect(document.querySelector('input[type=password]')).toBeNull();expect(api.listRegisteredServerDatabasesWithLogin).not.toHaveBeenCalled();
});

it('risky registered certificate flag is never applied automatically; explicit Trust checkbox requires acknowledgement',async()=>{
 const api={previewDatabaseLocalRegisteredServers:vi.fn(async()=>({ok:true as const,data:{...fixture,entries:[row('fresh','Fresh server',null,{decision:'needs-credential',credentialProfileIds:[],identityProfileIds:[],trustServerCertificate:true})]}})),listRegisteredServerDatabasesWithLogin:vi.fn(async()=>({ok:true as const,data:{databases:['NEW_A'],truncated:false,elapsedMs:10,listId:'temp-list'}})),applyRegisteredServerDatabasesWithLogin:vi.fn()};createRegisteredServersImport(document.getElementById('import')!,api,()=> 'vi',()=>state,vi.fn(),vi.fn(),vi.fn());button('Lấy danh sách server đã đăng ký trong SSMS').click();await tick();button('Xem database').click();const trust=document.querySelector('input[aria-label="Trust Server Certificate"]') as HTMLInputElement;expect(trust.checked).toBe(false);const password=document.querySelector('input[type=password]') as HTMLInputElement;password.value='synthetic-cert';trust.click();password.closest('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));expect(api.listRegisteredServerDatabasesWithLogin).not.toHaveBeenCalled();(document.querySelector('input[aria-label="Tôi hiểu rủi ro chứng chỉ"]') as HTMLInputElement).click();password.closest('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await tick();expect(api.listRegisteredServerDatabasesWithLogin).toHaveBeenCalledWith({previewId:fixture.previewId,rowId:'fresh',user:'demo',password:'synthetic-cert',security:{encrypt:true,trustServerCertificate:true,acknowledgeRisk:true}},expect.any(String));expect(document.body.textContent).toContain('Trust Server Certificate: ON');
});

it('native saved SSMS server click lists DB without auth form or Trust; only selected exact names confirmed and broker reference saved',async()=>{
 const native={...row('local-native','Native saved',null,{decision:'needs-credential',credentialProfileIds:[],identityProfileIds:[],groupPath:['DatabaseEngineServerGroup','Local Server Groups'],nativeCredentialHint:'saved'}),nativeAvailable:true,nativeCredentialAvailable:true};
 const api={previewDatabaseLocalRegisteredServers:vi.fn(async()=>({ok:true as const,data:{...fixture,entries:[native]}})),listRegisteredServerDatabasesWithSsms:vi.fn(async()=>({ok:true as const,data:{databases:['NATIVE_A','NATIVE_B','EXISTING'],truncated:false,elapsedMs:25,listId:'native-list',configuredDatabases:['EXISTING']}})),applyRegisteredServerDatabasesWithSsms:vi.fn(async()=>({ok:true as const,data:{state,profileIds:['new-a','new-b']}})),revokeRegisteredServerSsmsList:vi.fn(async()=>true),listRegisteredServerDatabasesWithLogin:vi.fn()};const applied=vi.fn();createRegisteredServersImport(document.getElementById('import')!,api,()=> 'vi',()=>state,vi.fn(),vi.fn(),applied);button('Lấy danh sách server đã đăng ký trong SSMS').click();await tick();expect(api.listRegisteredServerDatabasesWithSsms).not.toHaveBeenCalled();expect(document.querySelectorAll('.dbx-registration-tree-group').length).toBe(2);button('Native saved').click();await tick();expect(api.listRegisteredServerDatabasesWithSsms).toHaveBeenCalledWith({previewId:fixture.previewId,rowId:'local-native'},expect.any(String));expect(document.querySelector('input[type=password]')).toBeNull();expect(document.querySelector('input[aria-label="Trust Server Certificate"]')).toBeNull();expect(checkbox('EXISTING').disabled).toBe(true);expect(checkbox('NATIVE_A').checked).toBe(false);checkbox('NATIVE_A').click();checkbox('NATIVE_B').click();button('Xem lại danh sách nhập').click();expect(api.applyRegisteredServerDatabasesWithSsms).not.toHaveBeenCalled();button('Xác nhận nhập kết nối').click();await tick();expect(api.applyRegisteredServerDatabasesWithSsms).toHaveBeenCalledWith({previewId:fixture.previewId,rowId:'local-native',listId:'native-list',selections:[{database:'NATIVE_A',name:'Native saved · NATIVE_A'},{database:'NATIVE_B',name:'Native saved · NATIVE_B'}]});expect(api.listRegisteredServerDatabasesWithLogin).not.toHaveBeenCalled();expect(applied).toHaveBeenCalledTimes(1);expect(document.body.textContent).toContain('COS không lưu mật khẩu');
});
it('native certificate error shows no login/Trust fallback and native saved-auth unavailable permits minimal explicit login',async()=>{
 const native={...row('local-native','Native saved',null,{decision:'needs-credential',credentialProfileIds:[],identityProfileIds:[],nativeCredentialHint:'saved'}),nativeAvailable:true,nativeCredentialAvailable:true};const list=vi.fn(async()=>({ok:false as const,error:'DATABASE_TLS_CERTIFICATE_UNVERIFIED: Review SSMS certificate.'}));const api={previewDatabaseLocalRegisteredServers:vi.fn(async()=>({ok:true as const,data:{...fixture,entries:[native]}})),listRegisteredServerDatabasesWithSsms:list,applyRegisteredServerDatabasesWithSsms:vi.fn(),listRegisteredServerDatabasesWithLogin:vi.fn(),applyRegisteredServerDatabasesWithLogin:vi.fn()};createRegisteredServersImport(document.getElementById('import')!,api,()=> 'vi',()=>state,vi.fn(),vi.fn(),vi.fn());button('Lấy danh sách server đã đăng ký trong SSMS').click();await tick();button('Native saved').click();await tick();expect(document.querySelector('input[type=password]')).toBeNull();expect(document.body.textContent).toContain('Kiểm tra kết nối trong SSMS');list.mockResolvedValueOnce({ok:false,error:'DATABASE_SSMS_SAVED_AUTH_UNAVAILABLE: SSMS saved authentication is unavailable.'});button('Tải lại database').click();await tick();expect(document.querySelector('input[type=password]')).toBeTruthy();expect(api.listRegisteredServerDatabasesWithLogin).not.toHaveBeenCalled();
});
it('native list token revoked when leaving before confirm',async()=>{
 const native={...row('local-native','Windows local',null,{decision:'skipped',authentication:'windows',username:null,status:'unsupported',credentialProfileIds:[],identityProfileIds:[],nativeCredentialHint:'windows'}),nativeAvailable:true,nativeCredentialAvailable:true};const api={previewDatabaseLocalRegisteredServers:vi.fn(async()=>({ok:true as const,data:{...fixture,entries:[native]}})),listRegisteredServerDatabasesWithSsms:vi.fn(async()=>({ok:true as const,data:{databases:['NATIVE_A'],truncated:false,elapsedMs:5,listId:'native-list',configuredDatabases:[]}})),applyRegisteredServerDatabasesWithSsms:vi.fn(),revokeRegisteredServerSsmsList:vi.fn(async()=>true)};const ui=createRegisteredServersImport(document.getElementById('import')!,api,()=> 'vi',()=>state,vi.fn(),vi.fn(),vi.fn());button('Lấy danh sách server đã đăng ký trong SSMS').click();await tick();button('Windows local').click();await tick();expect(checkbox('NATIVE_A')).toBeTruthy();ui.cancel();expect(api.revokeRegisteredServerSsmsList).toHaveBeenCalledWith({previewId:fixture.previewId,listId:'native-list'});expect(api.applyRegisteredServerDatabasesWithSsms).not.toHaveBeenCalled();
});
