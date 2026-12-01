import { promises as fs } from 'node:fs';
import path from 'node:path';

export const LINKQ_ENGINEERING_PROFILE = {
  id: 'linkq',
  title: 'LINKQ Engineering',
  principles: [
    'Preserve LINKQ engineering identity, not historical implementation mistakes.',
    'For an explicitly designated working implementation, inspect and follow that reference first; use current-project analogues to preserve compatibility and style.',
    'Otherwise prefer analogues from the same runtime family and module before broader repository examples.',
    'Infer conventions from multiple implementations; one existing file is evidence, not a standard.',
    'Classify findings as convention, business rule, legacy debt or engineering improvement before copying them.',
    'Keep deltas minimal and compatible. For a scoped bug fix or reference port, reuse the existing forms, helpers, service and configuration path; introduce no new architecture or optional improvements without explicit scope or verified necessity.',
    'Match project naming, SQL, comments and summaries while avoiding AI-style explanatory noise.',
    'Treat large-data claims as unproven without production-scale or runtime evidence.'
  ],
  analogueTarget: { min: 3, max: 7 },
  preferredEvidenceOrder: [
    'user-designated working implementation for the requested behavior',
    'same runtime family and module',
    'same feature family',
    'current project policy and skills',
    'database contract/configuration',
    'broader LINKQ implementation',
    'vendor documentation',
    'general external practice'
  ],
  qualityDimensions: [
    'project-convention',
    'runtime-family-fidelity',
    'minimal-delta',
    'business-correctness',
    'sql-quality',
    'large-data-scale',
    'maintainability',
    'comment-summary-style',
    'evidence-grounding',
    'restraint'
  ]
} as const;

const LINKQ_DETECT_MAX_ENTRIES = 400;
const LINKQ_DETECT_MAX_DEPTH = 3;
const LINKQ_DETECT_IGNORES = new Set(['.git', '.vs', 'bin', 'obj', 'node_modules', 'packages', 'dist', 'out']);

/** Exact path segment, not a substring or an authored task path. */
export function isMappedLinkqPath(workspaceReal: string): boolean {
  const segments = path.resolve(workspaceReal).split(path.sep).filter(Boolean);
  const index = segments.findIndex(segment => segment.toLowerCase() === 'source-control-mapping');
  return index >= 0 && index < segments.length - 1;
}

/** Customer solutions can have arbitrary names. Only accept module evidence inside the mapped tree. */
export async function detectMappedLinkqWorkspace(workspaceReal: string): Promise<boolean> {
  if (!isMappedLinkqPath(workspaceReal)) return false;
  const queue = [{ folder: workspaceReal, depth: 0 }];
  let inspectedFolders = 0;
  const priority = (name: string) => /^linkq\.(?:modules|lists|systems)/i.test(name) ? 0
    : /^(?:src[\d.\-]*|src-net.*|modules(?:-dev)?|userinterface)$/i.test(name) ? 1 : 2;
  for (const { folder, depth } of queue) {
    if (inspectedFolders++ >= LINKQ_DETECT_MAX_ENTRIES) break;
    const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
    if (entries.some(entry => entry.isFile() && (/^LinkQ\.(?:Modules|Lists|Systems)(?:[.\w-]*)\.csproj$/i.test(entry.name) || /^LinkQ.*\.slnx?$/i.test(entry.name)))) return true;
    if (depth >= 5) continue;
    const children = entries.filter(entry => entry.isDirectory()
      && !LINKQ_DETECT_IGNORES.has(entry.name.toLowerCase())
      && !/^(?:deploy(?:_|$)|_backup|_build|_staging|_.*quarantine|backup\d*$)/i.test(entry.name))
      .sort((a, b) => priority(a.name) - priority(b.name) || a.name.localeCompare(b.name));
    for (const entry of children) {
      if (queue.length >= LINKQ_DETECT_MAX_ENTRIES) break;
      queue.push({ folder: path.join(folder, entry.name), depth: depth + 1 });
    }
  }
  return false;
}

/** Profile-owned detector: keeps LINKQ heuristics out of the generic Engineering engine. */
export async function detectLinkqEngineeringProfile(workspaceReal: string): Promise<boolean> {
  if (await detectMappedLinkqWorkspace(workspaceReal)) return true;
  let inspected = 0;
  let hasLinkqSolution = false;
  const walk = async (folder: string, depth: number): Promise<void> => {
    if (depth > LINKQ_DETECT_MAX_DEPTH || inspected >= LINKQ_DETECT_MAX_ENTRIES || hasLinkqSolution) return;
    let entries: import('node:fs').Dirent[];
    try { entries = await fs.readdir(folder, { withFileTypes: true }); }
    catch { return; }

    // Check the current folder before spending the bounded traversal budget in child folders.
    // Large LINKQ roots can otherwise exhaust the budget inside an early directory before the
    // root LinkQ*.sln marker is visited.
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const lower = entry.name.toLocaleLowerCase('en-US');
      if ((lower.endsWith('.sln') || lower.endsWith('.slnx')) && /^linkq(?:\d|[._-]|$)/i.test(entry.name)) {
        hasLinkqSolution = true;
        return;
      }
    }

    for (const entry of entries) {
      if (inspected >= LINKQ_DETECT_MAX_ENTRIES || hasLinkqSolution) break;
      inspected += 1;
      if (entry.isDirectory()) {
        if (!LINKQ_DETECT_IGNORES.has(entry.name.toLocaleLowerCase('en-US'))) {
          await walk(path.join(folder, entry.name), depth + 1);
        }
      }
    }
  };
  await walk(workspaceReal, 0);
  return hasLinkqSolution;
}
