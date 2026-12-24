// Run explicitly on the local Codex host. No writes to TFVC customer projects.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { LINKQ_TASK_POLICY } from '../src/cos-erp-db/engineering/profiles/linkq-policy.ts';

const root = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const agents = path.join(root, 'AGENTS.md');
const policy = path.join(root, 'linkq-erp-policy.md');
const start = '<!-- LINKQ_ERP_POLICY_ROUTER_BEGIN -->';
const end = '<!-- LINKQ_ERP_POLICY_ROUTER_END -->';
const route = [
  start,
  '## LinkQ ERP task router (local TFVC only)',
  'When the actual task target resolves to a project beneath a directory named Source-Control-Mapping and its source contains LinkQ module/solution evidence, read the current policy before analysis or edits: call engineering context for the exact approved projectRoot and read the full returned policy and prepareSchema. For Guided, the local policy file ' + policy.replaceAll('\\', '/') + ' is an additional reference when readable. Confirm the owning project and its own AGENTS.md, even when the current chat workspace is a parent or a different folder. If local reading is denied, do not circumvent sandbox or approved roots; use the authorized context response. If that response is missing or mismatched, stop edits.',
  'Checking the live workflow mode is mandatory for LinkQ tasks regardless of skill selection. In Standard use ordinary Core edits under workspace permissions and the returned LinkQ Coding Standard. Standard needs no Engineering task, contract, patchPermit, workbook review, or Q01–Q30 gate. The admission and recovery rules below apply in Guided. Do not apply it to unrelated side projects. If the target is ambiguous, resolve it before writing. Use the available COS tools; if workbook_inspect is not available yet, inspect the visible workbook and actual images by approved local tools without claiming complete review from text alone.',
  'For an unchanged admitted task, retain verified context, taskKey, revision and evidence; do not repeat context/prepare or revoke the current admission unnecessarily. Refresh for a new task, target, caller, scope, stale evidence or policy uncertainty. Batch independent bounded reads via Core exec, preserve dependency ordering, and run only applicable checks. Never skip a required contract, validation or quality gate to meet a time target.',
  'Only delegate when the user explicitly requests multi-agent work. For every native Codex sub-agent and every reused/resumed worker, include the exact approved owning target projectRoot and the policy file path in the assignment. Require that worker to call engineering context with its own caller and exact projectRoot, independently read the returned policy/prepareSchema and verify the profile before ERP work. The local file is optional if sandbox or approved roots prevent reading it; do not attempt bypasses. Stop edits on mismatch or unavailable tools. Each Guided worker must run contract_check(before) and use only its own returned patchPermit; never share the Lead permit or assume inherited instructions are current. Do not delegate recursively.',
  end
].join('\n');
const readOptional = async file => {
  try { return await fs.readFile(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
const old = await readOptional(agents);
const oldPolicy = await readOptional(policy);
const original = old ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(old) : '';
const first = original.indexOf(start), last = original.indexOf(end);
if ((first === -1) !== (last === -1) || (first !== -1 && (last < first || original.indexOf(start, first + start.length) !== -1 || original.indexOf(end, last + end.length) !== -1))) {
  throw new Error('Malformed managed section; inspect AGENTS.md manually.');
}
const newline = original.includes('\r\n') ? '\r\n' : '\n';
const section = route.replaceAll('\n', newline);
const next = first < 0 ? original + (original && !original.endsWith('\n') ? newline : '') + (original ? newline : '') + section + newline
  : original.slice(0, first) + section + original.slice(last + end.length);
const nextAgents = Buffer.from(next, 'utf8');
const nextPolicy = Buffer.from(LINKQ_TASK_POLICY + '\n', 'utf8');
if (old?.equals(nextAgents) && oldPolicy?.equals(nextPolicy)) {
  console.log('Already current: ' + agents);
} else if (!process.argv.includes('--apply')) {
  console.log('Dry run: would update ' + agents + ' and ' + policy);
} else {
  await fs.mkdir(root, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  if (old) await fs.writeFile(agents + '.linkq-backup-' + stamp, old, { flag: 'wx' });
  if (oldPolicy) await fs.writeFile(policy + '.backup-' + stamp, oldPolicy, { flag: 'wx' });
  // Publish policy first so the router never names a file that has not been written.
  for (const [file, data] of [[policy, nextPolicy], [agents, nextAgents]]) {
    const temp = file + '.tmp-' + process.pid;
    await fs.writeFile(temp, data, { flag: 'wx' });
    await fs.rename(temp, file);
  }
  console.log('Installed conditional LinkQ router: ' + agents);
  console.log('Policy: ' + policy);
  console.log('Original instruction backup: ' + (old ? agents + '.linkq-backup-' + stamp : '(no original file)'));
}
