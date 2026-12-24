import { z } from 'zod';

const sha=z.string().regex(/^[a-f0-9]{64}$/);
const pathname=z.string().min(1).max(4096);
export const semanticReviewBindingSchema=z.object({
  receiptId:sha,
  dispositions:z.array(z.object({
    findingId:sha,
    decision:z.enum(['retain','admitted','not_applicable']),
    note:z.string().trim().min(1).max(2000)
  }).strict()).max(80)
}).strict();
export const semanticReceiptSchema=z.object({
  version:z.literal(1),id:sha,taskKey:z.string().min(1).max(160),taskRevision:z.number().int().positive(),
  contractHash:sha,phase:z.enum(['before','after']),capturedAt:z.string().datetime(),
  framework:z.string().max(32),languageVersion:z.string().max(32),
  defines:z.array(z.string().max(80)).max(32),
  inputs:z.array(z.object({path:pathname,sha256:sha}).strict()).min(1).max(97),
  coverage:z.array(z.object({path:pathname,errors:z.number().int().nonnegative(),
    inactiveCodeHash:sha.nullable().optional()}).strict()).min(1).max(16),
  globalErrors:z.number().int().nonnegative(),semanticErrors:z.number().int().nonnegative(),
  truncated:z.boolean(),
  findings:z.array(z.object({id:sha,kind:z.string().max(80),path:pathname,line:z.number().int().positive(),
    column:z.number().int().positive(),api:z.string().max(500).nullable(),fingerprint:sha.nullable(),evidenceLevel:z.string().max(80)}).strict()).max(80)
}).strict();
export type SemanticReviewBinding=z.infer<typeof semanticReviewBindingSchema>;
export type SemanticReceipt=z.infer<typeof semanticReceiptSchema>;
