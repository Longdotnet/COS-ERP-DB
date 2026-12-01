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
  'When the actual task target resolves to a project beneath a directory named Source-Control-Mapping and its source contains LinkQ module/solution evidence, read the full local policy file ' + policy.replaceAll('\\', '/') + ' before analysis or edits. Confirm the owning project and its own AGENTS.md, even when the current chat workspace is a parent or a different folder.',
  'This is mandatory for LinkQ tasks regardless of skill selection. Do not apply it to unrelated side projects. If the target is ambiguous, resolve it before writing. Use the available COS tools; if workbook_inspect is not available yet, inspect the visible workbook and actual images by approved local tools without claiming complete review from text alone.',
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
