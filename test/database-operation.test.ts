import { describe,it,expect } from 'vitest';
import { runDatabaseOperation,databaseOperationSignal,databaseOperationDeadline,withDatabaseEndpointSlot,blockDatabaseEndpoint } from '../src/main/database/operation.js';
const defer=()=>{let done!:()=>void;const promise=new Promise<void>(resolve=>{done=resolve;});return{promise,done};};
describe('bounded database read lifecycle',()=>{
 it('propagates one deadline/signal through nested investigation and rejects a stuck caller',async()=>{
  let effective!:AbortSignal; const started=defer(); const request=new AbortController();
  const running=runDatabaseOperation({signal:request.signal},async(signal,deadline)=>{
    expect(databaseOperationSignal()).toBe(signal);expect(databaseOperationDeadline()).toBe(deadline);effective=signal;started.done();
    return runDatabaseOperation({},async(s,d)=>{expect(s).toBe(signal);expect(d).toBe(deadline);return new Promise<never>(()=>{});});
  });await started.promise;request.abort();await expect(running).rejects.toMatchObject({name:'AbortError'});expect(effective.aborted).toBe(true);
 });
 it('returns explicit deadline rather than frozen promise',async()=>{await expect(runDatabaseOperation({timeoutMs:15},async()=>new Promise<never>(()=>{}))).rejects.toThrow('DATABASE_DEADLINE_EXCEEDED');});
 it('bounds concurrency across same endpoint, queued cancel and cooldown',async()=>{
  const key='fixture-endpoint';const held=defer();const ready=defer();let active=0,max=0;
  const running=Array.from({length:4},()=>withDatabaseEndpointSlot(key,undefined,async()=>{active++;max=Math.max(max,active);if(active===4)ready.done();await held.promise;active--;}));await ready.promise;
  const cancel=new AbortController();const pending=withDatabaseEndpointSlot(key,cancel.signal,async()=>{throw new Error('cancelled work started');});cancel.abort();await expect(pending).rejects.toMatchObject({name:'AbortError'});
  const queued=Array.from({length:16},()=>withDatabaseEndpointSlot(key,undefined,async()=>{}));await expect(withDatabaseEndpointSlot(key,undefined,async()=>{})).rejects.toThrow('DATABASE_BUSY');
  const all=Promise.allSettled(queued);blockDatabaseEndpoint(key);const result=await all;expect(result.every(x=>x.status==='rejected')).toBe(true);held.done();await Promise.all(running);expect(max).toBe(4);await expect(withDatabaseEndpointSlot(key,undefined,async()=>{})).rejects.toThrow('cooling down');
 });
});
