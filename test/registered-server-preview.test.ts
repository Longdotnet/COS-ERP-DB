import { describe, it, expect } from 'vitest';
import type { DatabaseConnectionProfile } from '../src/shared/database.js';
import { matchRegisteredServerPreview, matchRegisteredDatabaseSelection, matchRegisteredServerLogin } from '../src/main/database/registered-server-preview.js';
import type { RegisteredServerCandidate } from '../src/main/database/ssms-registered-servers.js';

const candidate = (extra: Partial<RegisteredServerCandidate> = {}): RegisteredServerCandidate => ({
  id:'r1',name:'Demo',groupPath:['Customer'],server:'DBHOST',database:'Demo',authentication:'sql',
  username:'Reader',status:'needs-credential',warnings:[],...extra
});
const profile = (extra: Partial<DatabaseConnectionProfile> = {}): DatabaseConnectionProfile => ({
  id:'existing',name:'Existing',provider:'sqlserver',accessMode:'full-access',server:'dbhost',
  database:'Demo',encrypt:true,trustServerCertificate:false,authentication:{type:'sql',user:'Reader'},...extra
});

describe('Registered Servers profile preview',()=>{
  it('uses an exact matching COS profile without creating duplicates or reading secrets',()=>{
    const original = profile();
    const result = matchRegisteredServerPreview({entries:[candidate()],warnings:[]},[original],{existing:true});
    expect(result.entries[0]).toMatchObject({decision:'existing-profile',matchingProfileId:'existing',credentialProfileIds:['existing']});
    expect(original.accessMode).toBe('full-access');
    expect(JSON.stringify(result)).not.toContain('password');
  });
  it('proposes reusable credential for one server/identity and multiple explicit databases, only if confirmed stored',()=>{
    const records = [candidate({id:'r1',database:'Demo'}),candidate({id:'r2',database:'Second'})];
    const result = matchRegisteredServerPreview({entries:records,warnings:[]},[profile()],{existing:true});
    expect(result.entries[1]).toMatchObject({decision:'reuse-credential',credentialProfileIds:['existing']});
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]).toMatchObject({requestedDatabases:['Demo','Second'],configuredDatabases:['Demo'],entryIds:['r1','r2']});
    expect(matchRegisteredServerPreview({entries:records,warnings:[]},[profile()]).entries[1]!.decision).toBe('needs-credential');
  });
  it('does not match different user, instance, port, auth or unverified database',()=>{
    const rows = [
      candidate({id:'r1',username:'reader'}),candidate({id:'r2',port:1433}),
      candidate({id:'r3',instanceName:'OTHER'}),candidate({id:'r4',authentication:'windows',status:'unsupported'}),
      candidate({id:'r5',database:null}),candidate({id:'r6',username:null})
    ];
    const result = matchRegisteredServerPreview({entries:rows,warnings:[]},[profile()],{existing:true});
    expect(result.entries.map(x=>x.decision)).toEqual(['needs-credential','needs-credential','needs-credential','skipped','needs-database','needs-credential']);
    expect(result.entries[0]!.credentialProfileIds).toEqual([]);
    expect(result.entries[4]!.credentialProfileIds).toEqual(['existing']);
  });
  it('matches raw named profile host only when endpoint truly matches',()=>{
    const found = matchRegisteredServerPreview({entries:[candidate({instanceName:'SQL01'})],warnings:[]},[profile({server:'DBHOST\\sql01'})],{existing:true});
    expect(found.entries[0]!.decision).toBe('existing-profile');
  });
  it('offers direct credential owner only, never a reference to an alias',()=>{
    const owner = profile({id:'owner',database:'OwnerDb'});
    const alias = {...profile({id:'alias',database:'AliasDb'}),credentialProfileId:'owner'};
    const entries = [candidate({database:'NewDb'})];
    const result = matchRegisteredServerPreview({entries,warnings:[]},[owner,alias],{owner:true,alias:true});
    expect(result.entries[0]).toMatchObject({decision:'reuse-credential',credentialProfileIds:['owner'],identityProfileIds:['owner','alias']});
    expect(matchRegisteredServerPreview({entries,warnings:[]},[alias],{alias:true}).entries[0]!.decision).toBe('needs-credential');
  });
  it('re-evaluation refuses removed or changed credential identity between preview and apply',()=>{
    const entry = candidate({database:'NewDb'});
    const parsed = {entries:[entry],warnings:[]};
    expect(matchRegisteredServerPreview(parsed,[profile()],{existing:true}).entries[0]!.decision).toBe('reuse-credential');
    expect(matchRegisteredServerPreview(parsed,[profile()],{existing:false}).entries[0]!.decision).toBe('needs-credential');
    expect(matchRegisteredServerPreview(parsed,[profile({authentication:{type:'sql',user:'Other'}})],{existing:true}).entries[0]!.decision).toBe('needs-credential');
    expect(matchRegisteredServerPreview(parsed,[profile({port:1444})],{existing:true}).entries[0]!.decision).toBe('needs-credential');
    expect(matchRegisteredServerPreview(parsed,[],{}).entries[0]!.decision).toBe('needs-credential');
  });
  it('skips a duplicate database target with compatible unspecified TLS settings',()=>{
    const entries=[candidate({id:'first'}),candidate({id:'later',encrypt:true})];
    expect(matchRegisteredServerPreview({entries,warnings:[]},[],{}).entries.map(row=>row.decision)).toEqual(['needs-credential','skipped']);
  });
  it('detects case-only database conflicts and proposes unique batch profile names',()=>{
    const current=profile({name:'Alias',database:'Demo'});
    const entries=[candidate({id:'r1',name:'Alias',database:'Test'}),candidate({id:'r2',name:'Alias',database:'Second'}),candidate({id:'r3',name:'Alias',database:'demo'})];
    const result=matchRegisteredServerPreview({entries,warnings:[]},[current],{existing:true});
    expect(result.entries[0]!.suggestedName).toBe('Alias · Test');
    expect(result.entries[1]!.suggestedName).toBe('Alias · Second');
    expect(result.entries[2]!.decision).toBe('conflict');
    const caseVariants=matchRegisteredServerPreview({entries:[candidate({id:'a',database:'ABC'}),candidate({id:'b',database:'abc'})],warnings:[]},[current],{existing:true});
    expect(caseVariants.entries.map(row=>row.decision)).toEqual(['conflict','conflict']);
  });
  it('blocks ambiguous profiles and conflicting TLS configuration',()=>{
    const first = profile();
    const second = profile({id:'second'});
    expect(matchRegisteredServerPreview({entries:[candidate()],warnings:[]},[first,second],{existing:true,second:true}).entries[0]!.decision).toBe('conflict');
    expect(matchRegisteredServerPreview({entries:[candidate({trustServerCertificate:true})],warnings:[]},[first],{existing:true}).entries[0]!.decision).toBe('conflict');
    const conflict = matchRegisteredServerPreview({entries:[candidate({id:'a',encrypt:true}),candidate({id:'b',encrypt:false})],warnings:[]},[],{});
    expect(conflict.entries.map(x=>x.decision)).toEqual(['conflict','conflict']);
  });
});


describe('server-first accessible database selection', () => {
  const server = candidate({database:null});
  it('only enables listing for an exact stored direct credential owner even before a DB is selected', () => {
    expect(matchRegisteredServerPreview({entries:[server],warnings:[]},[profile()],{existing:true}).entries[0])
      .toMatchObject({decision:'needs-database',credentialProfileIds:['existing']});
    for (const [profiles,stored] of [
      [[profile()],{existing:false}],
      [[profile({authentication:{type:'sql',user:'Other'}})],{existing:true}],
      [[profile({trustServerCertificate:true})],{existing:true}],
      [[{...profile(),credentialProfileId:'owner'}],{existing:true}]
    ] as const) {
      const row = matchRegisteredServerPreview({entries:[{...server,trustServerCertificate:false}],warnings:[]}, profiles, stored).entries[0]!;
      expect(row.decision).toBe('needs-credential');
      expect(row.credentialProfileIds).toEqual([]);
    }
  });
  it('preserves distinct TLS server choice groups instead of implying reuse across security policies', () => {
    const rows = [candidate({id:'a',database:null,encrypt:true}),candidate({id:'b',database:null,encrypt:false})];
    const result = matchRegisteredServerPreview({entries:rows,warnings:[]},[profile()],{existing:true});
    expect(result.groups.map(group => [group.encrypt,group.entryIds])).toEqual([[true,['a']],[false,['b']]]);
    expect(result.entries.map(row=>row.decision)).toEqual(['needs-database','needs-credential']);
  });
  it('rechecks listed exact DB against current profiles and suggests distinct names for multiple DBs', () => {
    const current = [profile()];
    const stored = {existing:true};
    expect(matchRegisteredDatabaseSelection(server,'Demo',current,stored).decision).toBe('existing-profile');
    const a = matchRegisteredDatabaseSelection(server,'A',current,stored);
    const b = matchRegisteredDatabaseSelection(server,'B',current,stored);
    expect(a).toMatchObject({decision:'reuse-credential',database:'A',suggestedName:'Demo · A',credentialProfileIds:['existing']});
    expect(b).toMatchObject({decision:'reuse-credential',database:'B',suggestedName:'Demo · B'});
    expect(matchRegisteredDatabaseSelection(server,'A',current,{}).decision).toBe('needs-credential');
    expect(matchRegisteredDatabaseSelection(server,'demo',current,stored).decision).toBe('conflict');
    expect(()=>matchRegisteredDatabaseSelection(server,' A ',current,stored)).toThrow(/Invalid selected database/);
  });
});


describe('new credential server selection', () => {
  const registration = candidate({database:null,username:null});
  it('allows explicit SQL login only when missing; retains exact endpoint and secure TLS defaults', () => {
    expect(matchRegisteredServerLogin(registration,'ExactUser',[],{})).toMatchObject({
      server:'DBHOST',username:'ExactUser',database:null,authentication:'sql',encrypt:true,trustServerCertificate:false
    });
    expect(matchRegisteredServerLogin({...registration,instanceName:'SQL01'},'ExactUser',[],{})).toMatchObject({instanceName:'SQL01'});
    expect(matchRegisteredServerLogin({...registration,port:1444},'ExactUser',[],{})).toMatchObject({port:1444});
    expect(()=>matchRegisteredServerLogin({...registration,username:'ExactUser'},'exactuser',[],{})).toThrow(/not eligible/);
    expect(()=>matchRegisteredServerLogin(registration,' ExactUser ',[],{})).toThrow(/not eligible/);
  });
  it('blocks unsupported auth, conflict, unsafe transport or arbitrary endpoint mutation', () => {
    for (const row of [
      {...registration,authentication:'windows' as const,status:'unsupported' as const},
      {...registration,status:'conflict' as const},
      {...registration,server:'tcp:other,1444'},
      {...registration,instanceName:'SQL01',port:1444}
    ]) expect(()=>matchRegisteredServerLogin(row,'ExactUser',[],{})).toThrow(/not eligible/);
    expect(matchRegisteredServerLogin({...registration,encrypt:false},'ExactUser',[],{})).toMatchObject({encrypt:true,trustServerCertificate:false});
    expect(matchRegisteredServerLogin({...registration,trustServerCertificate:true},'ExactUser',[],{})).toMatchObject({encrypt:true,trustServerCertificate:false});
    expect(()=>matchRegisteredServerLogin(registration,'ExactUser',[],{},{encrypt:false,trustServerCertificate:true,acknowledgeRisk:true})).toThrow(/encrypted/);
    expect(()=>matchRegisteredServerLogin(registration,'ExactUser',[],{},{encrypt:true,trustServerCertificate:true,acknowledgeRisk:false})).toThrow(/confirmation/);
  });
  it('permits a per-server acknowledged certificate trust choice without turning off encryption', () => {
    const trusted = {...registration,encrypt:false,trustServerCertificate:true};
    expect(matchRegisteredServerLogin(trusted,'ExactUser',[],{},{encrypt:true,trustServerCertificate:true,acknowledgeRisk:true}))
      .toMatchObject({encrypt:true,trustServerCertificate:true,username:'ExactUser'});
    expect(matchRegisteredServerLogin(trusted,'ExactUser',[],{},{encrypt:true,trustServerCertificate:false,acknowledgeRisk:false}))
      .toMatchObject({encrypt:true,trustServerCertificate:false});
    const current = profile({authentication:{type:'sql',user:'ExactUser'},trustServerCertificate:true});
    expect(()=>matchRegisteredServerLogin(trusted,'ExactUser',[current],{existing:true},{encrypt:true,trustServerCertificate:true,acknowledgeRisk:true})).toThrow(/already configured/);
  });
  it('routes a matching saved owner to reuse rather than duplicate, and a missing stored secret to existing profile setup', () => {
    const current = profile({authentication:{type:'sql',user:'ExactUser'}});
    expect(()=>matchRegisteredServerLogin(registration,'ExactUser',[current],{existing:true})).toThrow(/already configured/);
    expect(()=>matchRegisteredServerLogin(registration,'ExactUser',[current],{})).toThrow(/duplicate owner/);
    expect(()=>matchRegisteredServerLogin(registration,'ExactUser',[{...current,trustServerCertificate:true}],{existing:true})).toThrow(/different TLS/);
    expect(()=>matchRegisteredServerLogin({...registration,instanceName:'SQL01'},'ExactUser',[{...current,server:'dbhost\\sql01'}],{})).toThrow(/duplicate owner/);
    expect(matchRegisteredServerLogin(registration,'DifferentUser',[current],{existing:true}).username).toBe('DifferentUser');
    expect(matchRegisteredServerLogin({...registration,port:1444},'ExactUser',[current],{existing:true}).port).toBe(1444);
  });
});
