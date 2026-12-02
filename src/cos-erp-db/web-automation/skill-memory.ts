import { createHash } from 'node:crypto';
import { readDurable, writeDurableSnapshotSoon } from '../../main/durable.js';
import type { WebAutomationTarget } from './contracts.js';

const STATE = 'cos-web-semantic-skills';
const VERSION = 1 as const;
const MAX_SKILLS = 500;
const MAX_CANDIDATES = 8;

interface CandidateStats {
  candidateKey: string;
  successes: number;
  explicitSuccesses: number;
  failures: number;
  lastUsedAt: number;
}

interface ResolutionSkill {
  skillKey: string;
  candidates: CandidateStats[];
  updatedAt: number;
}

const skills = new Map<string, ResolutionSkill>();
let loaded = false;
let loading: Promise<void> | null = null;

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalized(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}

function semanticContextLine(value: string): string {
  return normalized(value.replace(/^\s*(?:\[[^\]]+\]|\d+:)\s*/, ''));
}

function validHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function snapshot(): unknown {
  const rows = [...skills.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_SKILLS)
    .map(skill => ({
      skillKey: skill.skillKey,
      updatedAt: skill.updatedAt,
      candidates: [...skill.candidates]
        .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
        .slice(0, MAX_CANDIDATES)
        .map(candidate => ({ ...candidate }))
    }));
  return rows.length ? { version: VERSION, skills: rows } : null;
}

async function ensureLoaded(): Promise<void> {
  if (loaded) return;
  if (!loading) loading = (async () => {
    const saved = await readDurable<unknown>(STATE);
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      const root = saved as Record<string, unknown>;
      if (root.version === VERSION && Array.isArray(root.skills)) {
        for (const value of root.skills.slice(0, MAX_SKILLS)) {
          if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
          const row = value as Record<string, unknown>;
          if (!validHash(row.skillKey) || !Array.isArray(row.candidates)) continue;
          const candidates = row.candidates.slice(0, MAX_CANDIDATES).flatMap(candidateValue => {
            if (!candidateValue || typeof candidateValue !== 'object' || Array.isArray(candidateValue)) return [];
            const candidate = candidateValue as Record<string, unknown>;
            if (!validHash(candidate.candidateKey)) return [];
            const successes = Number.isInteger(candidate.successes) && Number(candidate.successes) >= 0 ? Number(candidate.successes) : 0;
            const explicitSuccesses = Number.isInteger(candidate.explicitSuccesses) && Number(candidate.explicitSuccesses) >= 0 ? Number(candidate.explicitSuccesses) : 0;
            const failures = Number.isInteger(candidate.failures) && Number(candidate.failures) >= 0 ? Number(candidate.failures) : 0;
            const lastUsedAt = Number.isFinite(candidate.lastUsedAt) && Number(candidate.lastUsedAt) >= 0 ? Number(candidate.lastUsedAt) : 0;
            return [{ candidateKey: candidate.candidateKey, successes, explicitSuccesses, failures, lastUsedAt }];
          });
          if (candidates.length) skills.set(row.skillKey, {
            skillKey: row.skillKey,
            candidates,
            updatedAt: Number.isFinite(row.updatedAt) && Number(row.updatedAt) >= 0 ? Number(row.updatedAt) : 0
          });
        }
      }
    }
    loaded = true;
  })().finally(() => { loading = null; });
  await loading;
}

export function semanticSkillKey(url: string, actionKind: string, target: WebAutomationTarget): string {
  let host = '';
  try { host = new URL(url).hostname.toLocaleLowerCase(); } catch { host = ''; }
  return hash([
    'semantic-resolution:v1', host, normalized(actionKind), normalized(target.role ?? '*'),
    normalized(target.name), target.match ?? 'exact'
  ].join('\0'));
}

export function semanticCandidateKey(candidate: { role: string; name: string; context: string[] }): string {
  return hash([
    'semantic-candidate:v1', normalized(candidate.role), normalized(candidate.name),
    ...candidate.context.slice(-8).map(semanticContextLine)
  ].join('\0'));
}

export async function preferredSemanticCandidate(skillKey: string): Promise<string | null> {
  await ensureLoaded();
  const skill = skills.get(skillKey);
  if (!skill) return null;
  const eligible = skill.candidates
    .filter(candidate => candidate.explicitSuccesses > 0 || candidate.successes - candidate.failures >= 2)
    .sort((a, b) => (b.successes - b.failures) - (a.successes - a.failures) || b.lastUsedAt - a.lastUsedAt);
  if (!eligible.length) return null;
  if (eligible.length > 1 && (eligible[0]!.successes - eligible[0]!.failures) === (eligible[1]!.successes - eligible[1]!.failures)) return null;
  return eligible[0]!.candidateKey;
}

async function record(skillKey: string, candidateKey: string, success: boolean, explicit = false): Promise<void> {
  await ensureLoaded();
  const now = Date.now();
  const skill = skills.get(skillKey) ?? { skillKey, candidates: [], updatedAt: now };
  let candidate = skill.candidates.find(item => item.candidateKey === candidateKey);
  if (!candidate) {
    candidate = { candidateKey, successes: 0, explicitSuccesses: 0, failures: 0, lastUsedAt: now };
    skill.candidates.push(candidate);
  }
  if (success) {
    candidate.successes += 1;
    if (explicit) candidate.explicitSuccesses += 1;
  }
  else candidate.failures += 1;
  candidate.lastUsedAt = now;
  skill.updatedAt = now;
  skill.candidates.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  if (skill.candidates.length > MAX_CANDIDATES) skill.candidates.length = MAX_CANDIDATES;
  skills.set(skillKey, skill);
  if (skills.size > MAX_SKILLS) {
    const oldest = [...skills.values()].sort((a, b) => a.updatedAt - b.updatedAt)[0];
    if (oldest) skills.delete(oldest.skillKey);
  }
  writeDurableSnapshotSoon(STATE, snapshot);
}

export function recordSemanticResolutionSuccess(skillKey: string, candidateKey: string, explicit = false): Promise<void> {
  return record(skillKey, candidateKey, true, explicit);
}

export function recordSemanticResolutionFailure(skillKey: string, candidateKey: string): Promise<void> {
  return record(skillKey, candidateKey, false);
}

export function resetSemanticSkillMemoryForTests(): void {
  skills.clear();
  loaded = false;
  loading = null;
}
