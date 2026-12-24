import { z } from 'zod';

const key = z.string().trim().min(1).max(100);
const note = z.string().trim().min(1).max(2000);
const file = z.string().trim().min(1).max(4096);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const requirement = z.object({ id: key, text: note, sheet: z.string().min(1).max(128).optional(), locator: note.optional() }).strict();
const phaseSpec = z.object({
  id: key, title: z.string().trim().min(1).max(160),
  kind: z.enum(['business','integration']),
  requirements: z.array(key).min(1).max(200), dependsOn: z.array(key).max(12),
  files: z.array(file).min(1).max(64), acceptance: note
}).strict();
const workbook = z.object({ path: file, sourceHash: sha, sheets: z.array(z.string().min(1).max(128)).min(1).max(512) }).strict();
const create = z.object({
  op: z.literal('create'), id: key, goal: note, sharedContract: note,
  workbook: workbook.optional(), requirements: z.array(requirement).min(1).max(200),
  phases: z.array(phaseSpec).min(2).max(12)
}).strict();
const revision = z.object({ id: key, expectedRevision: z.number().int().positive() });
export const adaptivePhaseRequestSchema = z.discriminatedUnion('op', [
  create,
  z.object({ op: z.literal('suggest'), workbook }).strict(),
  z.object({ op: z.literal('status'), id: key.optional(), phaseId: key.optional() }).strict(),
  revision.extend({ op: z.literal('claim'), phaseId: key.optional() }).strict(),
  revision.extend({ op: z.literal('checkpoint'), phaseId: key, review: note, reviewSteps: note }).strict(),
  revision.extend({ op: z.literal('block'), phaseId: key, reason: note }).strict(),
  revision.extend({ op: z.literal('resume'), phaseId: key, reason: note }).strict(),
  revision.extend({ op: z.literal('reopen'), phaseId: key, reason: note }).strict(),
  revision.extend({ op: z.literal('abandon'), reason: note }).strict()
]);
export type AdaptivePhaseRequest = z.infer<typeof adaptivePhaseRequestSchema>;
const checkpoint = z.object({
  taskKey: z.string().min(1).max(160), taskRevision: z.number().int().positive(),
  acceptedAt: z.string().datetime(), review: note, reviewSteps: note,
  verificationIds: z.array(sha).min(1).max(200),
  files: z.array(z.object({ path: file, before: sha.nullable(), after: sha.nullable() }).strict()).max(64)
}).strict();
export const adaptivePhasePlanSchema = create.omit({ op: true, phases: true }).extend({
  revision: z.number().int().positive(), status: z.enum(['active','complete','abandoned']),
  updatedAt: z.string().datetime(), reason: note.nullable(),
  phases: z.array(phaseSpec.extend({
    taskKey: z.string().min(1).max(160), attempt: z.number().int().positive(),
    state: z.enum(['pending','in_progress','blocked','passed']),
    startedAt: z.string().datetime().nullable(), blocker: note.nullable(),
    checkpoint: checkpoint.nullable(),
    history: z.array(checkpoint).max(50),
    retiredTaskKeys: z.array(z.string().min(1).max(160)).max(50).default([])
  }).strict()).min(2).max(12)
}).strict();
export type AdaptivePhasePlan = z.infer<typeof adaptivePhasePlanSchema>;

