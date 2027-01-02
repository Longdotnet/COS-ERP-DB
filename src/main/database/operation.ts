import { AsyncLocalStorage } from 'node:async_hooks';

export const DATABASE_OPERATION_TIMEOUT_MS = 45_000;
export const DATABASE_QUEUE_TIMEOUT_MS = 8_000;
export const DATABASE_ENDPOINT_CONCURRENCY = 4;
export const DATABASE_ENDPOINT_QUEUE_LIMIT = 16;
export interface DatabaseOperationOptions { signal?: AbortSignal; timeoutMs?: number }
interface Operation { signal: AbortSignal; deadlineMs: number }
const operations = new AsyncLocalStorage<Operation>();

function stopped(message: string, name = 'AbortError'): Error {
  const error = new Error(message); error.name = name; return error;
}
export function databaseAbortError(): Error { return stopped('SQL Server query was cancelled.'); }
function reason(signal: AbortSignal): Error {
  const value = signal.reason;
  return value instanceof Error && value.name === 'TimeoutError' ? value : databaseAbortError();
}
export function databaseOperationSignal(): AbortSignal | undefined { return operations.getStore()?.signal; }
export function databaseOperationDeadline(): number | undefined { return operations.getStore()?.deadlineMs; }

/** Race only the caller-facing result; the actual read still honors signal and owns cleanup. */
export async function waitForDatabaseSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) { void promise.catch(() => undefined); throw reason(signal); }
  let stop!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(reason(signal)); signal.addEventListener('abort', stop, { once: true });
  });
  try { return await Promise.race([promise, cancelled]); }
  finally { signal.removeEventListener('abort', stop); }
}

/** One wall-clock deadline per read operation, inherited by nested DB/source calls. */
export async function runDatabaseOperation<T>(options: DatabaseOperationOptions, fn: (signal: AbortSignal, deadlineMs: number) => Promise<T>): Promise<T> {
  const parent = operations.getStore();
  if (parent && (!options.signal || options.signal === parent.signal)) {
    if (parent.signal.aborted) throw reason(parent.signal);
    return fn(parent.signal, parent.deadlineMs);
  }
  const timeout = Math.min(DATABASE_OPERATION_TIMEOUT_MS, Math.max(1, options.timeoutMs ?? DATABASE_OPERATION_TIMEOUT_MS));
  const deadlineMs = Math.min(Date.now() + timeout, parent?.deadlineMs ?? Infinity);
  const controller = new AbortController();
  const inputs = [parent?.signal, options.signal].filter((s): s is AbortSignal => !!s);
  const stops = inputs.map(signal => { const stop = () => controller.abort(reason(signal)); if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });return {signal,stop}; });
  const timer = setTimeout(() => controller.abort(stopped('DATABASE_DEADLINE_EXCEEDED: read operation exceeded its time budget.', 'TimeoutError')), Math.max(1, deadlineMs-Date.now()));
  timer.unref?.();
  try {
    if (controller.signal.aborted) throw reason(controller.signal);
    return await operations.run({signal:controller.signal,deadlineMs}, () => waitForDatabaseSignal(Promise.resolve().then(() => fn(controller.signal, deadlineMs)),controller.signal));
  } finally { clearTimeout(timer); for (const {signal,stop} of stops) signal.removeEventListener('abort',stop); }
}

interface Waiter { start: () => void; stop: (error:Error) => void }
interface Gate { active: number; queue: Waiter[] }
const endpointGates = new Map<string, Gate>();
const blockedEndpoints=new Map<string,number>();
export function blockDatabaseEndpoint(key:string):void { blockedEndpoints.set(key,Date.now()+15_000);const gate=endpointGates.get(key);if(gate)for(const waiter of [...gate.queue])waiter.stop(new Error('DATABASE_BUSY: SQL Server cancellation is cooling down.')); }
function reserveEndpoint(key: string, signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) return Promise.reject(reason(signal));
  if((blockedEndpoints.get(key)??0)>Date.now())return Promise.reject(new Error('DATABASE_BUSY: SQL Server cancellation is cooling down.'));blockedEndpoints.delete(key);
  const gate = endpointGates.get(key) ?? {active:0,queue:[]}; endpointGates.set(key,gate);
  const release = () => { gate.active--; while (gate.active < DATABASE_ENDPOINT_CONCURRENCY && gate.queue.length) gate.queue.shift()!.start(); if (!gate.active&&!gate.queue.length) endpointGates.delete(key); };
  const issue = () => {gate.active++;let done=false;return()=>{if(!done){done=true;release();}};};
  if(gate.active<DATABASE_ENDPOINT_CONCURRENCY)return Promise.resolve(issue());
  if(gate.queue.length>=DATABASE_ENDPOINT_QUEUE_LIMIT)return Promise.reject(new Error('DATABASE_BUSY: too many queued requests for this SQL Server.'));
  return new Promise((resolve,reject)=>{
    let pending=true;let timer:ReturnType<typeof setTimeout>;
    const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);};
    const remove=()=>{const i=gate.queue.indexOf(waiter);if(i>=0)gate.queue.splice(i,1);if(!gate.active&&!gate.queue.length)endpointGates.delete(key);};
    const stop=(error:Error)=>{if(!pending)return;pending=false;cleanup();remove();reject(error);};
    const abort=()=>stop(reason(signal!));
    const waiter:Waiter={start:()=>{if(!pending)return;if(signal?.aborted){stop(reason(signal));return;}pending=false;cleanup();resolve(issue());},stop};
    timer=setTimeout(()=>stop(new Error('DATABASE_BUSY: queued request exceeded 8 seconds.')),DATABASE_QUEUE_TIMEOUT_MS);timer.unref?.();
    signal?.addEventListener('abort',abort,{once:true});gate.queue.push(waiter);
  });
}
export async function withDatabaseEndpointSlot<T>(endpoint:string, signal:AbortSignal|undefined, fn:()=>Promise<T>):Promise<T>{
  const release=await reserveEndpoint(endpoint,signal);try{return await fn();}finally{release();}
}
