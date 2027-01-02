import type { AppApi } from '../../preload/index.js';
import type { DatabaseProfileDraft, DatabaseSettingsState } from '../../shared/database.js';
import { $, el, icon, run, toast } from '../../renderer/dom.js';
import { ui } from '../../renderer/i18n.js';
import { databaseLanguage, setDatabaseLanguage, t } from './i18n.js';
import { initDatabaseExplorer, setDatabaseExplorerState, setDatabaseExplorerConnection } from './database-explorer.js';
import { initDatabaseGrowthDashboard, setDatabaseGrowthDashboardState, setDatabaseGrowthDashboardConnection } from './database-growth-dashboard.js';
import { initDatabaseInvestigator, setDatabaseInvestigatorState, setDatabaseInvestigatorConnection, setDatabaseInvestigatorVisible, openDatabaseInvestigatorTool } from './database-investigator.js';
import { createDatabaseOverview, type OverviewTool } from './database-overview.js';
import { createRegisteredServersImport } from './database-registered-import.js';
import './database-workspace.css';

const api = (window as Window & { api: AppApi }).api;

let state: DatabaseSettingsState | null = null;
let editorId: string | null = null;
let drafting = false;
let dirty = false;
type DatabaseWorkspaceView = 'overview' | 'investigate' | 'explore' | 'storage' | 'history' | 'connections';
let workspaceView: DatabaseWorkspaceView = 'overview';
let workspaceConnection = '';
let scopeTestGeneration = 0;
let scopeTestBusy = false;
const scopeResults = new Map<string,{database:string;elapsedMs:number;ok:boolean;time:number;profileIdentity:string}>();
function scopeIdentity(id:string):string{const profile=state?.settings.connections.find(p=>p.id===id);return profile?JSON.stringify(profile):'';}
let overview: ReturnType<typeof createDatabaseOverview> | null = null;
let registeredImport: ReturnType<typeof createRegisteredServersImport> | null = null;

function input(id: string, type = 'text', placeholder = ''): HTMLInputElement {
  const node = document.createElement('input');
  node.id = id;
  node.type = type;
  node.spellcheck = false;
  node.autocomplete = type === 'password' ? 'new-password' : 'off';
  if (placeholder) ui(node, 'placeholder', () => t(placeholder));
  return node;
}

function label(forId: string, text: string): HTMLLabelElement {
  const node = document.createElement('label');
  node.htmlFor = forId;
  ui(node, 'textContent', () => t(text));
  return node;
}

function button(id: string, text: string, primary = false): HTMLButtonElement {
  const node = document.createElement('button');
  node.id = id;
  node.type = 'button';
  node.className = primary ? 'btn is-primary' : 'btn';
  ui(node, 'textContent', () => t(text));
  return node;
}

function ensureDatabaseSurface(): HTMLElement {
  let mount = document.getElementById('cosErpDbSettingsMount');
  if (mount) return mount;

  const tabs = $('tabs');
  const tab = document.createElement('button');
  tab.type = 'button';
  tab.dataset.tab = 'database';
  const tabLabel = document.createElement('span');
  ui(tabLabel, 'textContent', () => t('Databases'));
  tab.append(icon('i-terminal'), tabLabel);
  const agentsTab = tabs.querySelector<HTMLElement>('[data-tab="settings"]');
  tabs.insertBefore(tab, agentsTab);

  const panel = document.createElement('section');
  panel.className = 'panel';
  panel.dataset.panel = 'database';
  mount = document.createElement('div');
  mount.id = 'cosErpDbSettingsMount';
  panel.append(mount);
  document.querySelector('main')!.append(panel);
  return mount;
}

function workspaceNavButton(view: DatabaseWorkspaceView, text: string): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button';
  node.dataset.databaseView = view;
  const navIcons: Record<string,string>={overview:'◈',explore:'⌕',investigate:'⊙',history:'◷',connections:'⚙'};
  node.append(el('span','dbx-nav-icon',navIcons[view]??'•'),el('span','',()=>t(text)));
  node.setAttribute('aria-current','false');
  node.addEventListener('click', () => showWorkspaceView(view));
  return node;
}

function paintLanguageButtons(): void {
  for (const node of document.querySelectorAll<HTMLButtonElement>('[data-database-language]')) {
    node.setAttribute('aria-pressed', String(node.dataset.databaseLanguage === databaseLanguage()));
  }
}

function showWorkspaceView(view: DatabaseWorkspaceView): void {
  workspaceView = view;
  for (const node of document.querySelectorAll<HTMLElement>('[data-database-view]')) {
    const selected=node.dataset.databaseView===view||(view==='storage'&&node.dataset.databaseView==='overview');
    node.classList.toggle('is-active',selected); node.setAttribute('aria-current',selected?'page':'false');
  }
  for (const node of document.querySelectorAll<HTMLElement>('[data-database-workspace-view]')) {
    node.hidden = node.dataset.databaseWorkspaceView !== view;
  }
  setDatabaseInvestigatorVisible(view==='investigate');
  if(view!=='connections')registeredImport?.cancel();
  if(view==='overview'||view==='history')overview?.render();
}

function openOverviewTool(tool: OverviewTool): void {
  if(tool==='explore'||tool==='storage'||tool==='connections'){showWorkspaceView(tool);return;}
  showWorkspaceView('investigate');openDatabaseInvestigatorTool(tool);
}
function renderScope(): void {
  const select=document.getElementById('databaseWorkspaceScope') as HTMLSelectElement|null;
  if(!select)return; const profiles=state?.settings.connections??[];
  const valid=profiles.some(p=>p.id===workspaceConnection);
  if(!valid)workspaceConnection=state?.settings.defaultConnectionId??profiles[0]?.id??'';
  select.replaceChildren();
  if(!profiles.length){const opt=document.createElement('option');opt.value='';opt.textContent=t('No saved connections');select.append(opt);}
  for(const p of profiles){const opt=document.createElement('option');opt.value=p.id;opt.textContent=p.name+' · '+p.database;select.append(opt);}
  select.value=workspaceConnection;select.disabled=!profiles.length;
  const profile=profiles.find(p=>p.id===workspaceConnection);
  const scopeName=document.getElementById('databaseWorkspaceScopeName')!;
  scopeName.textContent=profile?profile.database:t('No database selected');
  scopeName.title=profile?.server??'';
  const mode=document.getElementById('databaseWorkspaceScopeMode')!;
  mode.textContent=!profile?t('No database selected'):profile.accessMode==='full-access'?t('Grid editing enabled'):t('Read-only');
  mode.className='dbx-status '+(!profile?'unknown':profile.accessMode==='full-access'?'attention':'ok');
  const status=document.getElementById('databaseWorkspaceScopeStatus')!;
  const previousTest=scopeResults.get(workspaceConnection);const tested=previousTest?.profileIdentity===scopeIdentity(workspaceConnection)?previousTest:undefined;
  status.className='dbx-status '+(tested?(tested.ok?'ok':'critical'):'unknown');
  status.textContent=scopeTestBusy?t('Testing connection…'):tested?(tested.ok?t('Connected')+' · '+tested.elapsedMs+' ms':t('Connection test failed.')):t('Connection not verified');
  status.title=tested?new Date(tested.time).toLocaleString():'';
  const test=document.getElementById('databaseWorkspaceScopeTest') as HTMLButtonElement;test.disabled=!profile||scopeTestBusy;
}
function setWorkspaceScope(id:string, source?:string): void {
  if(!state?.settings.connections.some(p=>p.id===id))return;
  const changed=workspaceConnection!==id;
  if(changed){scopeTestGeneration++;scopeTestBusy=false;}
  workspaceConnection=id;
  if(source!=='explorer')setDatabaseExplorerConnection(id);
  if(source!=='growth')setDatabaseGrowthDashboardConnection(id);
  if(source!=='investigator')setDatabaseInvestigatorConnection(id);
  overview?.setScope({state,connection:id});renderScope();if(changed)document.getElementById('cosErpDbSettingsMount')?.scrollIntoView?.({block:'start'});
}
async function testWorkspaceScope():Promise<void>{
  if(!workspaceConnection||scopeTestBusy)return;
  const id=workspaceConnection, generation=++scopeTestGeneration, checkedIdentity=scopeIdentity(id);
  scopeTestBusy=true;renderScope();
  try{
    const tested=await run(api.testDatabaseConnection(id));
    if(generation!==scopeTestGeneration||workspaceConnection!==id||checkedIdentity!==scopeIdentity(id))return;
    const profile=state?.settings.connections.find(p=>p.id===id);
    const verified=!!tested&&tested.connection===id&&tested.database.toLowerCase()===profile?.database.toLowerCase();
    scopeResults.set(id,{ok:verified,database:tested?.database??'',elapsedMs:tested?.elapsedMs??0,time:Date.now(),profileIdentity:checkedIdentity});
  }finally{if(generation===scopeTestGeneration){scopeTestBusy=false;renderScope();if(state)renderProfileList(state,editorId,drafting);}}
}
function buildDatabaseSettings(): void {
  const mount = ensureDatabaseSurface();
  if (mount.childElementCount > 0) return;

  const pane = el('div', 'pane');
  pane.classList.add('database-settings-pane');

  const workspaceHeader = el('section', 'database-workspace-header');
  const workspaceCopy = el('div');
  workspaceCopy.append(
    el('h2', '', () => t('Database control center')),
    el('p', '', () => t('Inspect, compare and trace evidence on your selected database.'))
  );
  const languageSwitch = el('div', 'database-language-switch');
  const english = document.createElement('button');
  english.type = 'button';
  english.dataset.databaseLanguage = 'en';
  english.textContent = 'English';
  const vietnamese = document.createElement('button');
  vietnamese.type = 'button';
  vietnamese.dataset.databaseLanguage = 'vi';
  vietnamese.textContent = 'Tiếng Việt';
  for (const languageButton of [english, vietnamese]) {
    languageButton.addEventListener('click', () => {
      setDatabaseLanguage(languageButton.dataset.databaseLanguage === 'vi' ? 'vi' : 'en');
      paintLanguageButtons();renderScope();overview?.render();registeredImport?.render();
    });
  }
  languageSwitch.append(english, vietnamese);
  workspaceHeader.append(workspaceCopy, languageSwitch);
  const scopeBar=el('div','dbx-scope-bar');
  const scopeInfo=el('div','dbx-scope-info');
  const scopeLabel=el('label','',()=>t('Current connection'));scopeLabel.setAttribute('for','databaseWorkspaceScope');
  const scopeSelect=document.createElement('select');scopeSelect.id='databaseWorkspaceScope';scopeSelect.addEventListener('change',()=>setWorkspaceScope(scopeSelect.value));scopeInfo.append(scopeLabel,scopeSelect);
  const scopeIdentity=el('div','dbx-scope-identity');const scopeName=el('strong');scopeName.id='databaseWorkspaceScopeName';const mode=el('span','dbx-status ok');mode.id='databaseWorkspaceScopeMode';const connectionStatus=el('span','dbx-status unknown');connectionStatus.id='databaseWorkspaceScopeStatus';scopeIdentity.append(scopeName,mode,connectionStatus);
  const scopeTest=button('databaseWorkspaceScopeTest','Test Connection');scopeTest.addEventListener('click',()=>void testWorkspaceScope());scopeBar.append(scopeInfo,scopeIdentity,scopeTest);

  const workspaceNav = el('nav', 'database-workspace-nav');
  workspaceNav.setAttribute('aria-label', 'Database workspace');
  workspaceNav.append(
    workspaceNavButton('overview', 'Overview'),
    workspaceNavButton('explore', 'Find tables & columns'),
    workspaceNavButton('investigate', 'Investigate'),
    workspaceNavButton('history', 'Check history'),
    workspaceNavButton('connections', 'Connections')
  );

  const overviewView=el('div','database-workspace-view dbx-overview-view');overviewView.dataset.databaseWorkspaceView='overview';
  const historyView=el('div','database-workspace-view dbx-history-view');historyView.dataset.databaseWorkspaceView='history';
  const investigatorView = el('div', 'database-workspace-view');
  investigatorView.dataset.databaseWorkspaceView = 'investigate';
  const investigatorMount = el('div', 'database-investigator-mount');
  investigatorView.append(investigatorMount);

  const explorerView = el('div', 'database-workspace-view');
  explorerView.dataset.databaseWorkspaceView = 'explore';
  const growthMount = el('div', 'database-growth-mount');
  const explorerMount = el('div', 'database-explorer-mount');
  explorerView.append(explorerMount);

  const storageView = el('div', 'database-workspace-view');
  storageView.dataset.databaseWorkspaceView = 'storage';
  const storageBack=button('databaseStorageBack','Back to overview');storageBack.addEventListener('click',()=>showWorkspaceView('overview'));storageView.append(storageBack,growthMount);

  const connectionsView = el('div', 'database-workspace-view database-connections-view');
  connectionsView.dataset.databaseWorkspaceView = 'connections';
  const row = el('div', 'database-connections-head');
  const text = el('span', 'setting-text');
  text.append(el('b', '', () => t('SQL Server connections')), el('em', '', () => t('Stored locally. ChatGPT can use the Core database tool for read-only queries.')));
  row.append(text, button('databaseAdd', 'Add SQL Server', true));

  const profileList = el('div', 'database-profile-list');
  profileList.id = 'databaseProfileList';
  ui(profileList, 'aria-label', () => t('Saved SQL Server connections'));

  const editor = el('div', 'field');
  editor.id = 'databaseEditor';
  editor.classList.add('database-editor');
  const editorHead = el('div', 'database-editor-head');
  const editorTitle = el('h2');
  editorTitle.id = 'databaseEditorTitle';
  const editorHelp = el('p', '', () => t('Fill in the connection details, then save or test the connection.'));
  editorHead.append(editorTitle, editorHelp);
  const name = input('databaseName', 'text', 'LinkQ Test');
  const server = input('databaseServer', 'text', 'localhost or sqlserver.company.local');
  const serverHint = el('p', 'hint', () => t('If SSMS shows server,port, put the host in Server and the number in Port.'));
  const database = input('databaseNameValue', 'text', 'L80LINKQ.TEST');
  const authentication = document.createElement('select');
  authentication.id = 'databaseAuthentication';
  for (const [value, textValue] of [['sql', 'SQL Server Authentication'], ['ntlm', 'NTLM / Windows credentials']] as const) {
    const option = document.createElement('option');
    option.value = value;
    ui(option, 'textContent', () => t(textValue));
    authentication.append(option);
  }
  const user = input('databaseUser');
  const domainField = document.createElement('div');
  domainField.id = 'databaseDomainField';
  const domain = input('databaseDomain');
  domainField.append(label('databaseDomain', 'Domain'), domain);
  const password = input('databasePassword', 'password', 'Enter password');
  const passwordState = el('p', 'hint');
  passwordState.id = 'databasePasswordState';
  const port = input('databasePort', 'number', '1433 (optional)');
  port.className = 'num';
  port.min = '1'; port.max = '65535'; port.step = '1';
  const instanceName = input('databaseInstance', 'text', 'Optional, e.g. SQLEXPRESS');

  const accessMode = document.createElement('select');
  accessMode.id = 'databaseAccessMode';
  for (const [value, textValue] of [['read-only', 'Read-only'], ['full-access', 'Full access']] as const) {
    const option = document.createElement('option');
    option.value = value;
    ui(option, 'textContent', () => t(textValue));
    accessMode.append(option);
  }
  const accessModeHint = el('p', 'hint');
  accessModeHint.id = 'databaseAccessModeHint';

  const encryptRow = document.createElement('label');
  encryptRow.className = 'setting';
  const encryptText = el('span', 'setting-text');
  encryptText.append(
    el('b', '', () => t('Encrypt connection')),
    el('em', '', () => t('Use TLS for traffic between this app and SQL Server. Recommended for new connections.'))
  );
  const encryptInput = input('databaseEncrypt', 'checkbox');
  encryptRow.append(encryptText, encryptInput);

  const trustRow = document.createElement('label');
  trustRow.className = 'setting';
  const trustText = el('span', 'setting-text');
  trustText.append(
    el('b', '', () => t('Trust server certificate')),
    el('em', '', () => t('Skip certificate-chain validation. Use only for servers whose certificate you trust another way.'))
  );
  const trustInput = input('databaseTrustServerCertificate', 'checkbox');
  trustRow.append(trustText, trustInput);

  const defaultRow = document.createElement('label');
  defaultRow.className = 'setting';
  const defaultText = el('span', 'setting-text');
  defaultText.append(el('b', '', () => t('Default connection')), el('em', '', () => t('Used when the model omits the connection id.')));
  const defaultInput = input('databaseDefault', 'checkbox');
  defaultRow.append(defaultText, defaultInput);

  const status = el('p', 'hint');
  status.id = 'databaseStatus';
  status.setAttribute('role', 'status');
  const actions = el('div', 'step-actions');
  actions.append(button('databaseTest', 'Test Connection'), button('databaseSave', 'Save', true), button('databaseRemove', 'Remove'));

  editor.append(
    editorHead,
    label('databaseName', 'Name'), name,
    label('databaseServer', 'Server'), server, serverHint,
    label('databaseNameValue', 'Database'), database,
    label('databaseAuthentication', 'Authentication'), authentication,
    label('databaseUser', 'User'), user,
    domainField,
    label('databasePassword', 'Password'), password, passwordState,
    label('databasePort', 'Port'), port,
    label('databaseInstance', 'Instance name'), instanceName,
    label('databaseAccessMode', 'Database access'), accessMode, accessModeHint,
    encryptRow, trustRow,
    defaultRow, status, actions
  );
  const importMount=el('section','dbx-section dbx-import');
  connectionsView.append(row, importMount, profileList, editor);
  registeredImport=createRegisteredServersImport(importMount,api,databaseLanguage,()=>state,id=>{editorId=id;drafting=false;dirty=false;if(state)loadEditor(state);editor.scrollIntoView({block:'nearest'});},entry=>{editorId=null;drafting=true;dirty=false;if(state)loadEditor(state);setValue('databaseName',entry.name);setValue('databaseServer',entry.server);setValue('databaseNameValue',entry.database??'');setValue('databaseAuthentication','sql');setValue('databaseUser',entry.username??'');setValue('databasePort',entry.port===undefined?'':String(entry.port));setValue('databaseInstance',entry.instanceName??'');setValue('databaseAccessMode','read-only');$<HTMLInputElement>('databaseEncrypt').checked=entry.encrypt??true;$<HTMLInputElement>('databaseTrustServerCertificate').checked=false;$<HTMLInputElement>('databaseDefault').checked=false;dirty=true;$('databaseStatus').textContent='';editor.scrollIntoView({block:'nearest'});$<HTMLInputElement>(entry.database?'databasePassword':'databaseNameValue').focus();},(next,ids)=>{state=next;loadEditor(next);if(ids[0])setWorkspaceScope(ids[0]);});
  const stickyScope=el('div','dbx-sticky-scope');stickyScope.append(scopeBar,workspaceNav);
  pane.append(workspaceHeader, stickyScope, overviewView, investigatorView, explorerView, storageView, historyView, connectionsView);
  mount.append(pane);
  initDatabaseInvestigator(investigatorMount);
  initDatabaseGrowthDashboard(growthMount);
  initDatabaseExplorer(explorerMount);
  overview=createDatabaseOverview(overviewView,historyView,api,databaseLanguage,openOverviewTool);
  overview.setScope({state,connection:workspaceConnection});
  paintLanguageButtons();renderScope();
  showWorkspaceView(workspaceView);
}

function authenticationFields(): void {
  $('databaseDomainField').hidden = $<HTMLSelectElement>('databaseAuthentication').value !== 'ntlm';
}

function accessModeHelp(): void {
  const mode = $<HTMLSelectElement>('databaseAccessMode').value;
  const hint = $('databaseAccessModeHint');
  ui(hint, 'textContent', () => mode === 'full-access'
    ? t('Full access enables guarded inline cell editing in Object Explorer. ChatGPT database queries remain read-only and raw SQL writes are not exposed.')
    : t('The database tool is read-only for this profile. For production, also use a SQL Server login with SELECT-only permissions so the database itself enforces the boundary.'));
  hint.classList.toggle('is-warn', mode === 'full-access');
}

function setValue(id: string, value: string): void {
  const control = $<HTMLInputElement | HTMLSelectElement>(id);
  if (document.activeElement !== control || !dirty) control.value = value;
}

function connectionEndpoint(profile: DatabaseSettingsState['settings']['connections'][number]): string {
  if (profile.port !== undefined) return `${profile.server},${profile.port}`;
  if (profile.instanceName) return `${profile.server}\\${profile.instanceName}`;
  return profile.server;
}

function renderProfileList(next: DatabaseSettingsState, selectedId: string | null, creating: boolean): void {
  const list = $('databaseProfileList');
  const cards: HTMLElement[] = [];

  if (creating) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'database-profile-card is-active is-draft';
    card.dataset.profileId = '';
    card.setAttribute('aria-pressed', 'true');
    const copy = el('span', 'database-profile-copy');
    copy.append(el('strong', '', () => t('New SQL Server connection')), el('small', '', () => t('Fill in the details below to create a connection.')));
    const badges = el('span', 'database-profile-badges');
    badges.append(el('span', 'database-profile-badge is-draft', () => t('Not saved yet')));
    card.append(copy, badges);
    cards.push(card);
  }

  const groups=new Map<string,HTMLDetailsElement>();
  for (const profile of next.settings.connections) {
    const card = document.createElement('button');
    const selected = !creating && profile.id === selectedId;
    card.type = 'button';
    card.className = `database-profile-card${selected ? ' is-active' : ''}`;
    card.dataset.profileId = profile.id;
    card.setAttribute('aria-pressed', String(selected));
    const copy = el('span', 'database-profile-copy');
    const meta = el('small');
    meta.textContent = profile.database;
    copy.append(el('strong', '', profile.name), meta);
    const badges = el('span', 'database-profile-badges');
    if (next.settings.defaultConnectionId === profile.id) badges.append(el('span', 'database-profile-badge is-default', () => t('Default')));
    badges.append(el('span', `database-profile-badge ${profile.accessMode === 'full-access' ? 'is-full-access' : 'is-read-only'}`, () => profile.accessMode==='full-access'?(databaseLanguage()==='vi'?'Cho phép sửa dữ liệu':'Editing allowed'):t('Read-only')));
    badges.append(el('span', 'database-profile-badge is-password', () => profile.authentication.type==='ssms'?(databaseLanguage()==='vi'?'Liên kết SSMS':'SSMS linked'):(databaseLanguage()==='vi'?(next.passwordStored[profile.id]?'Có thông tin đăng nhập':'Thiếu thông tin đăng nhập'):(next.passwordStored[profile.id]?'Credentials available':'Missing credentials'))));
    const tested=scopeResults.get(profile.id);const verified=tested?.profileIdentity===JSON.stringify(profile)?tested:undefined;badges.append(el('span','database-profile-badge '+(verified?(verified.ok?'is-read-only':'is-full-access'):''),()=>verified?(verified.ok?(databaseLanguage()==='vi'?'Đã kiểm tra kết nối':'Connection tested'):(databaseLanguage()==='vi'?'Kết nối lỗi':'Connection failed')):(databaseLanguage()==='vi'?'Chưa kiểm tra kết nối':'Connection not tested')));
    card.append(copy, badges);
    const auth=profile.authentication;const key=JSON.stringify([profile.server.toLowerCase(),profile.port??null,profile.instanceName?.toLowerCase()??null,auth.type,auth.user,auth.type==='ntlm'?auth.domain:null,auth.type==='ssms'?auth.reference.groupPath:null,auth.type==='ssms'?auth.reference.name:null,profile.encrypt,profile.trustServerCertificate]);let group=groups.get(key);if(!group){group=el('details','database-profile-group') as HTMLDetailsElement;group.open=true;const summary=el('summary');summary.append(el('strong','',connectionEndpoint(profile)),el('small','',(auth.type==='ssms'?auth.reference.name+' · SSMS':auth.user)+' · '+(databaseLanguage()==='vi'?'Database đã lưu':'Saved databases')));group.append(summary);groups.set(key,group);cards.push(group);}group.append(card);
  }
  for(const group of groups.values()){const count=group.querySelectorAll('.database-profile-card').length;group.querySelector('summary')?.append(el('span','database-profile-badge',count+' DB'));}
  list.replaceChildren(...cards);
}

function loadEditor(next: DatabaseSettingsState): void {
  setDatabaseInvestigatorState(next);
  setDatabaseGrowthDashboardState(next);
  setDatabaseExplorerState(next);
  state=next;renderScope();if(workspaceConnection)setWorkspaceScope(workspaceConnection);else overview?.setScope({state,connection:''});
  const profiles = next.settings.connections;
  if (!drafting && (!editorId || !profiles.some(profile => profile.id === editorId))) {
    editorId = next.settings.defaultConnectionId ?? profiles[0]?.id ?? null;
  }
  const profile = drafting ? undefined : profiles.find(candidate => candidate.id === editorId);
  if (!dirty) {
    setValue('databaseName', profile?.name ?? '');
    setValue('databaseServer', profile?.server ?? '');
    setValue('databaseNameValue', profile?.database ?? '');
    setValue('databaseAuthentication', profile?.authentication.type ?? 'sql');
    setValue('databaseUser', profile?.authentication.user ?? '');
    setValue('databaseDomain', profile?.authentication.type === 'ntlm' ? profile.authentication.domain : '');
    setValue('databasePort', profile?.port === undefined ? '' : String(profile.port));
    setValue('databaseInstance', profile?.instanceName ?? '');
    setValue('databaseAccessMode', profile?.accessMode ?? 'read-only');
    $<HTMLInputElement>('databaseEncrypt').checked = profile?.encrypt ?? true;
    $<HTMLInputElement>('databaseTrustServerCertificate').checked = profile?.trustServerCertificate ?? false;
    $<HTMLInputElement>('databaseDefault').checked = profile
      ? next.settings.defaultConnectionId === profile.id
      : profiles.length === 0;
    $<HTMLInputElement>('databasePassword').value = '';
  }
  authenticationFields();
  accessModeHelp();

  const creating = drafting || !profile;
  renderProfileList(next, editorId, creating);registeredImport?.render();
  ui($('databaseEditorTitle'), 'textContent', () => creating ? t('New SQL Server connection') : profile!.name);

  const native=profile?.authentication.type==='ssms';
  const editor=$('databaseEditor');editor.classList.toggle('is-ssms-native',native);
  for(const id of ['databaseServer','databaseNameValue','databaseAuthentication','databaseUser','databasePassword','databasePort','databaseInstance','databaseAccessMode','databaseEncrypt','databaseTrustServerCertificate'])$<HTMLInputElement>(id).disabled=native;
  const secure = next.secureStorage.available;
  const passwordStored = profile ? next.passwordStored[profile.id] === true : false;
  const password = $<HTMLInputElement>('databasePassword');
  ui(password, 'placeholder', () => passwordStored ? t('•••••••• stored') : t('Enter password'));
  password.disabled = native||!secure;
  ui($('databasePasswordState'), 'textContent', () => native?(databaseLanguage()==='vi'?'Liên kết trực tiếp với đăng ký SSMS. COS không lưu mật khẩu; sửa thông tin kết nối trong SSMS.':'Linked to the SSMS registration. COS stores no password; edit the registration in SSMS.'):!secure
    ? (next.secureStorage.detail ?? t('Secure credential storage is unavailable.'))
    : passwordStored
      ? t('A password is stored with secure OS credential storage. Type a new one to replace it.')
      : t('The password is stored only in secure OS credential storage and is never returned to ChatGPT.'));
  $('databasePasswordState').classList.toggle('is-warn', !native&&!secure);
  $<HTMLButtonElement>('databaseRemove').disabled = !profile;
  $<HTMLButtonElement>('databaseTest').disabled = !native&&!secure;
}

function draft(): DatabaseProfileDraft | null {
  const name = $<HTMLInputElement>('databaseName').value.trim();
  const server = $<HTMLInputElement>('databaseServer').value.trim();
  const database = $<HTMLInputElement>('databaseNameValue').value.trim();
  const user = $<HTMLInputElement>('databaseUser').value.trim();
  const auth = $<HTMLSelectElement>('databaseAuthentication').value as 'sql' | 'ntlm';
  const domain = $<HTMLInputElement>('databaseDomain').value.trim();
  const portText = $<HTMLInputElement>('databasePort').value.trim();
  const instanceName = $<HTMLInputElement>('databaseInstance').value.trim();
  const accessMode = $<HTMLSelectElement>('databaseAccessMode').value as 'read-only' | 'full-access';
  if (!name || !server || !database || !user || (auth === 'ntlm' && !domain)) {
    toast(t('Name, server, database and user are required. NTLM also requires a domain.'));
    return null;
  }
  if (portText && instanceName) {
    toast(t('Use either port or instance name, not both.'));
    return null;
  }
  const port = portText ? Number(portText) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
    toast(t('Port must be between 1 and 65535.'));
    return null;
  }
  return {
    ...(editorId ? { id: editorId } : {}),
    name,
    server,
    database,
    ...(port === undefined ? {} : { port }),
    ...(instanceName ? { instanceName } : {}),
    accessMode,
    encrypt: $<HTMLInputElement>('databaseEncrypt').checked,
    trustServerCertificate: $<HTMLInputElement>('databaseTrustServerCertificate').checked,
    authentication: auth === 'sql' ? { type: 'sql', user } : { type: 'ntlm', user, domain },
    makeDefault: $<HTMLInputElement>('databaseDefault').checked
  };
}

async function saveEditor(showToast = true): Promise<string | null> {
  const native=state?.settings.connections.find(p=>p.id===editorId&&p.authentication.type==='ssms');
  const input:DatabaseProfileDraft|null=native?{id:native.id,name:$<HTMLInputElement>('databaseName').value.trim(),server:native.server,database:native.database,port:native.port,instanceName:native.instanceName,accessMode:native.accessMode,encrypt:native.encrypt,trustServerCertificate:native.trustServerCertificate,authentication:native.authentication,makeDefault:$<HTMLInputElement>('databaseDefault').checked}:draft();
  if (!input||!input.name) return null;
  const submittedPassword = native?'':$<HTMLInputElement>('databasePassword').value;
  const saved = await run(api.saveDatabaseProfile(input, submittedPassword === '' ? undefined : submittedPassword));
  if (!saved) return null;
  editorId = saved.profileId;
  
  drafting = false;
  dirty = false;
  state = saved.state;
  loadEditor(saved.state);
  if (submittedPassword !== '' && $<HTMLInputElement>('databasePassword').value === submittedPassword) {
    $<HTMLInputElement>('databasePassword').value = '';
  }
  if (showToast) toast(t('Database connection saved'));
  return saved.profileId;
}

function wire(): void {
  for (const id of [
    'databaseName', 'databaseServer', 'databaseNameValue', 'databaseAuthentication', 'databaseUser',
    'databaseDomain', 'databasePassword', 'databasePort', 'databaseInstance', 'databaseEncrypt',
    'databaseTrustServerCertificate', 'databaseAccessMode', 'databaseDefault'
  ]) {
    for (const eventName of ['input', 'change']) $(id).addEventListener(eventName, () => {
      dirty = true;
      if (id === 'databaseAuthentication') authenticationFields();
      if (id === 'databaseAccessMode') accessModeHelp();
    });
  }
  $('databaseProfileList').addEventListener('click', event => {
    const card = (event.target as HTMLElement).closest<HTMLButtonElement>('.database-profile-card');
    if (!card) return;
    editorId = card.dataset.profileId || null;
    drafting = editorId === null;
    dirty = false;
    if (state) loadEditor(state);
  });
  $('databaseAdd').addEventListener('click', () => {
    editorId = null;
    drafting = true;
    dirty = false;
    ui($('databaseStatus'), 'textContent', () => '');
    if (state) loadEditor(state);
    $<HTMLInputElement>('databaseName').focus();
  });
  $('databaseSave').addEventListener('click', () => void saveEditor(true));
  $('databaseTest').addEventListener('click', async () => {
    const native=state?.settings.connections.find(p=>p.id===editorId&&p.authentication.type==='ssms');
    const id = native?.id??await saveEditor(false);
    if (!id) return;
    ui($('databaseStatus'), 'textContent', () => t('Testing connection…'));
    const tested = await run(api.testDatabaseConnection(id));
    if (!tested) {
      scopeResults.set(id,{ok:false,database:'',elapsedMs:0,time:Date.now(),profileIdentity:scopeIdentity(id)});renderScope();
      ui($('databaseStatus'), 'textContent', () => t('Connection test failed.'));
      return;
    }
    scopeResults.set(id,{ok:true,database:tested.database,elapsedMs:tested.elapsedMs,time:Date.now(),profileIdentity:scopeIdentity(id)});renderScope();
    ui($('databaseStatus'), 'textContent', () => t('Connected to {0} in {1} ms.', [tested.database, tested.elapsedMs]));
    toast(t('Database connection succeeded'));
  });
  $('databaseRemove').addEventListener('click', async () => {
    if (!editorId) return;
    const next = await run(api.removeDatabaseProfile(editorId));
    if (!next) return;
    editorId = null;
    drafting = false;
    dirty = false;
    state = next;
    loadEditor(next);
    toast(t('Database connection removed'));
  });
}

export function initDatabaseSettings(): void {
  buildDatabaseSettings();
  wire();
  window.addEventListener('cos:database-workspace-view', event => {
    const detail = event instanceof window.CustomEvent ? event.detail : null;
    const view = detail && typeof detail === 'object' && 'view' in detail ? (detail as { view?: unknown }).view : null;
    if (view === 'overview' || view === 'history' || view === 'investigate' || view === 'explore' || view === 'storage' || view === 'connections') showWorkspaceView(view);
  });
  window.addEventListener('cos:database-scope-changed',event=>{const d=event instanceof window.CustomEvent?event.detail:null;if(d&&typeof d.connection==='string')setWorkspaceScope(d.connection,d.source);});
  void run(api.getDatabaseState()).then(next => {
    if (!next) return;
    state = next;
    loadEditor(next);
  });
}
