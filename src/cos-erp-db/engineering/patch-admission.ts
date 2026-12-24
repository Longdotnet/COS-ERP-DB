import { createHash, randomUUID } from 'node:crypto';
import { currentCaller } from '../../main/mcp/call-context.js';
import { provenConversation, provenSession } from '../../main/codex/ownership.js';
import { isStandardLinkqPatch } from '../../main/projects.js';
import { getSession } from '../../main/session/store.js';
import { isContained, nativePathIdentity, resolvePath } from '../../main/sandbox.js';
import type { Root } from '../../shared/types.js';
import type { Hunk } from '../../main/codex/apply-patch/index.js';
import type { EngineeringTask } from './contracts.js';
import { resolveEngineeringLineage, type ResolvedEngineeringLineage } from './lineage.js';
import { checkImplementationContract, fileHash, implementationContractBasisCurrent } from './implementation-contract-service.js';
import { isMappedLinkqPath } from './profiles/linkq.js';
import { getEngineeringTasks } from './task-service.js';
import { assertAdaptivePhaseScope } from './adaptive-phase-guard.js';
import { readEngineeringScope, mutateEngineeringScope } from './store.js';
import { implementationContractSchema, type DatabaseReconciliationRequest, type EngineeringPatchJournal } from './implementation-contract.js';

type Grant = {
  resolved: ResolvedEngineeringLineage;
  taskKey: string;
  fingerprint: string;
  expected: Map<string, string | null>;
  at: number;
  journal?:{id:string;ownerHash:string;sequence:number};
};
const grants = new Map<string, Grant>();
const hashContract = (contract: unknown) => createHash('sha256').update(JSON.stringify(contract)).digest('hex');
const fingerprint = (task: EngineeringTask) => hashContract(implementationContractSchema.nullable().parse(task.implementationContract));

function matchesJournalContract(task: EngineeringTask, journal: EngineeringPatchJournal): boolean {
  if (fingerprint(task) === journal.contractHash) return true;
  if (!task.implementationContract?.databaseReconciliations?.length) return false;
  // The first older reconciliation appended the array and recorded its raw
  // key order before the store parsed it. Prove those exact legacy bytes once.
  const { databaseReconciliations, ...contract } = task.implementationContract;
  return hashContract({...contract, databaseReconciliations: databaseReconciliations.map(
    ({ previousDefinition, observedDefinition, ...record }) => ({...record, previousDefinition, observedDefinition})
  )}) === journal.contractHash;
}
const entries = (hashes: ReadonlyMap<string,string|null>) => [...hashes].map(([realIdentity,sha256])=>({realIdentity,sha256}));
const sameHashes = (a: ReadonlyMap<string,string|null>, b: ReadonlyMap<string,string|null>) =>
  a.size===b.size&&[...a].every(([id,hash])=>b.has(id)&&b.get(id)===hash);
const permitOwner = (permit: string) => createHash('sha256').update('external-patch:' + permit).digest('hex');
const ownerKey = () => {
  const caller = currentCaller();
  const chat=provenConversation(caller.requestId,caller.conversationId);
  return chat ? 'chat:' + (caller.setupProfileId ?? '') + ':' + chat : null;
};
// A live grant is short-lived. The durable journal is historical evidence,
// not a grant: recover it only with fresh ownership and exact byte checks.
const maxAge = 12 * 60 * 60 * 1000;
const isProtected = (real: string) => isMappedLinkqPath(real) && /\.(cs|vb|fs|csproj|vbproj|fsproj|resx|sln|slnx|props|targets|sql)$/i.test(real);
function deny(message: string): never { throw new Error('LINKQ_PATCH_CONTRACT_REQUIRED: ' + message); }

async function durableOwner():Promise<string|null>{
  const caller=currentCaller();
  const sessionId=provenSession(caller.requestId,caller.sessionId??null);
  if(!sessionId)return null;
  const chat=provenConversation(caller.requestId,caller.conversationId);
  const session=await getSession(sessionId);
  // The previous frontend of a compacted session is not the current owner.
  // Never promote an anonymous or historical chat by guessing its session.
  if(!session||!chat||session.conversationId!==chat)deny('The caller is not the active frontend of its proven local session.');
  return createHash('sha256').update(JSON.stringify([caller.setupProfileId??'',sessionId])).digest('hex');
}

function activate(resolved:ResolvedEngineeringLineage,task:EngineeringTask,expected:Map<string,string|null>,journal?:EngineeringPatchJournal,externalPermit?:string){
  const owner=externalPermit?null:ownerKey(),token=externalPermit??(owner?undefined:randomUUID());
  grants.set(owner??'permit:'+token,{resolved,taskKey:task.key,fingerprint:fingerprint(task),expected,at:Date.now(),
    ...(journal?{journal:{id:journal.id,ownerHash:journal.ownerHash,sequence:journal.sequence}}:{})});
  for(const [key,grant] of grants)if(Date.now()-grant.at>maxAge)grants.delete(key);
  while(grants.size>128)grants.delete(grants.keys().next().value!);
  return {patchAdmission:'authorized',...(token?{patchPermit:token}:{}),durableRecovery:Boolean(journal)};
}

/** Called only after the live contract_check(before) succeeds. External callers receive a
 * scoped permit rather than borrowing the anonymous chat's grant. No extra OS permissions. */
export async function issueEngineeringPatchGrant(resolved: ResolvedEngineeringLineage, task: EngineeringTask): Promise<{ patchPermit?: string; patchAdmission: string; durableRecovery?:boolean }> {
  const contract = task.implementationContract;
  if (!task.implementationContractRequired || !contract || !implementationContractBasisCurrent(task)) return { patchAdmission: 'not_authorized' };
  const expected=new Map(contract.files.map(f=>[f.realIdentity,f.beforeSha256]));
  const ownerHash=await durableOwner();
  if(!ownerHash){
    const state=await readEngineeringScope(resolved.lineage);
    if(state.patchJournals?.some(j=>j.taskKey===task.key&&matchesJournalContract(task,j)))
      deny('A durable session owns this task journal; external grants cannot replace it.');
    return activate(resolved,task,expected);
  }
  let journal:EngineeringPatchJournal={id:randomUUID(),taskKey:task.key,ownerHash,contractHash:fingerprint(task),sequence:0,updatedAt:Date.now(),
    expected:[...expected].map(([realIdentity,sha256])=>({realIdentity,sha256}))};
  await mutateEngineeringScope(resolved.lineage,state=>{
    const latest=state.tasks.find(t=>t.key===task.key);
    if(!latest||latest.revision!==task.revision||fingerprint(latest)!==journal.contractHash)deny('Task changed during patch admission.');
    const existing=state.patchJournals?.find(j=>j.taskKey===task.key);
    if(existing&&matchesJournalContract(latest,existing)){
      if(existing.ownerHash!==ownerHash)deny('Another proven session owns this task journal.');
      if(existing.pending||existing.expected.length!==expected.size||existing.expected.some(e=>!expected.has(e.realIdentity)||expected.get(e.realIdentity)!==e.sha256))
        deny('Existing journal records implementation deltas. Use contract_check phase resume.');
      journal={...existing,contractHash:journal.contractHash,updatedAt:Date.now()};
    }
    // Retain recoverable journals for current contracts regardless of age.
    // Only superseded contracts can leave this bounded active ledger.
    const others=(state.patchJournals??[]).filter(j=>j.taskKey!==task.key&&state.tasks.some(t=>t.key===j.taskKey&&matchesJournalContract(t,j)));
    if(others.length>=128)deny('Active patch journal limit reached.');
    return {...state,patchJournals:[...others,journal],updatedAt:new Date().toISOString()};
  });
  if(await durableOwner()!==ownerHash)deny('Session ownership changed during admission.');
  return activate(resolved,task,expected,journal);
}
export function revokeCurrentEngineeringPatchGrant(keepLineage?: string): void {
  const owner = ownerKey();
  if (owner && (!keepLineage || grants.get(owner)?.resolved.lineage.key !== keepLineage)) grants.delete(owner);
}

// Serializes check -> patch -> receipt across patch calls in this app. It is not a shell sandbox.
let tail: Promise<unknown> = Promise.resolve();
export function serializeEngineeringPatch<T>(work: () => Promise<T>): Promise<T> {
  const result = tail.then(work);
  tail = result.then(() => undefined, () => undefined);
  return result;
}

type PatchHandoff = {
  projectRoot: string;
  taskKey: string;
  revision: number;
  files: { path: string; action: string; changed: boolean }[];
  recordedJournal: boolean;
};
export type ConfirmPatchHandoff = (handoff: PatchHandoff) => Promise<boolean>;

async function currentPlannedHashes(resolved: ResolvedEngineeringLineage, task: EngineeringTask, roots: readonly Root[]) {
  const actual = new Map<string, string | null>();
  for (const file of task.implementationContract!.files) {
    const current = await resolvePath(roots, file.path, { allowMissing: true });
    if (!isContained(resolved.workspace.real, current.real) || nativePathIdentity(current.real) !== file.realIdentity)
      deny('Planned patch file identity changed: ' + file.path);
    actual.set(file.realIdentity, await fileHash(current.real));
  }
  return actual;
}

/** Session recovery uses only its own historical journal. A separate local
 * approval can transfer custody or register the reviewed state of a legacy task. */
export async function resumeEngineeringPatchGrant(resolved:ResolvedEngineeringLineage,task:EngineeringTask,roots:readonly Root[],
  databaseReview?:readonly DatabaseReconciliationRequest[], query?:Parameters<typeof checkImplementationContract>[4],
  confirmHandoff?:ConfirmPatchHandoff){
  const localOwner = await durableOwner();
  if (!localOwner && !confirmHandoff) deny('Resume requires the active proven local session. Use phase handoff for local approval of a new external permit.');
  if (!localOwner && ownerKey()) deny('The attributed caller must prove its active local session before a handoff.');
  const contract = task.implementationContract;
  if (!task.implementationContractRequired || !contract || !contract.files.length) deny('No existing implementation contract with planned files.');
  const externalPermit = localOwner ? undefined : randomUUID();
  const ownerHash = localOwner ?? permitOwner(externalPermit!);
  const state=await readEngineeringScope(resolved.lineage);
  const previous = state.patchJournals?.find(j => j.taskKey === task.key);
  if (!confirmHandoff && previous?.ownerHash !== ownerHash)
    deny('No durable patch journal belongs to this exact proven session and task. Use phase handoff for local approval.');
  const contractHash = fingerprint(task);
  if (previous && !matchesJournalContract(task, previous))
    deny('The durable patch journal belongs to a different contract revision. Reconcile the original contract; do not capture an edited baseline.');
  let expected: Map<string, string | null>;
  if (previous) {
    expected = new Map(previous.expected.map(e => [e.realIdentity, e.sha256]));
    if (previous.pending) {
      const after = new Map(previous.pending.expected.map(e => [e.realIdentity, e.sha256]));
      const actual = await currentPlannedHashes(resolved, task, roots);
      if (sameHashes(actual, after)) expected = after;
      else if (!sameHashes(actual, expected))
        deny('Interrupted patch has mixed or unknown bytes. Preserve files and reconcile the exact delta; no grant issued.');
    }
  } else {
    expected = await currentPlannedHashes(resolved, task, roots);
    const reported = new Set<string>();
    for (const file of task.changedFiles) {
      const current = await resolvePath(roots, file, { allowMissing: true, base: resolved.workspace.virtual });
      reported.add(nativePathIdentity(current.real));
    }
    const changed = contract.files.filter(file => expected.get(file.realIdentity) !== file.beforeSha256);
    if (!changed.length || changed.length !== reported.size || changed.some(file =>
      !reported.has(file.realIdentity) || (file.action === 'delete') !== (expected.get(file.realIdentity) === null)))
      deny('Review and report the exact legacy file changes before requesting a handoff.');
  }
  const check = await checkImplementationContract(resolved, task, roots, 'before', query, expected, databaseReview);
  if (check.status !== 'ready_for_implementation')
    return {...check, patchAdmission: 'not_authorized', durableRecovery: false};
  if (confirmHandoff) {
    const approved = await confirmHandoff({
      projectRoot: resolved.workspace.virtual, taskKey: task.key, revision: task.revision, recordedJournal: Boolean(previous),
      files: contract.files.map(file => ({
        path: file.path, action: file.action, changed: expected.get(file.realIdentity) !== file.beforeSha256
      }))
    });
    if (!approved) deny('Local approval for this handoff was declined.');
    if (!sameHashes(expected, await currentPlannedHashes(resolved, task, roots)))
      deny('Planned source changed while awaiting local handoff approval.');
  }
  if (await durableOwner() !== localOwner) deny('Session ownership changed during recovery.');
  let recoveredTask = task;
  let recoveredJournal: EngineeringPatchJournal = {
    id: previous?.id ?? randomUUID(), taskKey: task.key, ownerHash, contractHash,
    expected: entries(expected), sequence: (previous?.sequence ?? 0) + (confirmHandoff || previous?.pending ? 1 : 0),
    updatedAt: Date.now()
  };
  await mutateEngineeringScope(resolved.lineage, current => {
    const latest = current.tasks.find(t => t.key === task.key);
    const existing = current.patchJournals?.find(j => j.taskKey === task.key);
    if (!latest || latest.revision !== task.revision || fingerprint(latest) !== contractHash
      || existing?.id !== previous?.id || existing?.ownerHash !== previous?.ownerHash
      || existing?.sequence !== previous?.sequence || existing?.contractHash !== previous?.contractHash)
      deny('Task or patch journal changed during recovery.');
    const now = new Date().toISOString();
    if (check.databaseReconciliations?.length) {
      const implementationContract = {...contract,
        databaseReconciliations: [...(contract.databaseReconciliations ?? []), ...check.databaseReconciliations]};
      recoveredTask = {...task, implementationContract, revision: task.revision + 1, updatedAt: now};
      recoveredJournal = {...recoveredJournal, contractHash: fingerprint(recoveredTask), sequence: recoveredJournal.sequence + 1};
    }
    const others = (current.patchJournals ?? []).filter(j => j.taskKey !== task.key
      && current.tasks.some(t => t.key === j.taskKey && matchesJournalContract(t,j)));
    if (others.length >= 128) deny('Active patch journal limit reached.');
    return {...current, updatedAt: now, patchJournals: [...others, recoveredJournal],
      ...(recoveredTask === task ? {} : { tasks: current.tasks.map(t => t.key === task.key ? recoveredTask : t),
        taskRevisions: [...current.taskRevisions, recoveredTask] })};
  });
  if (await durableOwner() !== localOwner) deny('Session ownership changed during recovery.');
  return {...check, revision: recoveredTask.revision, ...activate(resolved, recoveredTask, expected, recoveredJournal, externalPermit)};
}

// Read-only navigation hint; not admission and not a hash/freshness check.
export async function patchRecoveryCandidate(resolved:ResolvedEngineeringLineage,task:EngineeringTask){
  const grant=grants.get(ownerKey()??'');
  if(grant&&grant.resolved.lineage.key===resolved.lineage.key&&grant.taskKey===task.key&&grant.fingerprint===fingerprint(task)
    &&Date.now()-grant.at<=maxAge){
    if(!grant.journal||await durableOwner().catch(()=>null)===grant.journal.ownerHash)return 'active_grant' as const;
  }
  const ownerHash=await durableOwner().catch(()=>null);
  const state=await readEngineeringScope(resolved.lineage);
  const journal = state.patchJournals?.find(j => j.taskKey === task.key && matchesJournalContract(task,j));
  if (!journal) return 'unavailable' as const;
  return journal.ownerHash === ownerHash ? 'journal_candidate' as const : 'handoff_candidate' as const;
}
export async function admitEngineeringPatch(
  roots: readonly Root[], hunks: readonly Hunk[], resolve: (spelledPath: string) => string, patchPermit?: string
): Promise<{ recordIntent: (finalFiles: ReadonlyMap<string,string|null>) => Promise<void>; recordFailure:()=>void; recordSuccess: (expectedBytes: ReadonlyMap<string, Buffer | null>) => Promise<void> } | null> {
  const operations: { real: string; action: 'create' | 'modify' | 'delete' }[] = [];
  for (const hunk of hunks) {
    operations.push({ real: resolve(hunk.path), action: hunk.kind === 'add_file' ? 'create' :
      hunk.kind === 'delete_file' || (hunk.kind === 'update_file' && hunk.movePath !== null) ? 'delete' : 'modify' });
    if (hunk.kind === 'update_file' && hunk.movePath !== null) operations.push({ real: resolve(hunk.movePath), action: 'create' });
  }
  if (!operations.some(o => isProtected(o.real))) return null;
  if (!patchPermit && await isStandardLinkqPatch(operations.map(operation => operation.real))) return null;
  const owner = ownerKey();
  const grantKey = owner ?? (patchPermit ? 'permit:' + patchPermit : '');
  const journalOwner = () => owner ? durableOwner() : patchPermit ? permitOwner(patchPermit) : null;
  const grant = grants.get(grantKey);
  if (!grant || Date.now() - grant.at > maxAge) deny('No current patch grant for this caller. For an existing task use task_next and contract_check phase resume with its current revision; never recapture the edited baseline. For a new task use the pre-code contract. External callers pass the returned patchPermit.');
  const resolved = await resolveEngineeringLineage({ projectRoot: grant.resolved.workspace.virtual }, roots);
  if (resolved.lineage.key !== grant.resolved.lineage.key) deny('Project identity changed.');
  const task = (await getEngineeringTasks(resolved.lineage, [grant.taskKey]))[0];
  if (!task?.implementationContractRequired || !task.implementationContract || fingerprint(task) !== grant.fingerprint || !implementationContractBasisCurrent(task)) deny('Task or contract changed; review the current task and pre-code evidence.');
  const files = task.implementationContract.files;
  const journals=(await readEngineeringScope(resolved.lineage)).patchJournals??[];
  if(!grant.journal&&journals.some(j=>j.taskKey===task.key&&matchesJournalContract(task,j)))
    deny('A durable session owns the active task journal.');
  if(grant.journal){
    const ownerHash=await journalOwner();
    const current=journals.find(j=>j.id===grant.journal!.id);
    if(ownerHash!==grant.journal.ownerHash||!current||current.pending||current.sequence!==grant.journal.sequence||current.contractHash!==grant.fingerprint
      )deny('Durable session journal changed. Use the current session recovery check.');
  }
  await assertAdaptivePhaseScope(resolved.lineage, task, files.map(f => f.path));
  const byIdentity = new Map(files.map(f => [f.realIdentity, f]));
  const touched = new Map<string, string>();
  for (const op of operations) {
    const id = nativePathIdentity(op.real);
    const file = byIdentity.get(id);
    if (!file) deny('File outside exact approved contract: ' + op.real);
    if (op.action !== file.action && !(op.action === 'modify' && file.action === 'create' && grant.expected.get(id) !== null)) deny('File action differs from contract: ' + file.path);
    if (op.action === 'create' && grant.expected.get(id) !== null) deny('Create would overwrite an existing file: ' + file.path);
    touched.set(id, op.real);
  }
  const assertCurrentSource=async(expected:ReadonlyMap<string,string|null>)=>{
  for (const file of files) {
    const current = await resolvePath(roots, file.path, { allowMissing: true });
    if (nativePathIdentity(current.real) !== file.realIdentity || await fileHash(current.real) !== expected.get(file.realIdentity)) deny('File changed outside the recorded patch scope: ' + file.path + '. Stop and reconcile; do not capture a new baseline over edits.');
  }
  for (const source of task.implementationContract!.sources) {
    if (byIdentity.has(source.realIdentity)) continue;
    const current = await resolvePath(roots, source.path);
    if (nativePathIdentity(current.real) !== source.realIdentity || await fileHash(current.real) !== source.sha256) deny('Reference/caller evidence changed: ' + source.path);
  }
  };
  await assertCurrentSource(grant.expected);
  let intended:Map<string,string|null>|undefined;
  return { recordFailure:()=>{grants.delete(grantKey)}, recordIntent:async finalFiles=>{
    await assertCurrentSource(grant.expected);
    if(finalFiles.size!==touched.size)deny('Verified patch scope differs from admission.');
    const next=new Map(grant.expected);
    for(const [id,real] of touched){
      if(!finalFiles.has(real))deny('Verified patch is missing an admitted file.');
      const bytes=finalFiles.get(real)!;
      next.set(id,bytes===null?null:createHash('sha256').update(bytes,'utf8').digest('hex'));
    }
    if(grant.journal){
      const journal=grant.journal;
      if(await journalOwner()!==journal.ownerHash)deny('Patch ownership changed before patch.');
      await mutateEngineeringScope(resolved.lineage,state=>{
        const current=state.patchJournals?.find(j=>j.id===journal.id);
        const latest=state.tasks.find(t=>t.key===task.key);
        if(!current||current.pending||current.sequence!==journal.sequence||current.contractHash!==grant.fingerprint||!latest||fingerprint(latest)!==grant.fingerprint||!implementationContractBasisCurrent(latest))
          deny('Task or journal changed before patch.');
        return {...state,patchJournals:state.patchJournals!.map(j=>j.id===journal.id?{...j,pending:{expected:entries(next)},sequence:j.sequence+1,updatedAt:Date.now()}:j)};
      });
      journal.sequence++;
    }
    intended=next;
  }, recordSuccess: async expectedBytes => {
    // Only the connector's successfully executed, exact patch updates these receipts.
    // Native shell edits or process races are not intercepted.
    const next = new Map(grant.expected);
    for (const [id, real] of touched) {
      const bytes = expectedBytes.get(real);
      const expected = bytes === undefined ? grant.expected.get(id)! : bytes === null ? null : createHash('sha256').update(bytes).digest('hex');
      if (await fileHash(real) !== expected) {
        grants.delete(grantKey);
        deny('Patch result differs from its recorded delta: ' + real);
      }
      next.set(id, expected);
    }
    if(!intended||!sameHashes(next,intended)){grants.delete(grantKey);deny('Executed patch differs from verified intent.');}
    await assertCurrentSource(next);
    if(grant.journal){
      const journal=grant.journal;
      try{
        await mutateEngineeringScope(resolved.lineage,state=>{
          const current=state.patchJournals?.find(j=>j.id===journal.id);
          const latest=state.tasks.find(t=>t.key===task.key);
          if(!current||!current.pending||current.sequence!==journal.sequence||current.contractHash!==grant.fingerprint||!latest||fingerprint(latest)!==grant.fingerprint||!sameHashes(next,new Map(current.pending.expected.map(e=>[e.realIdentity,e.sha256]))))
            deny('Patch applied but durable journal changed; reconcile exact delta.');
          return {...state,updatedAt:new Date().toISOString(),patchJournals:state.patchJournals!.map(j=>j.id===journal.id?{...j,expected:entries(next),pending:undefined,sequence:j.sequence+1,updatedAt:Date.now()}:j)};
        });
        journal.sequence++;
      }catch(error){grants.delete(grantKey);throw error}
    }
    for (const [id, hash] of next) grant.expected.set(id, hash);
    grant.at = Date.now();
  } };
}
