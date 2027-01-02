import type { DatabaseSettingsState } from '../../shared/database.js';
import type { DatabaseHealthGateResult, DatabaseIncidentHistoryResult, DatabaseLivePerformanceResult } from '../investigation/types.js';

export type OverviewTool = 'incident' | 'column' | 'live' | 'query-store' | 'deadlocks' | 'structure' | 'sql-code' | 'jobs' | 'storage' | 'explore' | 'connections';
type Reply<T> = { ok: true; data: T } | { ok: false; error: string };
export interface OverviewApi {
  readDatabaseHealthGate?: (id: string, requestId?:string) => Promise<Reply<DatabaseHealthGateResult>>;
  readDatabaseLivePerformance: (id: string, requestId?:string) => Promise<Reply<DatabaseLivePerformanceResult>>;
  captureDatabaseIncident: (id: string, requestId?:string) => Promise<Reply<DatabaseIncidentHistoryResult>>;
  cancelDatabaseInvestigation?:(requestId:string)=>Promise<Reply<boolean>>;
  readDatabaseIncidentHistory: (id: string) => Promise<Reply<DatabaseIncidentHistoryResult>>;
}
type Scope = { state: DatabaseSettingsState | null; connection: string };
type Busy = 'health' | 'capture' | 'history';
type Health = { capturedAt: string; elapsedMs: number; checks: DatabaseHealthGateResult['checks']; limitations: string[]; partial: boolean };
type ToolInfo = { title: string; en: string; icon: string; tone: string; tool: OverviewTool; description: string; descEn: string };
const tools: ToolInfo[] = [
  {title:'Tìm bảng / cột',en:'Find tables / columns',icon:'search',tone:'blue',tool:'explore',description:'Tên bảng, view hoặc procedure; xem dữ liệu và cấu trúc.',descEn:'Find tables, views and procedures; inspect data and schema.'},
  {title:'Tìm nguồn của cột',en:'Trace a field',icon:'route',tone:'purple',tool:'column',description:'Cột dữ liệu được đọc, tính và cập nhật từ đâu?',descEn:'Find where a field is read, calculated or written.'},
  {title:'Truy vấn chậm / bị chặn',en:'Slow or blocked requests',icon:'pulse',tone:'amber',tool:'live',description:'Kiểm tra phiên đang chạy, thời gian chờ và phiên chặn.',descEn:'Inspect running requests, waits and blockers.'},
  {title:'So sánh hai database',en:'Compare databases',icon:'compare',tone:'mint',tool:'structure',description:'Đối chiếu cấu trúc, bảng, index và mã SQL.',descEn:'Compare schema, tables, indexes and SQL code.'},
  {title:'Dung lượng & log',en:'Storage & transaction log',icon:'storage',tone:'blue',tool:'storage',description:'Xem phần đã cấp, đã dùng; tìm bảng chiếm nhiều chỗ.',descEn:'Review allocated and used space and largest tables.'},
  {title:'Lịch sử truy vấn chậm',en:'Query performance history',icon:'clock',tone:'purple',tool:'query-store',description:'Xem Query Store nếu máy chủ có lưu lịch sử.',descEn:'Read Query Store history where available.'}
];
const glyphs: Record<string,string> = {
  search:'<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/>',
  route:'<circle cx="5" cy="5" r="2"/><circle cx="19" cy="19" r="2"/><path d="M7 5h5a4 4 0 0 1 4 4v3a4 4 0 0 1-4 4H8m4-3-4 3 4 3"/>',
  pulse:'<path d="M2 12h5l3-7 4 14 3-7h5"/>',
  compare:'<path d="M4 7h15m-4-4 4 4-4 4M20 17H5m4-4-4 4 4 4"/>',
  storage:'<ellipse cx="12" cy="5.5" rx="8" ry="3"/><path d="M4 5.5v6c0 4 16 4 16 0v-6M4 11.5v6c0 4 16 4 16 0v-6"/>',
  clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l4 2"/>',
  camera:'<path d="M4 7h4l2-3h4l2 3h4a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2z"/><circle cx="12" cy="13" r="3.5"/>',
  arrow:'<path d="M5 12h14m-6-6 6 6-6 6"/>',
  check:'<path d="m5 12 4 4 10-10"/>',
  warn:'<path d="m12 3 10 18H2zM12 9v5m0 3h.01"/>',
  info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>',
  server:'<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01m4 0h6M11 7.5h6"/>'
};
function node<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag); e.className = cls; e.textContent = text; return e;
}
function icon(kind: string): HTMLElement {
  const holder = node('span','dbx-icon');
  holder.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+(glyphs[kind] ?? glyphs.info)+'</svg>';
  return holder;
}
function button(text: string, action: () => void, tone = '', symbol = ''): HTMLButtonElement {
  const b=node('button','dbx-button '+tone); b.type='button'; if(symbol)b.append(icon(symbol)); b.append(node('span','',text)); b.addEventListener('click',action); return b;
}
function date(value:string,language:'vi'|'en'='vi'):string { const d=new Date(value); return Number.isNaN(d.valueOf())?value:d.toLocaleString(language==='vi'?'vi-VN':'en-US'); }
function format(value:number|null):string {return value===null?'—':value.toLocaleString(undefined,{maximumFractionDigits:1});}
function stateOf(s:string):string {return s==='critical'?'critical':s==='attention'?'attention':s==='ok'?'ok':'unknown';}
const checkNames: Record<string, [string,string,OverviewTool]> = {
  runtime:['Phiên đang chạy','Current requests','live'],
  'storage-log':['Dung lượng log','Transaction log','storage'],
  'storage-data':['Dung lượng dữ liệu','Data storage','storage'],
  'storage-table-coverage':['Độ đầy đủ danh sách bảng','Table coverage','storage'],
  deadlocks:['Deadlock','Deadlocks','deadlocks'],
  jobs:['SQL Agent Jobs','SQL Agent jobs','jobs'],
  'query-store':['Lịch sử truy vấn','Query history','query-store'],
  'server-history':['Lịch sử máy chủ','Server history','incident']
};
export function createDatabaseOverview(mount: HTMLElement, historyMount: HTMLElement, api: OverviewApi, language: ()=> 'vi'|'en', go:(tool:OverviewTool)=>void) {
  const L=(vi:string,en:string)=>language()==='vi'?vi:en;
  let scope:Scope={state:null,connection:''}; let token=0; let busy:Busy|null=null; let health:Health|null=null;let activeRequestId='';let startedAt=0;let timer:ReturnType<typeof setInterval>|null=null;
  let history:DatabaseIncidentHistoryResult|null=null; let error=''; let message=''; let selectedSnapshot='';
  const profile=()=>scope.state?.settings.connections.find(p=>p.id===scope.connection);
  function setScope(next:Scope) {
    const before=profile(); const after=next.state?.settings.connections.find(p=>p.id===next.connection); const changed=next.connection!==scope.connection||before?.database!==after?.database||before?.server!==after?.server||before?.port!==after?.port||before?.instanceName!==after?.instanceName||JSON.stringify(before?.authentication)!==JSON.stringify(after?.authentication)||before?.encrypt!==after?.encrypt||before?.trustServerCertificate!==after?.trustServerCertificate||before?.accessMode!==after?.accessMode; scope=next;
    if(changed){invalidate();health=null;history=null;error='';message='';selectedSnapshot='';}
    render();
  }
  function clearTimer(){if(timer!==null)clearInterval(timer);timer=null;}
  function invalidate(){const req=activeRequestId;const cancellable=busy!=='history';token++;busy=null;activeRequestId='';clearTimer();if(req&&cancellable&&api.cancelDatabaseInvestigation)void api.cancelDatabaseInvestigation(req).catch(()=>undefined);}
  function done(){busy=null;activeRequestId='';clearTimer();}
  function begin(kind:Busy):{id:string;generation:number;requestId:string}|null {
    if(busy||!profile())return null;busy=kind;error='';message='';startedAt=Date.now();activeRequestId=window.crypto.randomUUID();const generation=++token;render();timer=setInterval(()=>{for(const area of [mount,historyMount]){const elapsed=area.querySelector('.dbx-elapsed');if(elapsed)elapsed.textContent=Math.floor((Date.now()-startedAt)/1000)+' s';}},250);return{generation,id:scope.connection,requestId:activeRequestId};
  }
  function current(request:{id:string;generation:number}){return token===request.generation&&scope.connection===request.id;}
  function fail(request:{id:string;generation:number},detail:string){if(!current(request))return;done();error=detail;render();}
  const valid=(value:{connection:string;database?:string},id:string,requireDatabase=false)=>value.connection===id&&(requireDatabase?!!value.database&&value.database.toLowerCase()===profile()?.database.toLowerCase():!value.database||value.database.toLowerCase()===profile()?.database.toLowerCase());
  function askRead():boolean{
    const p=profile(); if(!p)return false;
    return !/prod(uction)?|ch[ií]nh\s*th[uứ]c|live/i.test(p.name+' '+p.database) || window.confirm(L('Bạn đang chọn kết nối có tên gợi ý môi trường production. Thực hiện kiểm tra chỉ đọc trên đúng database này?','This connection name suggests production. Run a read-only check against this exact database?'));
  }
  async function runHealth(){
    if(!askRead())return;
    const request=begin('health');if(!request)return;
    try {
      if(api.readDatabaseHealthGate){
        const result=await api.readDatabaseHealthGate(request.id,request.requestId);if(!current(request))return;
        if(!result.ok){fail(request,result.error);return;}
        if(!valid(result.data,request.id,true)){fail(request,L('Kết quả không đúng kết nối đã yêu cầu.','The result belongs to another connection.'));return;}
        health={capturedAt:result.data.capturedAt,elapsedMs:result.data.elapsedMs,checks:result.data.checks,limitations:result.data.limitations,partial:result.data.checks.some(c=>c.status==='unavailable')};
      }else{
        const result=await api.readDatabaseLivePerformance(request.id,request.requestId);if(!current(request))return;
        if(!result.ok){fail(request,result.error);return;}
        if(!valid(result.data,request.id,true)){fail(request,L('Kết quả không đúng kết nối đã yêu cầu.','The result belongs to another connection.'));return;}
        const v=result.data;const count=v.incidentSessions.filter(s=>s.reasonMask!==0).length;
        health={capturedAt:v.capturedAt,elapsedMs:v.elapsedMs,partial:true,limitations:v.limitations,checks:[
          {id:'runtime',status:v.blockedRequestCount>0?'critical':count>0?'attention':'ok',summary:L(v.blockedRequestCount+' phiên bị chặn · '+count+' phiên cần rà soát',v.blockedRequestCount+' blocked requests · '+count+' incident sessions'),detail:L('Phiên đang chạy: '+v.activeRequestCount,'Active requests: '+v.activeRequestCount)},
          ...(['storage-log','deadlocks','jobs','query-store','server-history'] as const).map(id=>({id,status:'unavailable' as const,summary:L('Chưa kiểm tra trong lượt này','Not checked in this run'),detail:L('Bấm xem chi tiết để kiểm tra riêng.','Open details to run this check separately.')}))]};
      }
      done();render();
    }catch(e){fail(request,e instanceof Error?e.message:String(e));}
  }
  async function capture(){
    if(!askRead())return;
    const request=begin('capture');if(!request)return;
    try{
      const result=await api.captureDatabaseIncident(request.id,request.requestId); if(!current(request))return;
      if(!result.ok){fail(request,result.error);return;}
      if(!valid(result.data,request.id)){fail(request,L('Kết quả không đúng kết nối.','The result belongs to another connection.'));return;}
      if(result.data.snapshots.some(s=>!valid(s,request.id,true))){fail(request,L('Phát hiện ảnh chụp khác phạm vi kết nối.','A saved snapshot has a different connection scope.'));return;}
      history=result.data;selectedSnapshot=history.snapshots[0]?.id??'';done();message=L('Đã lưu ảnh chụp hiện trạng cục bộ.','Saved a local incident snapshot.');render();
    }catch(e){fail(request,e instanceof Error?e.message:String(e));}
  }
  async function loadHistory(){
    const request=begin('history');if(!request)return;
    try{const result=await api.readDatabaseIncidentHistory(request.id);if(!current(request))return;if(!result.ok){fail(request,result.error);return;}if(!valid(result.data,request.id)){fail(request,L('Kết quả không đúng kết nối.','The result belongs to another connection.'));return;}
      if(result.data.snapshots.some(s=>!valid(s,request.id,true))){fail(request,L('Phát hiện ảnh chụp khác phạm vi kết nối.','A saved snapshot has a different connection scope.'));return;}history=result.data;done();render();
    }catch(e){fail(request,e instanceof Error?e.message:String(e));}
  }
  function notice(parent:HTMLElement){
    if(busy){const box=node('div','dbx-notice dbx-busy');box.setAttribute('role','status');box.append(node('span','dbx-spinner'),node('span','',L(busy==='health'?'Đang kiểm tra các chỉ số chỉ đọc…':busy==='capture'?'Đang thu thập và lưu hiện trạng…':'Đang mở lịch sử…',busy==='health'?'Running read-only checks…':busy==='capture'?'Capturing and saving a snapshot…':'Loading history…')),node('span','dbx-elapsed',Math.floor((Date.now()-startedAt)/1000)+' s'),button(L(api.cancelDatabaseInvestigation&&busy!=='history'?'Dừng kiểm tra':'Bỏ qua kết quả',api.cancelDatabaseInvestigation&&busy!=='history'?'Stop check':'Ignore result'),()=>{const cancel=!!api.cancelDatabaseInvestigation&&busy!=='history';invalidate();message=cancel?L('Đã yêu cầu dừng. Kết quả muộn sẽ không được dùng.','Cancellation requested. Late results will not be used.'):L('Đã bỏ qua kết quả trên giao diện; yêu cầu đang chạy có thể kết thúc ở nền.','Ignored the result; the request may still complete in background.');render();},'quiet'));parent.append(box);}
    if(error){const box=node('div','dbx-notice is-error');box.setAttribute('role','alert');box.append(icon('warn'),node('span','',error));parent.append(box);}
    if(message){const box=node('div','dbx-notice');box.setAttribute('role','status');box.append(icon('info'),node('span','',message));parent.append(box);}
  }
  function healthCard(check:DatabaseHealthGateResult['checks'][number]): HTMLElement {
    const conf=checkNames[check.id]??[check.id,check.id,'incident'];const tone=stateOf(check.status);
    const card=node('article','dbx-check '+tone);
    const head=node('div','dbx-check-head');head.append(node('strong','',L(conf[0],conf[1])),node('span','dbx-status '+tone,L(tone==='ok'?'Ổn':tone==='critical'?'Nguy cấp':tone==='attention'?'Cần xem':'Chưa đo',tone==='ok'?'OK':tone==='critical'?'Critical':tone==='attention'?'Review':'Unavailable')));
    card.append(head,node('p','',check.summary),node('small','',check.detail),button(L('Xem chi tiết','Inspect'),()=>go(conf[2]),'quiet','arrow'));return card;
  }
  function renderOverview(){
    const p=profile();mount.replaceChildren();
    const hero=node('section','dbx-hero'+(health?' has-result':''));const intro=node('div','dbx-hero-intro');intro.append(node('div','dbx-eyebrow',L('TỔNG QUAN SQL SERVER','SQL SERVER OVERVIEW')),node('h2','',L('Database có vấn đề gì?','Is your database healthy?')),node('p','',L('Kiểm tra nhanh ngay cả khi bạn chưa biết nguyên nhân. Chỉ đọc, không thay đổi dữ liệu.','Check the database even before you know the cause. Read-only; no data changes.')));
    const actions=node('div','dbx-actions');const run=button(L('Kiểm tra tình trạng DB','Check database health'),()=>void runHealth(),'primary','pulse');const snap=button(L('Chụp hiện trạng','Capture snapshot'),()=>void capture(),'secondary','camera');run.disabled=!p||!!busy;snap.disabled=!p||!!busy;actions.append(run,snap);intro.append(actions);if(health){const counts=health.checks.reduce((a,c)=>{a[c.status]=(a[c.status]??0)+1;return a;},{} as Record<string,number>);const healthLine=node('div','dbx-hero-result');healthLine.append(node('span','dbx-status '+(counts.critical?'critical':counts.attention?'attention':counts.unavailable?'unknown':'ok'),L((counts.critical??0)+' nguy cấp · '+(counts.attention??0)+' cần xem',(counts.critical??0)+' critical · '+(counts.attention??0)+' to review')),node('span','dbx-status unknown',L((counts.unavailable??0)+' chưa đo',(counts.unavailable??0)+' unavailable')));intro.append(healthLine);}hero.append(intro);
    const scopeBox=node('div','dbx-hero-scope');scopeBox.append(icon('server'),node('strong','',p?.database??L('Chưa chọn database','Select a database')),node('span','',p?L('Mặc định chỉ kiểm tra đọc.','Read-only investigation.'):L('Thêm kết nối để bắt đầu.','Add a connection to begin.')));hero.append(scopeBox);mount.append(hero);
    notice(mount);
    const status=node('section','dbx-section');const title=node('div','dbx-section-head');title.append(node('h3','',L('Tình trạng & cảnh báo','Health and alerts')),node('span','dbx-subtle',health?L('Đo lúc ','Measured ')+date(health.capturedAt,language())+' · '+format(health.elapsedMs)+' ms':L('Chưa kiểm tra','Not checked')));status.append(title);
    if(health){const grid=node('div','dbx-check-grid');for(const c of health.checks)grid.append(healthCard(c));status.append(grid);if(health.partial||health.limitations.length){const limit=node('details','dbx-limitations');limit.append(node('summary','',L('Giới hạn của kết quả','Measurement limitations')));for(const line of health.limitations)limit.append(node('p','',line));if(health.partial)limit.append(node('p','',L('Có chỉ số chưa đo được; không thể kết luận toàn bộ DB an toàn.','Some checks are unavailable; this is not proof the whole database is healthy.')));status.append(limit);}}
    else {const grid=node('div','dbx-check-grid');for(const id of ['runtime','storage-log','deadlocks']){const conf=checkNames[id]!;const c=node('article','dbx-check unknown');const h=node('div','dbx-check-head');h.append(node('strong','',L(conf[0],conf[1])),node('span','dbx-status unknown',L('Chưa đo','Not checked')));c.append(h,node('p','',L('Kiểm tra để xem tình trạng hiện tại.','Run a check to see the current state.')));grid.append(c);}status.append(grid);}
    mount.append(status);
    const quick=node('section','dbx-section');const qhead=node('div','dbx-section-head');qhead.append(node('h3','',L('Bạn muốn làm gì?','What do you want to do?')),node('span','dbx-subtle',L('Chọn đúng công việc','Choose a task')));quick.append(qhead);const qgrid=node('div','dbx-tool-grid');for(const tool of tools){const item=button('',()=>go(tool.tool),'dbx-tool');item.replaceChildren();const badge=node('span','dbx-tool-icon '+tool.tone);badge.append(icon(tool.icon));const copy=node('span','dbx-tool-copy');copy.append(node('strong','',L(tool.title,tool.en)),node('small','',L(tool.description,tool.descEn)));item.append(badge,copy,icon('arrow'));qgrid.append(item);}quick.append(qgrid);mount.append(quick);
  }
  function renderHistory(){
    historyMount.replaceChildren();const head=node('div','dbx-section-head');const title=node('div');title.append(node('h2','',L('Lịch sử kiểm tra','Check history')),node('p','dbx-subtle',L('Ảnh chụp hiện trạng được lưu trên máy của bạn, theo từng kết nối.','Snapshots are saved locally, per connection.')));const refresh=button(L('Tải lịch sử','Load history'),()=>void loadHistory(),'primary','clock');refresh.disabled=!profile()||!!busy;head.append(title,refresh);historyMount.append(head);notice(historyMount);
    if(!history){historyMount.append(node('div','dbx-history-empty',L('Bấm Tải lịch sử để xem các lần chụp đã lưu. Không tự truy vấn.','Load local history to see saved snapshots. No automatic query.')));return;}
    if(!history.snapshots.length){historyMount.append(node('div','dbx-history-empty',L('Chưa có ảnh chụp cho kết nối này.','No saved snapshots for this connection.')));return;}
    for(const s of history.snapshots){const entry=node('details','dbx-history-entry');entry.open=selectedSnapshot===s.id;const summary=node('summary');summary.append(node('strong','',date(s.capturedAt,language())),node('span','dbx-status '+(s.summary.blockedRequestCount?'critical':'unknown'),L(s.summary.blockedRequestCount+' bị chặn',s.summary.blockedRequestCount+' blocked')));entry.append(summary);const details=node('div','dbx-history-summary');details.append(node('p','',s.database+' · '+L('Dung lượng ','Storage ')+format(s.summary.totalMb)+' MB · Log '+(s.summary.logUsedPercent===null?L('Không đo được','Unavailable'):format(s.summary.logUsedPercent)+'%')));for(const f of s.findings)details.append(node('p','',f.title+' — '+f.detail));if(!s.findings.length)details.append(node('p','',L('Không có cảnh báo được lưu. Không đồng nghĩa DB luôn an toàn.','No stored warning. This is not proof of permanent health.')));for(const l of s.limitations)details.append(node('small','',l));details.append(button(L('Mở điều tra sự cố','Open incident investigator'),()=>go('incident'),'quiet','arrow'));entry.append(details);historyMount.append(entry);}
  }
  function render(){renderOverview();renderHistory();}
  return {setScope,render,loadHistory,capture};
}
