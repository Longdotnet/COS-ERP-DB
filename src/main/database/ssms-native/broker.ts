// Local Windows-only bridge to an already-installed, pinned Microsoft SMO runtime.
// No shell, no raw credential export, no network service; the child only returns DTOs.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import type { SsmsNativeReference } from '../../../shared/database.js';
import type { SqlServerQueryOptions, SqlServerQueryResult } from '../sqlserver.js';
import { assertReadOnlySql } from '../read-only-sql.js';
import { databaseAbortError, runDatabaseOperation, withDatabaseEndpointSlot, blockDatabaseEndpoint } from '../operation.js';
import { normalizeSsmsServerEndpoint } from '../ssms-registered-servers.js';
import { SSMS_NATIVE_SCRIPT } from './script.js';

const MAX_STORE_BYTES=4*1024*1024;
const MAX_REQUEST_BYTES=256*1024;
const MAX_OUTPUT_BYTES=4*1024*1024;
const MAX_QUERY_ROWS=5000;
const MAX_QUERY_BYTES=2_000_000;
const OPERATION_MS=24_000;
const CANCEL_GRACE_MS=500;
const IDE='C:\\Program Files (x86)\\Microsoft SQL Server Management Studio 18\\Common7\\IDE';
const NATIVE_DLLS=['Microsoft.SqlServer.ConnectionInfo.dll','Microsoft.SqlServer.Management.Sdk.Sfc.dll','Microsoft.SqlServer.Management.RegisteredServers.dll','Extensions\\Application\\Microsoft.SqlServer.TransactSql.ScriptDom.dll'];
const LOCAL_PATH=/^(?:Microsoft\/SQL Server Management Studio\/(?:RegSrvr(?:[1-9][0-9]{0,2})?\.xml|[0-9]{1,3}(?:\.[0-9]{1,3}){0,2}\/RegSrvr\.xml)|Microsoft\/Microsoft SQL Server\/[0-9]{1,3}(?:\.[0-9]{1,3}){0,2}\/Tools\/Shell\/RegSrvr\.xml)$/i;
const UNAVAILABLE='DATABASE_SSMS_NATIVE_UNAVAILABLE';
const CHANGED='DATABASE_SSMS_REFERENCE_CHANGED';
const QUERY_FAILED='DATABASE_SSMS_NATIVE_QUERY_FAILED';
const ERROR_CODES=new Set([UNAVAILABLE,CHANGED,QUERY_FAILED,'DATABASE_SSMS_SAVED_AUTH_UNAVAILABLE','DATABASE_SSMS_NATIVE_SQL_GUARD_UNAVAILABLE']);
function safeError(code:string):Error{return new Error(ERROR_CODES.has(code)?code:QUERY_FAILED);}
function cancelled(signal?:AbortSignal):void {if(signal?.aborted)throw databaseAbortError();}
function localAbsolute(value:string):boolean{return path.isAbsolute(value)&&!/^[/\\]{2}/.test(value);}
function cleanLabel(value:unknown,max:number):value is string{
 return typeof value==='string'&&value.length>0&&value.length<=max&&value===value.trim()&&!/[\x00-\x1f\x7f]/.test(value);
}
function validateReference(ref:SsmsNativeReference):void{
 const source=typeof ref?.sourceRelativePath==='string'?ref.sourceRelativePath.replace(/\\/g,'/'):'';
 const endpoint=typeof ref?.server==='string'?normalizeSsmsServerEndpoint(ref.server):null;
 if(!LOCAL_PATH.test(source)||!(/^[a-f0-9]{64}$/.test(ref.sourceSha256))||
    !Array.isArray(ref.groupPath)||ref.groupPath.length<1||ref.groupPath.length>64||ref.groupPath[0]!=='DatabaseEngineServerGroup'||
    !ref.groupPath.every(group=>cleanLabel(group,1024))||!cleanLabel(ref.name,1024)||
    !endpoint||endpoint.server!==ref.server||endpoint.port!==undefined||endpoint.instanceName||
    (ref.port!==undefined&&(!Number.isInteger(ref.port)||ref.port<1||ref.port>65535||!!ref.instanceName))||
    (ref.instanceName!==undefined&&!/^[\w$-]{1,128}$/.test(ref.instanceName))||
    !['sql','windows'].includes(ref.authentication)||
    (ref.authentication==='sql'?!cleanLabel(ref.username,256):ref.username!==null)||
    (ref.encrypt!==undefined&&typeof ref.encrypt!=='boolean')||
    (ref.trustServerCertificate!==undefined&&typeof ref.trustServerCertificate!=='boolean')) throw safeError(CHANGED);
}

/** Testable path resolver: only standard current-profile local files, no arbitrary renderer path. */
export async function resolveSsmsNativeSource(ref:SsmsNativeReference,appData:string):Promise<string>{
 try{
  validateReference(ref);
  if(!localAbsolute(appData))throw safeError(CHANGED);
  const root=await realpath(appData);
  if(!localAbsolute(root))throw safeError(CHANGED);
  const components=ref.sourceRelativePath.replace(/\\/g,'/').split('/');
  let source=root;
  for(const [i,component] of components.entries()){
   source=path.join(source,component);
   const info=await lstat(source);
   if(info.isSymbolicLink()||(i===components.length-1?!info.isFile():!info.isDirectory()))throw safeError(CHANGED);
  }
  const canonical=await realpath(source),relative=path.relative(root,canonical).replace(/\\/g,'/');
  const requested=components.join('/');
  if(!localAbsolute(canonical)||(process.platform==='win32'?relative.toLowerCase()!==requested.toLowerCase():relative!==requested))throw safeError(CHANGED);
  const file=await open(canonical,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
  try{
   const info=await file.stat();
   if(!info.isFile()||info.size<1||info.size>MAX_STORE_BYTES)throw safeError(CHANGED);
   const buffer=Buffer.alloc(MAX_STORE_BYTES+1);
   try{
    let offset=0;
    while(offset<buffer.length){
     const read=await file.read(buffer,offset,buffer.length-offset,null);
     if(!read.bytesRead)break;
     offset+=read.bytesRead;
    }
    if(offset>MAX_STORE_BYTES||createHash('sha256').update(buffer.subarray(0,offset)).digest('hex')!==ref.sourceSha256)throw safeError(CHANGED);
   }finally{buffer.fill(0);}
  }finally{await file.close();}
  return canonical;
 }catch{throw safeError(CHANGED);}
}
function powershellPath():string{
 const root=process.env.SystemRoot;
 if(!root||!/^([A-Za-z]:)\\Windows\\?$/i.test(root))throw safeError(UNAVAILABLE);
 return path.win32.join(root,'System32','WindowsPowerShell','v1.0','powershell.exe');
}
async function nativeExecutable():Promise<string>{
 if(process.platform!=='win32')throw safeError(UNAVAILABLE);
 try{
  const executable=powershellPath();
  for(const file of [executable,...NATIVE_DLLS.map(name=>path.win32.join(IDE,name))]){
   const info=await lstat(file);
   if(!info.isFile()||info.isSymbolicLink())throw safeError(UNAVAILABLE);
  }
  return executable;
 }catch{throw safeError(UNAVAILABLE);}
}
export async function isSsmsNativeBrokerAvailable():Promise<boolean>{
 try{await nativeExecutable();return true;}catch{return false;}
}

type NativeRequest={operation:'validate'|'list'|'query';sourcePath:string;reference:SsmsNativeReference;database?:string;sql?:string;parameters?:Readonly<Record<string,string|number|boolean|null>>;maxRows?:number;maxBytes?:number};
type ProcessFactory=(executable:string,args:string[],options:{shell:false;windowsHide:true;stdio:['pipe','pipe','pipe']})=>ChildProcessWithoutNullStreams;
const defaultFactory:ProcessFactory=(executable,args,options)=>spawn(executable,args,options);
function encodedArgs():string[]{
 const encoded=Buffer.from(SSMS_NATIVE_SCRIPT,'utf16le').toString('base64');
 if(encoded.length>30_000)throw safeError(UNAVAILABLE);
 return ['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encoded];
}
/** Bounded single-child lifecycle. Keep stdin open: newline/EOF is native cancellation. */
export function runSsmsNativeProcess(executable:string,request:NativeRequest,signal?:AbortSignal,factory:ProcessFactory=defaultFactory):Promise<unknown>{
 cancelled(signal);
 const input=JSON.stringify(request)+'\n';
 if(Buffer.byteLength(input,'utf8')>MAX_REQUEST_BYTES)throw safeError(QUERY_FAILED);
 return new Promise((resolve,reject)=>{
  let child:ChildProcessWithoutNullStreams;
  try{child=factory(executable,encodedArgs(),{shell:false,windowsHide:true,stdio:['pipe','pipe','pipe']});}
  catch{reject(safeError(UNAVAILABLE));return;}
  let done=false,reason:Error|undefined,bytes=0;
  let grace:ReturnType<typeof setTimeout>|undefined;
  let force:ReturnType<typeof setTimeout>|undefined;
  const buffers:Buffer[]=[];
  const timeout=setTimeout(()=>stop(safeError(QUERY_FAILED)),OPERATION_MS);
  const abort=()=>stop(databaseAbortError());
  function finish(error?:Error,value?:unknown){
   if(done)return;done=true;
   clearTimeout(timeout);if(grace)clearTimeout(grace);if(force)clearTimeout(force);
   signal?.removeEventListener('abort',abort);
   for(const chunk of buffers)chunk.fill(0);
   if(error)reject(error);else resolve(value);
  }
  function stop(error:Error){
   if(done||reason)return;reason=error;
   try{child.stdin.end('\n');}catch{/* closed */}
   grace=setTimeout(()=>{try{child.kill();}catch{/* exited */}},CANCEL_GRACE_MS);
   force=setTimeout(()=>finish(Object.assign(new Error('DATABASE_CANCEL_TIMEOUT: Native SQL worker did not confirm cancellation.'),{code:'DATABASE_CANCEL_TIMEOUT'})),CANCEL_GRACE_MS+1000);
  }
  child.stdout.on('data',(value:Buffer|string)=>{
   if(done||reason)return;
   const data=Buffer.from(value);
   bytes+=data.length;
   if(bytes>MAX_OUTPUT_BYTES){data.fill(0);stop(safeError(QUERY_FAILED));return;}
   buffers.push(data);
  });
  child.stderr.on('data',()=>{/* never log native errors or connection information */});
  child.stdout.on('error',()=>stop(safeError(QUERY_FAILED)));
  child.stderr.on('error',()=>{/* never log native stream errors */});
  child.stdin.on('error',()=>{/* error/close owns the result; a stopped child may close stdin */});
  child.on('error',()=>{if(reason)finish(reason);else finish(safeError(UNAVAILABLE));});
  child.on('close',(status)=>{
   if(reason){finish(reason);return;}
   if(status!==0){finish(safeError(QUERY_FAILED));return;}
   try{
    const result=JSON.parse(Buffer.concat(buffers).toString('utf8')) as Record<string,unknown>;
    if(!result||typeof result!=='object'||Array.isArray(result))throw safeError(QUERY_FAILED);
    if(result.ok!==true){finish(safeError(typeof result.code==='string'?result.code:QUERY_FAILED));return;}
    finish(undefined,result);
   }catch{finish(safeError(QUERY_FAILED));}
  });
  signal?.addEventListener('abort',abort,{once:true});
  if(signal?.aborted){abort();return;}
  try{child.stdin.write(input,'utf8');}catch{stop(safeError(QUERY_FAILED));}
 });
}
async function runNative(ref:SsmsNativeReference,request:Omit<NativeRequest,'sourcePath'|'reference'>,signal?:AbortSignal):Promise<Record<string,unknown>>{
 cancelled(signal);
 const executable=await nativeExecutable();
 const sourcePath=await resolveSsmsNativeSource(ref,app.getPath('appData'));
 cancelled(signal);
 return await runSsmsNativeProcess(executable,{...request,sourcePath,reference:ref},signal) as Record<string,unknown>;
}
export async function validateSsmsNativeReference(reference:SsmsNativeReference,options:{signal?:AbortSignal}={}):Promise<void>{
 await runNative(reference,{operation:'validate'},options.signal);
}
function safeElapsed(value:unknown):number{
 if(typeof value!=='number'||!Number.isFinite(value)||value<0||value>OPERATION_MS)throw safeError(QUERY_FAILED);
 return value;
}
export async function listSsmsNativeDatabases(reference:SsmsNativeReference,options:{signal?:AbortSignal}={}):Promise<{databases:string[];truncated:boolean;elapsedMs:number}>{
 validateReference(reference);
 const endpoint=[reference.server.trim().toLowerCase(),reference.instanceName?.trim().toLowerCase()??'',reference.port??'default'].join('|');
 return runDatabaseOperation({signal:options.signal},signal=>withDatabaseEndpointSlot(endpoint,signal,async()=>{
  try {
   const result=await runNative(reference,{operation:'list'},signal);
   if(!Array.isArray(result.databases)||result.databases.length>256||!result.databases.every(name=>typeof name==='string')||typeof result.truncated!=='boolean')throw safeError(QUERY_FAILED);
   const valid=result.databases.filter((name):name is string=>cleanLabel(name,128));
   return {databases:[...new Set(valid)],truncated:result.truncated||valid.length!==result.databases.length,elapsedMs:safeElapsed(result.elapsedMs)};
  }catch(error){if((error as {code?:string})?.code==='DATABASE_CANCEL_TIMEOUT')blockDatabaseEndpoint(endpoint);throw error;}
 }));
}

/** A conservative extra lexical boundary; the child independently parses with ScriptDom.
 * Multi-part identifiers (including linked-server/other database access) are unsupported. */
export function assertNativeReadOnlySql(sql:string):string{
 const clean=assertReadOnlySql(sql);
 const tokens=(clean.match(/--[^\r\n]*|\/\*[\s\S]*?\*\/|N?'(?:''|[^'])*'|\[(?:\]\]|[^\]])*\]|"(?:""|[^"])*"|[A-Za-z0-9_$#@]+|[^\s]/gi)??[])
  .filter(token=>!token.startsWith('--')&&!token.startsWith('/*'));
 for(let i=0;i<tokens.length;i++){
  if(tokens[i]==='.'&&(tokens[i+1]==='.'||tokens[i+2]==='.'))throw safeError('DATABASE_SSMS_NATIVE_SQL_GUARD_UNAVAILABLE');
 }
 return clean;
}
function limit(value:number|undefined,fallback:number,max:number):number{
 if(value!==undefined&&(!Number.isInteger(value)||value<1))throw safeError(QUERY_FAILED);
 return Math.min(value??fallback,max);
}
function boundParameters(parameters:SqlServerQueryOptions['parameters']):NativeRequest['parameters']{
 if(!parameters)return undefined;
 if(Object.keys(parameters).length>256)throw safeError(QUERY_FAILED);
 const result:Record<string,string|number|boolean|null>=Object.create(null);
 for(const [key,value] of Object.entries(parameters)){
  if(!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)||!(value===null||typeof value==='boolean'||
      typeof value==='number'&&Number.isFinite(value)||typeof value==='string'&&value.length<=32_000))throw safeError(QUERY_FAILED);
  result[key]=value;
 }
 return result;
}
export async function querySsmsNativeDatabase(reference:SsmsNativeReference,database:string,sql:string,options:SqlServerQueryOptions={}):Promise<SqlServerQueryResult>{
 if(!cleanLabel(database,128))throw safeError(CHANGED);
 const command=assertNativeReadOnlySql(sql);
 const maxRows=limit(options.maxRows,200,MAX_QUERY_ROWS),maxBytes=limit(options.maxBytes,1_000_000,MAX_QUERY_BYTES);
 const parameters=boundParameters(options.parameters);
 const result=await runNative(reference,{operation:'query',database,sql:command,parameters,maxRows,maxBytes},options.signal);
 if(!Array.isArray(result.columns)||result.columns.length>512||!Array.isArray(result.rows)||result.rows.length>maxRows||
    result.rowCount!==result.rows.length||typeof result.truncated!=='boolean')throw safeError(QUERY_FAILED);
 const seen=new Set<string>();
 const columns=result.columns.map(column=>{
  if(!column||typeof column!=='object'||!cleanLabel(column.name,256)||!cleanLabel(column.type,128)||typeof column.nullable!=='boolean'||
     seen.has(column.name.toLowerCase())||['__proto__','prototype','constructor'].includes(column.name.toLowerCase()))throw safeError(QUERY_FAILED);
  seen.add(column.name.toLowerCase());return {name:column.name as string,type:column.type as string,nullable:column.nullable as boolean};
 });
 let bytes=0;
 const rows=result.rows.map(row=>{
  if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).length!==columns.length)throw safeError(QUERY_FAILED);
  const safe:Record<string,unknown>=Object.create(null);
  for(const column of columns){
   if(!Object.prototype.hasOwnProperty.call(row,column.name))throw safeError(QUERY_FAILED);
   const value=row[column.name];
   if(!(value===null||typeof value==='string'||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value)))throw safeError(QUERY_FAILED);
   safe[column.name]=value;
  }
  bytes+=Buffer.byteLength(JSON.stringify(safe),'utf8');
  if(bytes>maxBytes)throw safeError(QUERY_FAILED);
  return safe;
 });
 return {columns,rows,rowCount:rows.length,truncated:result.truncated,elapsedMs:safeElapsed(result.elapsedMs)};
}
