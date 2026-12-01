# LinkQ ERP Engineering Agent — P3 validation (2026-12-01)

Branch: feature/linkq-erp-agent-v1. Source/component validation, not live COS installation or customer acceptance.

## Changes

- Reused existing Engineering task, revision, review, deliberation, reference, workbook and gate ownership.
- Required mapped LinkQ contract before implementation; profile override and direct unprepared task cannot disable the contract.
- Exact source/plan snapshots, task-bound workbook inventory, explicit target/reference database identity and read-only SQL definition/column fingerprints.
- Rejected out-of-target/donor changes, incomplete new WinForms triplets, contradictory layer plans, missing SQL BACKUP/NEW, stale baselines and incomplete declared implementation deltas.
- Preserved pre-code Knowledge receipts only for verified planned source bytes; other evidence retains live freshness checks.
- Returned the exact contract request schema from prepare; synchronized conditional COS/Codex instructions.

## Recorded results

- Initial P3 tests: 9/9.
- P1/P2/P3 regression: 57/57 across 7 files (before final small P3 hardening).
- Final P3 focused run: 15/15 across implementation-contract.test.ts (13) and engineering-tool.test.ts (2), after hardening.
- Final typecheck, git diff --check, license notices check: exit 0. Notices validated 228 production packages and 7 catalog entries.
- Read-only SQL catalog smoke on actual L60NAMHUNG: dbo.sp_GetLookupTable definition length 16764 bytes, received 16764 bytes, ANSI_NULLS and QUOTED_IDENTIFIER true; dbo.L81DMMAY returned 6 columns, not truncated. SQL bigint length is represented as a string by the driver. This verifies the query shape, not deployment of the new contract action.
- Codex policy installed; immediate repeat dry run reported Already current. Router backup: C:\Users\MAYTINHLINKQ\.codex\AGENTS.md.linkq-backup-2026-12-01T05-42-06-643Z.

## Boundaries

No customer source edits, database writes, TFVC check-in, subagents, commit or push. Installed COS has not been replaced. The 12 P0 agent regression specifications remain not_run until real agent evaluation; component tests are not substitutes. P4 full 30-item checklist and P5 Nam Hung Danh muc may are not implemented/run.

The pre-code contract is a scoped consistency check, not a global write interceptor. It cannot establish whether the agent actually understood visual evidence, selected the correct business semantics or read all necessary source, verify TFVC status notes, detect all unreported workspace edits, prove actual Designer wiring, or prove complete SQL schema/data equality. SQL fingerprint coverage is declared module definitions, SET flags and column metadata, not every index/key/constraint/metadata row. SQL is delivered for user execution. The before check is a read-only protocol step, not a persisted write authorization. Codex instruction-level behavior in a fresh session and live MCP action behavior remain untested. Full criterion-level review and real business acceptance are still required.
