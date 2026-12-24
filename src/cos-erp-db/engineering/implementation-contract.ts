import { z } from 'zod';

const note = z.string().trim().min(1).max(4000);
const filePath = z.string().trim().min(1).max(4096);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const evidenceRole = z.enum(['target', 'caller', 'analogue', 'runtime', 'tfvc']);
const layer = z.enum(['metadata', 'sql', 'form', 'framework', 'configuration', 'test', 'documentation']);
const filePlan = z.object({
  path: filePath,
  action: z.enum(['create', 'modify', 'delete']),
  layer,
  reason: note
}).strict();
const source = z.object({
  path: filePath, role: evidenceRole, note,
  classification: z.enum(['convention', 'business_rule', 'legacy_debt', 'engineering_improvement']).optional()
}).strict();
const db = z.discriminatedUnion('status', [
  z.object({ status: z.literal('not_applicable'), reason: note }).strict(),
  z.object({ status: z.literal('required'), connections: z.array(z.object({
    connection: z.string().trim().min(1).max(64),
    expectedDatabase: z.string().trim().min(1).max(128),
    role: z.enum(['target', 'reference']), reason: note
  }).strict()).min(1).max(4), objects: z.array(z.object({
    connection: z.string().trim().min(1).max(64),
    schema: z.string().trim().min(1).max(128),
    name: z.string().trim().min(1).max(128),
    reason: note
  }).strict()).min(1).max(32), contract: note }).strict()
]);
const section = z.object({ disposition: z.enum(['apply', 'not_applicable']), detail: note }).strict();
export const implementationPlanSchema = z.object({
  mode: z.enum(['existing_extension', 'new_customer', 'reference_port', 'sql_only', 'investigation']),
  owningProject: filePath.nullable(),
  runtime: note,
  tfvc: note,
  sourceEvidence: z.array(source).min(1).max(32),
  analogueException: note.optional(),
  database: db,
  businessFlow: note,
  preservedBehavior: note,
  layerDecisions: z.object({
    metadata: section, sql: section, csharp: section, sharedFramework: section
  }).strict(),
  form: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('none'), reason: note }).strict(),
    z.object({ kind: z.literal('existing'), family: note, lifecycle: note }).strict(),
    z.object({ kind: z.literal('new'), family: note, lifecycle: note,
      code: filePath, designer: filePath, resource: filePath, wiring: note }).strict()
  ]),
  nativeFormTemplates: z.array(z.object({
    designer: filePath,
    codeTemplate: filePath,
    designerTemplate: filePath,
    resourceTemplate: filePath,
    reuse: note
  }).strict()).max(6).optional(),
  style: z.object({ naming: note, comments: note, sql: note, reuse: note }).strict(),
  additions: z.array(z.object({
    kind: z.enum(['helper', 'guard', 'sql_error', 'raw_sql', 'shared_change', 'new_object']),
    symbol: note, reason: note, existingMechanism: note, failurePath: note,
    scopeProof: z.object({
      basis: z.enum(['reference_behavior', 'required_target_incompatibility', 'explicit_user_scope']),
      findingKey: note
    }).strict().optional()
  }).strict()).max(32),
  sqlDelivery: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('none'), reason: note }).strict(),
    z.object({ kind: z.literal('scripts'), backup: filePath, newScript: filePath, rollback: note, verification: note }).strict()
  ]),
  files: z.array(filePlan).max(64),
  validation: z.array(note).min(1).max(32),
  workbookReview: z.array(z.object({
    path: filePath, sourceHash: sha, reviewedSheets: z.array(z.string().min(1).max(128)).max(512),
    visualReview: note, relatedSheets: note, findings: note,
    auditDecisions: z.array(z.object({
      findingId: z.string().min(1).max(128),
      disposition: z.enum(['resolved', 'deferred', 'not_applicable']),
      reason: note,
      evidence: z.array(z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('workbook'), sheet: z.string().min(1).max(128), cell: z.string().regex(/^[A-Z]+\d+$/) }).strict(),
        z.object({ kind: z.literal('source'), path: filePath, locator: note }).strict(),
        z.object({ kind: z.literal('database'), connection: note, schema: note, name: note, detail: note }).strict(),
        z.object({ kind: z.literal('recorded_decision'), decision: note }).strict()
      ])).min(1).max(8)
    }).strict()).max(256).optional(),
    requirementTrace: z.array(z.object({
      requirement: z.string().trim().min(1).max(2000),
      sheet: z.string().min(1).max(128),
      locator: note,
      disposition: z.enum(['keep', 'adapt', 'implement']),
      sourcePaths: z.array(filePath).max(16),
      databaseObjects: z.array(z.object({ connection: note, schema: note, name: note }).strict()).max(16),
      acceptance: note
    }).strict()).max(200).optional()
  }).strict()).max(4)
}).strict();
export type EngineeringImplementationPlan = z.infer<typeof implementationPlanSchema>;
const databaseObjectIdentity = z.object({
  connection: z.string().min(1).max(64), schema: z.string().min(1).max(128),
  name: z.string().min(1).max(128)
});
export const databaseReconciliationRequestSchema = databaseObjectIdentity.extend({
  beforeSha256: sha, observedSha256: sha, reviewNote: note,
  // Legacy contracts store only a digest. A module change needs its exact
  // previous definition, recovered from a backup, rather than a guessed diff.
  previousDefinition: z.string().min(1).max(256 * 1024).optional()
}).strict();
export type DatabaseReconciliationRequest = z.infer<typeof databaseReconciliationRequestSchema>;
const databaseReconciliationSchema = databaseObjectIdentity.extend({
  beforeSha256: sha, observedSha256: sha, reviewNote: note,
  compatibility: z.enum(['additive_columns', 'reviewed_module']),
  addedColumns: z.array(z.string().min(1).max(128)).max(1024),
  previousDefinition: z.string().min(1).max(256 * 1024).optional(),
  observedDefinition: z.string().min(1).max(256 * 1024).optional(),
  recordedAt: z.string().datetime()
}).strict();
export type DatabaseReconciliation = z.infer<typeof databaseReconciliationSchema>;
export const implementationContractSchema = z.object({
  version: z.literal(1),
  basisHash: sha,
  capturedAt: z.string().datetime(),
  plan: implementationPlanSchema,
  sources: z.array(z.object({ path: filePath, realIdentity: note, sha256: sha, role: evidenceRole,
    referenceRootIdentity: sha.nullable() }).strict()).max(32),
  files: z.array(z.object({ path: filePath, realIdentity: note, beforeSha256: sha.nullable(),
    action: filePlan.shape.action, layer,
    beforeSqlConstraintKeys: z.array(z.string().max(1600)).max(128).optional(),
    beforeDesignerFindingKeys: z.array(z.string().max(512)).max(2048).optional(),
    beforePrivateStaticMethods: z.array(z.string().max(512)).max(2048).optional(),
    beforePrivateInstanceMethods: z.array(z.string().max(512)).max(2048).optional(),
    beforeFormDataAccessKeys: z.array(z.string().max(512)).max(2048).optional(),
    nativeFormTemplate: z.object({
      code: filePath, designer: filePath, resource: filePath, baseType: note
    }).strict().optional()
  }).strict()).max(64),
  databaseIdentities: z.array(z.object({ connection: z.string().min(1).max(64),
    database: z.string().min(1).max(128), server: z.string().min(1).max(256),
    role: z.enum(['target', 'reference']) }).strict()).max(4),
  databaseObjects: z.array(z.object({
    connection: z.string().min(1).max(64), schema: z.string().min(1).max(128),
    name: z.string().min(1).max(128), sha256: sha,
    // Retain bounded procedure text for future reconciliations. Older
    // contracts remain valid and can supply hash-verified historical text.
    definition: z.string().min(1).max(256 * 1024).optional()
  }).strict()).max(32),
  databaseReconciliations: z.array(databaseReconciliationSchema).max(256).optional(),
  preCodeEvidence: z.array(z.object({
    evidenceId: sha, contentHash: sha, realIdentity: note, sourceHash: sha
  }).strict()).max(512)
}).strict();
export type EngineeringImplementationContract = z.infer<typeof implementationContractSchema>;
// A journal is evidence of completed Core patches, not a portable permit.
export const patchJournalSchema=z.object({
  id:z.string().uuid(),taskKey:z.string().min(1).max(160),ownerHash:sha,contractHash:sha,
  sequence:z.number().int().nonnegative(),updatedAt:z.number().int().nonnegative(),
  expected:z.array(z.object({realIdentity:note,sha256:sha.nullable()}).strict()).max(64),
  pending:z.object({
    expected:z.array(z.object({realIdentity:note,sha256:sha.nullable()}).strict()).max(64)
  }).strict().optional()
}).strict();
export type EngineeringPatchJournal=z.infer<typeof patchJournalSchema>;
export const implementationContractRequestSchema = z.object({
  taskKey: z.string().trim().min(1).max(160),
  expectedRevision: z.number().int().positive(),
  plan: implementationPlanSchema
}).strict();
