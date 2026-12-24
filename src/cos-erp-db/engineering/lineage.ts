import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { managedWorkerAllocationIdentity, managedWorkerIsolationRequired } from '../../main/agents.js';
import { getConfig } from '../../main/config.js';
import { currentCall, currentCaller } from '../../main/mcp/call-context.js';
import { getProject, projectWorkspace } from '../../main/projects.js';
import { nativePathIdentity, resolvePath } from '../../main/sandbox.js';
import { isSkillPath, isSkillVirtualPath } from '../../main/skill-access.js';
import type { Root } from '../../shared/types.js';
import { getSession } from '../../main/session/store.js';
import { currentWorkspace } from '../../main/workspace.js';
import { lookupWorkerWorkspace, validateWorkerWorkspaceLease } from '../../main/worktrees/index.js';
import type { EngineeringProjectLineage } from './contracts.js';
import { canonicalEngineeringProfileId, detectRegisteredEngineeringProfile } from './profiles/index.js';
import { detectMappedLinkqWorkspace } from './profiles/linkq.js';

export interface EngineeringLineageOptions {
  profile?: string;
  runtimeFamily?: string | null;
  sourceRevision?: string | null;
  /** Explicit target for callers without a COS project binding; never a chat identity. */
  projectRoot?: string;
}

export interface ResolvedEngineeringLineage {
  lineage: EngineeringProjectLineage;
  workspace: { virtual: string; real: string };
  /** Informational: target was explicitly selected or pinned, rather than learned cwd. */
  explicitTargetSelected?: boolean;
}

// A verified COS conversation may explicitly select its Engineering target without
// changing the ordinary learned cwd. Reading a donor or another module must not
// silently move this target. External/unattributed callers still use projectRoot per call.
const engineeringTargets = new Map<string, { root: string; at: number }>();
function engineeringTargetOwner(): string | null {
  const caller = currentCaller();
  return caller.conversationId ? (caller.setupProfileId ?? '') + ':' + caller.conversationId : null;
}
export function rememberExplicitEngineeringTarget(resolved: ResolvedEngineeringLineage): boolean {
  const owner = engineeringTargetOwner();
  if (!owner) return false;
  engineeringTargets.set(owner, { root: resolved.workspace.virtual, at: Date.now() });
  while (engineeringTargets.size > 128) engineeringTargets.delete(engineeringTargets.keys().next().value!);
  return true;
}
function targetForOwner(owner: string | null, refresh: boolean): string | undefined {
  if (!owner) return undefined;
  const target = engineeringTargets.get(owner);
  if (!target) return undefined;
  if (Date.now() - target.at > 12 * 60 * 60 * 1000) { engineeringTargets.delete(owner); return undefined; }
  if (refresh) target.at = Date.now();
  return target.root;
}

function explicitEngineeringTarget(): string | undefined {
  return targetForOwner(engineeringTargetOwner(), true);
}

/** Broker-proven prime only; a prompt hint, never a pin or filesystem grant for a worker. */
export function workerEngineeringTargetHint(owner: { conversationId: string; setupProfileId: string | null }): string | undefined {
  return targetForOwner(owner.conversationId ? (owner.setupProfileId ?? '') + ':' + owner.conversationId : null, false);
}

export interface EngineeringProjectDefaults {
  profile: string | null;
  runtimeFamily: string | null;
}

const RUNTIME_SCAN_FILE_LIMIT = 80;
const RUNTIME_SCAN_ENTRY_LIMIT = 2_000;
const RUNTIME_SCAN_DEPTH = 4;
const RUNTIME_SCAN_BYTES = 256 * 1024;
const RUNTIME_IGNORES = new Set(['.git', '.vs', 'bin', 'obj', 'node_modules', 'packages', 'dist', 'out']);

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function optional(value: string | null | undefined, max: number): string | null {
  const normalized = value?.trim() ?? '';
  return normalized ? normalized.slice(0, max) : null;
}

export async function readEngineeringProjectDefaults(workspaceReal: string): Promise<EngineeringProjectDefaults> {
  const file = path.join(workspaceReal, '.agents', 'engineering.json');
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 16 * 1024) throw new Error('ENGINEERING_MANIFEST_INVALID: .agents/engineering.json is not a bounded regular file');
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
    return {
      profile: optional(typeof raw.profile === 'string' ? raw.profile : null, 80),
      runtimeFamily: optional(typeof raw.runtimeFamily === 'string' ? raw.runtimeFamily : null, 120)
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { profile: null, runtimeFamily: null };
    if (error instanceof SyntaxError) throw new Error('ENGINEERING_MANIFEST_INVALID: .agents/engineering.json must contain valid JSON');
    throw error;
  }
}

function normalizedRuntime(monikerInput: string): string | null {
  const moniker = monikerInput.trim().toLocaleLowerCase('en-US');
  const modern = /^net(\d+)\.(\d+)(?:[-].*)?$/.exec(moniker);
  if (modern) return `net${modern[1]}`;
  const framework = /^v(\d+)\.(\d+)(?:\.(\d+))?$/.exec(moniker);
  if (framework) return `net${framework[1]}${framework[2]}${framework[3] ?? ''}`;
  if (/^net\d{2,3}$/.test(moniker)) return moniker;
  if (/^netstandard\d+(?:\.\d+)?$/.test(moniker)) return moniker.replace('.', '');
  return null;
}

function runtimeMonikers(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/<TargetFramework(?:s)?>\s*([^<]+?)\s*<\/TargetFramework(?:s)?>/gi)) {
    for (const item of (match[1] ?? '').split(';')) if (item.trim()) found.push(item.trim());
  }
  for (const match of text.matchAll(/<TargetFrameworkVersion>\s*([^<]+?)\s*<\/TargetFrameworkVersion>/gi)) {
    if (match[1]?.trim()) found.push(match[1].trim());
  }
  return found;
}

export async function detectEngineeringRuntimeFamily(workspaceReal: string): Promise<string | null> {
  const candidates: string[] = [];
  const runtimes = new Set<string>();
  let scannedEntries = 0;
  const preferred = path.join(workspaceReal, 'Directory.Build.props');
  try {
    if ((await fs.stat(preferred)).isFile()) {
      const stat = await fs.stat(preferred);
      if (stat.size <= RUNTIME_SCAN_BYTES) {
        const preferredRuntimes = new Set(
          runtimeMonikers(await fs.readFile(preferred, 'utf8'))
            .map(normalizedRuntime)
            .filter((value): value is string => Boolean(value))
        );
        if (preferredRuntimes.size === 1) return [...preferredRuntimes][0]!;
        if (preferredRuntimes.size > 1) return 'mixed';
      }
      candidates.push(preferred);
    }
  } catch { /* optional */ }

  const walk = async (folder: string, depth: number): Promise<void> => {
    if (depth > RUNTIME_SCAN_DEPTH || candidates.length >= RUNTIME_SCAN_FILE_LIMIT || scannedEntries >= RUNTIME_SCAN_ENTRY_LIMIT) return;
    let entries: import('node:fs').Dirent[];
    try { entries = await fs.readdir(folder, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (candidates.length >= RUNTIME_SCAN_FILE_LIMIT || scannedEntries >= RUNTIME_SCAN_ENTRY_LIMIT) break;
      scannedEntries += 1;
      if (entry.isDirectory()) {
        if (!RUNTIME_IGNORES.has(entry.name.toLocaleLowerCase('en-US'))) await walk(path.join(folder, entry.name), depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const extension = path.extname(entry.name).toLocaleLowerCase('en-US');
      if (['.csproj', '.vbproj', '.fsproj', '.props'].includes(extension)) candidates.push(path.join(folder, entry.name));
      if (depth <= 2) {
        const name = entry.name.toLocaleLowerCase('en-US');
        if (name === 'package.json') runtimes.add('node');
        else if (name === 'pyproject.toml' || name === 'requirements.txt' || name === 'pipfile') runtimes.add('python');
        else if (name === 'pom.xml' || name === 'build.gradle' || name === 'build.gradle.kts') runtimes.add('java');
        else if (name === 'go.mod') runtimes.add('go');
        else if (name === 'cargo.toml') runtimes.add('rust');
      }
    }
  };
  await walk(workspaceReal, 0);

  for (const file of [...new Set(candidates)]) {
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > RUNTIME_SCAN_BYTES) continue;
      const text = await fs.readFile(file, 'utf8');
      for (const moniker of runtimeMonikers(text)) {
        const runtime = normalizedRuntime(moniker);
        if (runtime) runtimes.add(runtime);
      }
    } catch { /* one unreadable project file must not break project detection */ }
  }
  if (runtimes.size === 1) return [...runtimes][0]!;
  return runtimes.size > 1 ? 'mixed' : null;
}

export async function resolveEngineeringProjectIdentity(
  workspaceReal: string,
  options: EngineeringLineageOptions = {}
): Promise<{ profile: string; runtimeFamily: string | null }> {
  const defaults = await readEngineeringProjectDefaults(workspaceReal);
  const declaredProfile = optional(options.profile, 80) ?? defaults.profile;
  const mappedLinkq = await detectMappedLinkqWorkspace(workspaceReal);
  const detectedProfile = declaredProfile || mappedLinkq ? null : await detectRegisteredEngineeringProfile(workspaceReal);
  // A caller's generic profile override must not disable mandatory mapped-project policy.
  const profile = mappedLinkq
    ? 'linkq' : canonicalEngineeringProfileId(declaredProfile ?? detectedProfile ?? 'generic');
  const runtimeFamily = optional(options.runtimeFamily, 120)
    ?? defaults.runtimeFamily
    ?? await detectEngineeringRuntimeFamily(workspaceReal);
  return { profile, runtimeFamily };
}

export function engineeringKnowledgeScope(lineage: EngineeringProjectLineage): string {
  return `engineering-${lineage.key}`;
}

export function engineeringLineageKey(rootIdentity: string, profile: string, _runtimeFamily: string | null): string {
  return hash([
    'engineering-lineage:v1',
    rootIdentity,
    profile.toLocaleLowerCase('en-US')
  ].join('\0'));
}

export async function resolveEngineeringLineage(options: EngineeringLineageOptions = {}, roots?: readonly Root[]): Promise<ResolvedEngineeringLineage> {
  const caller = currentCaller();
  const call = currentCall();
  let projectId: string | null = null;
  let workspace: { virtual: string; real: string } | null = null;

  // A managed worker's source project remains useful metadata/instruction context, but it is not
  // the worker's operational filesystem. Match Core's file/command fence here so Engineering
  // discovery, hashing and machine validation observe the same verified checkout that code edits do.
  if (managedWorkerIsolationRequired(caller)) {
    const allocation = managedWorkerAllocationIdentity(caller);
    const lease = allocation && call?.agent === allocation.agentId ? lookupWorkerWorkspace(allocation) : null;
    if (!lease) {
      throw new Error('WORKTREE_OWNER_UNAVAILABLE: the required isolated worker checkout has no verified owner for Engineering');
    }
    const verified = await validateWorkerWorkspaceLease(lease, getConfig().roots);
    workspace = { virtual: verified.workspace.virtual, real: verified.workspace.real };
  }

  if (caller.sessionId) {
    const session = await getSession(caller.sessionId);
    if (session?.projectId) {
      const project = await getProject(session.projectId);
      if (!project) throw new Error('ENGINEERING_PROJECT_UNAVAILABLE: the session project no longer exists');
      projectId = project.id;
      if (!workspace) workspace = await projectWorkspace(project.id);
    }
  }
  const pinnedTarget = options.projectRoot === undefined && !workspace ? explicitEngineeringTarget() : undefined;
  const requestedRoot = options.projectRoot ?? pinnedTarget;
  if (requestedRoot !== undefined) {
    // Validate the actual task target for this invocation. Do not learn it into the
    // legacy shared unattributed cwd, or let it override a bound project/worktree.
    const explicit = await resolvePath(roots ?? getConfig().roots, requestedRoot);
    if (explicit.root.remote || isSkillVirtualPath(explicit.virtual) || isSkillPath(explicit.real)
      || !(await fs.stat(explicit.real)).isDirectory()) {
      throw new Error('ENGINEERING_PROJECT_INVALID: projectRoot must be an approved local project directory');
    }
    if (workspace && nativePathIdentity(workspace.real) !== nativePathIdentity(explicit.real)) {
      throw new Error('ENGINEERING_PROJECT_MISMATCH: projectRoot differs from the bound project or verified worker checkout');
    }
    workspace ??= { virtual: explicit.virtual, real: explicit.real };
  }
  if (!workspace && (caller.conversationId || caller.requestId || caller.sessionId)) {
    const current = currentWorkspace();
    if (current) workspace = { virtual: current.virtual, real: current.real };
  }
  if (!workspace) throw new Error('ENGINEERING_PROJECT_REQUIRED: supply the actual owning project as top-level projectRoot on each Engineering call, or use a COS chat bound to the project');

  const identity = await resolveEngineeringProjectIdentity(workspace.real, options);
  const profile = identity.profile;
  const runtimeFamily = identity.runtimeFamily;
  const sourceRevision = optional(options.sourceRevision, 160);
  const rootIdentity = hash(nativePathIdentity(workspace.real));
  const key = engineeringLineageKey(rootIdentity, profile, runtimeFamily);
  return {
    lineage: { key, projectId, rootIdentity, profile, runtimeFamily, sourceRevision },
    workspace,
    explicitTargetSelected: requestedRoot !== undefined
  };
}
