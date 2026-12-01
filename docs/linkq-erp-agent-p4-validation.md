# LinkQ ERP Agent — P4 Quality Gate

Date: 2026-12-01. Branch: feature/linkq-erp-agent-v1.

## Implementation

- `linkq-checklist.ts`: Q01–Q30, mapped to all P0 LQ-01–LQ-20 rules; strict assessment and receipt schemas.
- `linkq-checklist-service.ts`: scope-derived applicability, criterion-specific evidence anchors, current revision/file fingerprints, runtime/build receipt binding and delivery states.
- Engineering prepare exposes the rubric and request schema; `checklist_put` saves a task-bound assessment without incrementing its revision; `quality_gate` exposes all 30 rows with separate machine evidence details, currentness, counts and delivery.
- Policy synchronized to COS and Codex. Non-mapped projects retain the generic workflow.

## Validation

- Final targeted regression run: 7 files, 67/67 tests passed (20 implementation-contract tests; 2 engineering-tool; 2 XLSX workbook; 14 engineering-red-team; 10 engineering-workflow; 10 session-prompt; 9 knowledge).
- Regression covers missing/wrong-kind/duplicate anchors, scope-derived N/A, wrong build project, arbitrary custom success as behavior evidence, review revision/file drift, exact SQL delivery anchors and script-ready versus deployed behavior.
- Typecheck, git diff --check and third-party license notice check passed.
- Codex policy installed; repeat installation reported Already current. AGENTS.md matched its immediate pre-P4 backup: C:\Users\MAYTINHLINKQ\.codex\AGENTS.md.linkq-backup-2026-12-01T06-47-30-397Z.
- Test fixtures use simulated command/SQL runners where appropriate. They establish implementation behavior, not actual ERP runtime or customer acceptance. Existing PDF test emitted a standardFontDataUrl warning without failing.

## Boundaries and next phase

The review is agent-authored and evidence-bound, not proof of semantic correctness or human approval. Structural checks and actual execution receipts are distinct. Runtime Designer and business validation remain pending when no suitable receipt exists. A reviewed SQL-only delivery may be script_ready with Q27 pending, but the overall gate is attention, not pass or deployed.

No customer source/DB edits, TFVC check-in, commit or push, installation of the new COS application or live customer acceptance in this phase. P5 still needs the Nam Hưng representative workflow and actual review by the user. The P0 historical regression cases are not marked passed solely from component tests.
