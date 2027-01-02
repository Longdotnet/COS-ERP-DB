import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { SsmsNativeReference } from '../src/shared/database.js';
vi.mock('electron',()=>({app:{getPath:()=>{throw new Error('no real app path');}}}));
const {makeTempDir,removeTempDir}=await import('./helpers.js');
const {resolveSsmsNativeSource,runSsmsNativeProcess,assertNativeReadOnlySql}=await import('../src/main/database/ssms-native/broker.js');
const relative='Microsoft/SQL Server Management Studio/RegSrvr.xml';
const content='synthetic registration bytes; no real secrets';
const ref:SsmsNativeReference={sourceRelativePath:relative,sourceSha256:createHash('sha256').update(content).digest('hex'),
 groupPath:['DatabaseEngineServerGroup','Fixture'],name:'Synthetic',server:'fixture.invalid',authentication:'sql',username:'FixtureUser',encrypt:true,trustServerCertificate:false};
let dir:string;
beforeEach(async()=>{dir=await makeTempDir('cos-native-broker-fixture-');});
afterEach(async()=>{await removeTempDir(dir);});
describe('native broker boundary',()=>{
 it('resolves only supported local paths with exact hash and refuses traversal/symlink/stale source',async()=>{
  const source=path.join(dir,...relative.split('/'));
  await fs.mkdir(path.dirname(source),{recursive:true});await fs.writeFile(source,content);
  expect(await resolveSsmsNativeSource(ref,dir)).toBe(await fs.realpath(source));
  await expect(resolveSsmsNativeSource({...ref,sourceSha256:'b'.repeat(64)},dir)).rejects.toThrow(/^DATABASE_SSMS_REFERENCE_CHANGED$/);
  await expect(resolveSsmsNativeSource({...ref,sourceRelativePath:'../RegSrvr.xml'},dir)).rejects.toThrow(/^DATABASE_SSMS_REFERENCE_CHANGED$/);
  await fs.unlink(source);await fs.symlink(path.join(dir,'outside.xml'),source);
  await expect(resolveSsmsNativeSource(ref,dir)).rejects.toThrow(/^DATABASE_SSMS_REFERENCE_CHANGED$/);
 });
 it('rejects cross-database/linked-server syntax and mutations before dispatch, allows local quoted identifiers',()=>{
  expect(assertNativeReadOnlySql("SELECT 'DB.dbo.Other' AS label FROM dbo.[x.y]")).toContain('dbo.[x.y]');
  for(const q of ['SELECT * FROM [other].[dbo].[Customer]','SELECT * FROM host.db.dbo.Item','SELECT * FROM Other..Item','SELECT INTO X FROM dbo.Y','SELECT * FROM dbo.Y; DELETE FROM dbo.Y']){
   expect(()=>assertNativeReadOnlySql(q)).toThrow();
  }
 });
 function fakeChild(){
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:vi.fn(()=>{child.emit('close',1);return true;})});
  let input='';
  child.stdin.on('data',chunk=>{input+=chunk.toString('utf8');});
  return {child:child as unknown as ChildProcessWithoutNullStreams & {stdout:PassThrough;stderr:PassThrough},input:()=>input};
 }
 const request={operation:'list' as const,sourcePath:'fixture-only',reference:ref};
 it('sends only request via stdin, fixed encoded script arguments, and accepts typed JSON without raw driver output',async()=>{
  const f=fakeChild();const factory=vi.fn(()=>f.child);
  const pending=runSsmsNativeProcess('fake-powershell.exe',request,undefined,factory);
  const args=factory.mock.calls[0] as unknown as [string,string[],{shell:boolean}];
  expect(args[0]).toBe('fake-powershell.exe');expect(args[1].slice(0,4)).toEqual(['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand']);
  expect(args[1].join(' ')).not.toContain('FixtureUser');
  expect(args[2].shell).toBe(false);
  expect(JSON.parse(f.input())).toEqual(request);
  f.child.stderr.write('synthetic-driver-secret-not-returned');
  f.child.stdout.write(JSON.stringify({ok:true,databases:['A'],truncated:false,elapsedMs:2}));
  f.child.emit('close',0);
  expect(await pending).toMatchObject({ok:true,databases:['A']});
 });
 it('sanitizes native errors and stops oversized output',async()=>{
  const f=fakeChild();const pending=runSsmsNativeProcess('fake.exe',request,undefined,()=>f.child);
  f.child.stdout.write(JSON.stringify({ok:false,code:'raw synthetic password exception'}));f.child.emit('close',0);
  await expect(pending).rejects.toThrow(/^DATABASE_SSMS_NATIVE_QUERY_FAILED$/);
  const g=fakeChild();const oversized=runSsmsNativeProcess('fake.exe',request,undefined,()=>g.child);
  g.child.stdout.write(Buffer.alloc(4*1024*1024+1,0));g.child.emit('close',1);
  await expect(oversized).rejects.toThrow(/^DATABASE_SSMS_NATIVE_QUERY_FAILED$/);
 });
 it('cancellation sends newline/EOF and discards late output',async()=>{
  const f=fakeChild();const controller=new AbortController();
  const pending=runSsmsNativeProcess('fake.exe',request,controller.signal,()=>f.child);
  controller.abort();
  expect(f.input().endsWith('\n\n')).toBe(true);
  f.child.stdout.write(JSON.stringify({ok:true,databases:['Late']}));
  f.child.emit('close',0);
  await expect(pending).rejects.toMatchObject({name:'AbortError'});
 });
});
