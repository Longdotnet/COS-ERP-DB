import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseSsmsRegisteredServers, readSsmsRegisteredServerFile, mergeLocalSsmsPreviews, readLocalSsmsRegisteredServers, discoverSsmsRegisteredServerFiles } from '../src/main/database/ssms-registered-servers.js';

const ns = 'http://schemas.microsoft.com/sqlserver/RegisteredServers/2007/08';
const sml = 'http://schemas.serviceml.org/sml/2007/02';
const sfc = 'http://schemas.microsoft.com/sqlserver/sfc/serialization/2007/08';
const smlif = 'http://schemas.serviceml.org/smlif/2007/02';
const root = '/RegisteredServersStore/ServerGroup/DatabaseEngineServerGroup';
const parent = (alias: string) => `<r:Parent><s:Reference><m:Uri>${alias}</m:Uri></s:Reference></r:Parent>`;
const prop = (name: string, value: string) => `<r:${name}>${value}</r:${name}>`;
const doc = (alias: string, body: string) => `<document><docinfo><aliases><alias>${alias}</alias></aliases><s:version DomainVersion="1"/></docinfo><data>${body}</data></document>`;
const group = (name: string, alias: string, up = '/RegisteredServersStore', serverType = 'DatabaseEngine') => doc(alias, `<r:ServerGroup>${parent(up)}${prop('Name', name)}${prop('ServerType',serverType)}</r:ServerGroup>`);
const entry = (name: string, source: string, connection: string, up = root, extra = '') =>
  doc(up + '/RegisteredServer/' + name, `<r:RegisteredServer>${parent(up)}${prop('Name',name)}${prop('ServerName',source)}${prop('ServerType','DatabaseEngine')}${prop('ConnectionStringWithEncryptedPassword',connection)}${extra}</r:RegisteredServer>`);
const xml = (...body: string[]) => `<?xml version="1.0" encoding="utf-8"?><model xmlns="${smlif}" xmlns:r="${ns}" xmlns:s="${sfc}" xmlns:m="${sml}" xmlns:x="http://www.w3.org/2001/XMLSchema"><x:bufferSchema><definitions><document><data><x:schema><r:bufferData><instances>${body.join('')}</instances></r:bufferData></x:schema></data></document></definitions></x:bufferSchema></model>`;

describe('SSMS registered servers metadata import', () => {
  it('preserves separately serialized nested groups and multiple databases without connecting', () => {
    const folder = root + '/ServerGroup/Customer';
    const data = parseSsmsRegisteredServers(xml(
      group('DatabaseEngineServerGroup', root), group('Customer', folder, root),
      entry('Dev', 'tcp:db.example,1444', 'data source=db.example,1444;initial catalog=Dev;user id=dev_owner;password="IGNORED;secret=bad";encrypt=true;trustservercertificate=false', folder),
      entry('Test', 'db.example,1444', 'server=db.example,1444;database=Test;uid=dev_owner;password=SECOND_SECRET', folder)
    ));
    expect(data.entries).toHaveLength(2);
    expect(data.entries[0]).toMatchObject({ name: 'Dev', groupPath: ['DatabaseEngineServerGroup','Customer'], server: 'db.example', port:1444, database:'Dev', authentication:'sql', username:'dev_owner', status:'needs-credential', encrypt:true, trustServerCertificate:false });
    expect(data.entries[1]).toMatchObject({ database:'Test', username:'dev_owner', status:'needs-credential' });
    expect(JSON.stringify(data)).not.toContain('IGNORED');
    expect(JSON.stringify(data)).not.toContain('SECOND_SECRET');
    expect(JSON.stringify(data)).not.toContain('secret=bad');
  });
  it('does not convert Windows integrated authentication or unknown/Entra methods into SQL/NTLM', () => {
    const result = parseSsmsRegisteredServers(xml(
      group('DatabaseEngineServerGroup',root),
      entry('Windows','HOST\\SQLEXPRESS','server=HOST\\SQLEXPRESS;integrated security=SSPI'),
      entry('Azure','cloud.example','server=cloud.example;authentication=Active Directory Interactive;user id=placeholder'),
      entry('Unknown','host','server=host'),
      entry('Explicit sql','host','server=host;integrated security=false;database=Demo')
    ));
    expect(result.entries[0]).toMatchObject({instanceName:'SQLEXPRESS',authentication:'windows',username:null,status:'unsupported',database:null});
    expect(result.entries[1]).toMatchObject({authentication:'unsupported',username:null,status:'unsupported'});
    expect(result.entries[2]).toMatchObject({authentication:'unknown',status:'unsupported'});
    expect(result.entries[3]).toMatchObject({authentication:'sql',username:null,status:'needs-credential'});
  });
  it('recognizes Microsoft groups exported as a subset while not implying unexported databases', () => {
    const result = parseSsmsRegisteredServers(xml(entry('Subtree','Host','server=HOST;integrated security=false;uid=demo',root+'/ServerGroup/Selected')));
    expect(result.entries[0]).toMatchObject({ groupPath:['DatabaseEngineServerGroup','Selected'], database:null, status:'needs-credential' });
    expect(result.entries[0]!.warnings.join(' ')).toMatch(/authorized database/);
  });
  it('detects duplicates, endpoint conflicts, unsupported server types and preserves case-sensitive SQL identity', () => {
    const analysisRoot = '/RegisteredServersStore/ServerGroup/AnalysisServicesServerGroup';
    const entries = parseSsmsRegisteredServers(xml(
      group('DatabaseEngineServerGroup',root), group('AnalysisServicesServerGroup',analysisRoot,'/RegisteredServersStore','AnalysisServices'),
      entry('a','Host','server=HOST;uid=User;database=Demo'),
      entry('b','host','data source=host;user id=User;initial catalog=Demo'),
      entry('c','host','server=host;uid=user;database=Demo'),
      entry('d','host','server=other;uid=User;database=Demo'),
      entry('e','host','server=host;database=Demo;uid=User;uid=Different'),
      entry('f','host','server=host;uid=User',analysisRoot),
      entry('g','HOST\\INST,1433','server=HOST\\INST,1433;uid=User'),
      entry('h','host','server=host;uid=User;attachdbfilename=/tmp/other.db')
    )).entries;
    expect(entries.map(x=>x.status)).toEqual(['needs-credential','duplicate','needs-credential','conflict','conflict','unsupported','conflict','unsupported']);
  });
  it('supports UTF-16 BOM and rejects DTD, entities, malformed XML, unknown versions and oversized documents', () => {
    const body = xml(group('DatabaseEngineServerGroup',root), entry('Demo','host','server=host;uid=demo;database=Demo')).replace('encoding="utf-8"','encoding="utf-16"');
    const bytes = Buffer.concat([Buffer.from([0xff,0xfe]), Buffer.from(body,'utf16le')]);
    expect(parseSsmsRegisteredServers(bytes).entries[0]!.server).toBe('host');
    expect(() => parseSsmsRegisteredServers('<!DOCTYPE x [<!ENTITY e SYSTEM "file:///secret">]><x>&e;</x>')).toThrow(/DOCTYPE/);
    expect(() => parseSsmsRegisteredServers('<not-export/>')).toThrow(/Unrecognized/);
    expect(() => parseSsmsRegisteredServers(xml(entry('Demo','host','server=host;uid=demo')).replace('DomainVersion="1"','DomainVersion="999"'))).toThrow(/format version/);
    expect(() => parseSsmsRegisteredServers('x'.repeat(4*1024*1024+1))).toThrow(/large/);
    expect(() => parseSsmsRegisteredServers(xml(entry('Demo','host','server=host;uid=demo')).replace('</model>',''))).toThrow(/Invalid/);
  });
  it('rejects maliciously ambiguous ancestor graph without looping or creating a profile', () => {
    const a = root+'/ServerGroup/A', b = root+'/ServerGroup/B';
    const result = parseSsmsRegisteredServers(xml(group('A',a,b),group('B',b,a),entry('Demo','host','server=host;uid=demo',a)));
    expect(result.entries[0]!.status).toBe('conflict');
  });
  it('reads an explicit bounded file; generic unrelated XML is not accepted', async () => {
    const dir = await mkdtemp(path.join(tmpdir(),'cos-registered-servers-'));
    try {
      const file = path.join(dir,'test.regsrvr'), other = path.join(dir,'secret.xml');
      const body = xml(entry('Demo','host','server=host;uid=demo;database=Demo'));
      await writeFile(file,body); await writeFile(other,body);
      expect((await readSsmsRegisteredServerFile(file)).entries[0]!.database).toBe('Demo');
      await expect(readSsmsRegisteredServerFile(other)).rejects.toThrow(/RegSrvr.xml/);
    } finally { await rm(dir,{recursive:true,force:true}); }
  });
});


describe('one-click local registrations preview', () => {
  const source = (version: string) => ({ name: 'Microsoft/SQL Server Management Studio/' + version + '/RegSrvr.xml', modifiedAt: '2026-12-27T12:00:00.000Z' });
  it('combines distinct registrations, dedupes identical named entries and reports all sources without secrets', () => {
    const one = parseSsmsRegisteredServers(xml(entry('A','host','server=host;uid=demo;database=A;password=IGNORED')));
    const two = parseSsmsRegisteredServers(xml(entry('A','HOST','server=HOST;uid=demo;database=A'), entry('B','host','server=host;uid=demo;database=B')));
    const result = mergeLocalSsmsPreviews([{source:source('20.0'),preview:one},{source:source('21.0'),preview:two}]);
    expect(result.sources).toEqual([source('20.0'),source('21.0')]);
    expect(result.entries.map(row => [row.id,row.database,row.status])).toEqual([
      ['ssms-row-1','A','needs-credential'],['ssms-row-2','B','needs-credential']
    ]);
    expect(JSON.stringify(result)).not.toContain('IGNORED');
  });
  it('blocks all variants of a conflicting named registration; unrelated name remains available', () => {
    const one = parseSsmsRegisteredServers(xml(entry('A','host','server=host;uid=demo;database=A;encrypt=true')));
    const two = parseSsmsRegisteredServers(xml(entry('A','host','server=host;uid=another;database=A;encrypt=false'), entry('B','host','server=host;uid=demo;database=B')));
    const result = mergeLocalSsmsPreviews([{source:source('20.0'),preview:one},{source:source('21.0'),preview:two}]);
    expect(result.entries.map(row => row.status)).toEqual(['conflict','conflict','needs-credential']);
    expect(result.warnings.join(' ')).toMatch(/conflicting definitions/);
  });
  it('fails closed for excessive combined registrations and no local path', async () => {
    const preview = parseSsmsRegisteredServers(xml(entry('A','host','server=host;uid=demo;database=A')));
    preview.entries = Array.from({length:2001},()=>preview.entries[0]!);
    expect(mergeLocalSsmsPreviews([{source:source('20.0'),preview}]).entries).toEqual([]);
    expect((await readLocalSsmsRegisteredServers('relative-path')).entries).toEqual([]);
  });
});


it('discovers the current direct SSMS store, not older migration copies, and does not silently fall back after corruption', async () => {
  const dir = await mkdtemp(path.join(tmpdir(),'cos-ssms-direct-'));
  const descriptor = Object.getOwnPropertyDescriptor(process,'platform')!;
  try {
    Object.defineProperty(process,'platform',{value:'win32', configurable:true});
    const base = path.join(dir,'Microsoft','SQL Server Management Studio');
    await mkdir(path.join(base,'20.0'),{recursive:true});
    const old = xml(entry('Old','host','server=host;uid=demo;database=Old'));
    await writeFile(path.join(base,'20.0','RegSrvr.xml'),old);
    await writeFile(path.join(base,'RegSrvr.xml'),xml(entry('Current','host','server=host;uid=demo;database=Current')));
    expect((await discoverSsmsRegisteredServerFiles(dir)).map(file=>file.name)).toEqual(['RegSrvr.xml']);
    expect((await readLocalSsmsRegisteredServers(dir)).entries.map(row=>row.database)).toEqual(['Current']);
    await writeFile(path.join(base,'RegSrvr17.xml'),xml(entry('Newest','host','server=host;uid=demo;database=Newest')));
    expect((await discoverSsmsRegisteredServerFiles(dir)).map(file=>file.name)).toEqual(['RegSrvr17.xml']);
    expect((await readLocalSsmsRegisteredServers(dir)).entries.map(row=>row.database)).toEqual(['Newest']);
    await writeFile(path.join(base,'RegSrvr17.xml'),'invalid XML');
    const corrupt = await readLocalSsmsRegisteredServers(dir);
    expect(corrupt.entries).toEqual([]);
    expect(corrupt.warnings.join(' ')).toMatch(/invalid or inaccessible/);
  } finally {
    Object.defineProperty(process,'platform',descriptor);
    await rm(dir,{recursive:true,force:true});
  }
});


it('maps current SSMS encryption names without downgrading Strict or certificate pinning', () => {
  const result = parseSsmsRegisteredServers(xml(
    entry('a','host','server=host;uid=demo;database=A;encrypt=Mandatory'),
    entry('b','host','server=host;uid=demo;database=B;encrypt=Optional'),
    entry('c','host','server=host;uid=demo;database=C;encrypt=Strict'),
    entry('d','host','server=host;uid=demo;database=D;encrypt=Mandatory;HostNameInCertificate=example.org')
  ));
  expect(result.entries.map(row=>[row.status,row.encrypt])).toEqual([
    ['needs-credential',true],['needs-credential',false],['unsupported',undefined],['unsupported',true]
  ]);
});

it('attaches exact source hash and safe credential hints only for native eligible local rows; never guesses saved passwords', async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'cos-ssms-native-source-'));
 try{
  const file=path.join(dir,'RegSrvr.xml');
  const data=xml(group('DatabaseEngineServerGroup',root),
    entry('SQL','host','server=host;uid=demo;password=IGNORED',root,prop('CredentialPersistenceType','2')),
    entry('Windows','host','server=host;integrated security=SSPI'),
    entry('Missing','host','server=host;uid=reader',root,prop('CredentialPersistenceType','PersistLoginName')),
    entry('Strict','host','server=host;uid=demo;encrypt=Strict',root,prop('CredentialPersistenceType','2')));
  await writeFile(file,data);
  const source='Microsoft/SQL Server Management Studio/RegSrvr.xml';
  const result=await readSsmsRegisteredServerFile(file,source);
  expect(result.entries.map(row=>row.nativeCredentialHint)).toEqual(['saved','windows','missing',undefined]);
  expect(result.entries[0]?.nativeSource).toMatchObject({sourceRelativePath:source,sourceSha256:expect.stringMatching(/^[a-f0-9]{64}$/)});
  expect(result.entries[0]?.nativeSource).toEqual(result.entries[1]?.nativeSource);
  expect(result.entries[3]?.nativeSource).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain('IGNORED');
  const manual=await readSsmsRegisteredServerFile(file);
  expect(manual.entries.every(row=>!row.nativeSource&&!row.nativeCredentialHint)).toBe(true);
  const merged=mergeLocalSsmsPreviews([{source:{name:source,modifiedAt:''},preview:result},
    {source:{name:'another',modifiedAt:''},preview:result}]);
  expect(merged.entries.every(row=>!row.nativeSource&&!row.nativeCredentialHint)).toBe(true);
 }finally{await rm(dir,{recursive:true,force:true});}
});
