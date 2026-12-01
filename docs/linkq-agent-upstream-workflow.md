# COS ERP DB: single-app LinkQ integration and upstream maintenance

## Ownership

Keep one deployed COS ERP DB and the existing Core/optional Desktop/Plugins surfaces. LinkQ is a project profile and an Engineering extension, not a second Electron application, a worker swarm, or a second connector. Keep customer-specific code under `src/cos-erp-db/`, with the small session prompt hook in `src/main/session/prompt.ts`, explicit dependencies and packaging resources. Preserve fork identity, existing permissions, database configuration, chat history and optional plugins.

The mandatory mapped LinkQ profile detects the exact Source-Control-Mapping path segment and LinkQ project markers. Select the actual approved customer project; inspect source and database identity before editing. No direct database writes, automatic TFVC check-in, or global file write interception. Non-LinkQ repositories retain the generic workflow.

## Git ancestry

- `origin`: https://github.com/Longdotnet/COS-ERP-DB.git
- `upstream`: https://github.com/totec448-spec/chat-on-steroids.git
- The fork base `85b2502a` contains the previous 2.1.53 integration `8cb3b385`.
- Its old upstream parent `121301488ee4810ac828ef752722f75a7e518edf` has the identical full Git tree `37e07f04b96429ed5329f4e6cb582d92a76146f0` as `21482091d03cc0942a08def49288ddf51937947e` in the rewritten upstream history. The old parent is already in the fork; the equivalent new parent is an ancestor of the fetched upstream main. An ancestry-only merge can record that exact equivalence without altering any file, without replacing the fork tree, and without rewriting published commits. Do not use an ours-strategy merge against an unverified newer upstream tip.
- 2.1.57 (`6488f3d2` at the 2026-12-01 fetch) is not included merely by bridging the equal 2.1.53 tree. Treat version upgrades as separate integrations.

## Every upstream update

1. Work in the real COS ERP DB repository. Inspect branch, remotes, staged/unstaged/untracked changes and existing running process. Do not switch or overwrite a dirty shared checkout. Preserve unrelated local work; use an isolated Git worktree for the integration if needed (not another deployed app).
2. If the history is shallow, obtain complete history from the fork. `git fetch origin`, then `git fetch --no-tags upstream main`. Verify `git merge-base HEAD upstream/main`, `git rev-list --left-right --count HEAD...upstream/main`, upstream version and changed files. If an upstream rewrite is detected, investigate exact tree equivalence; do not force an unrelated-histories merge.
3. Create an integration branch from the committed current fork tip in a clean worktree. Record the pre-upgrade SHA. Merge the verified upstream target using a normal merge (no blanket ours/theirs). Reconcile conflicts by reading both implementations. Preserve `src/cos-erp-db/`, fork name/appId/userData, connector surfaces, authorization, local update policy and native packaging. Do not replace the fork with upstream binaries.
4. Reconcile lockfile dependencies and run the appropriate dependency install in the integration checkout. Keep exact pins and licenses. Run `powershell -NoProfile -File scripts/verify-linkq-agent.ps1` on Windows; it runs typecheck, focused engineering and real loopback MCP regressions, native packaging configuration test, notices and build. Also run affected upstream tests and full project CI checks where practical. Package and run the existing packaged-runtime gate if making an installer. The opt-in real customer P5 tests require explicitly prepared QA workspaces, not production/customer edits.
5. Review changed files and actual exit codes. Test that a mapped project activates LinkQ and an unrelated repo remains generic; inspect Core tools/list and actual calls, old project state migration and current UI/plugin behavior. Distinguish local HTTP integration from the live ChatGPT connector. Keep runtime/customer acceptance pending when untested.
6. Only after successful review, advance the fork's maintained branch. Fast-forward the real checkout only when its current revision and local changes have been verified compatible. Do not auto-push or auto-install. Preserve the existing app profile and its data. Build into a separate output directory if the current application is open (`-OutDir out-linkq-next`); close the running app normally, then activate the reviewed output or install a verified fork package. Reopen only the same COS instance. Refresh the Core connector if ChatGPT cached its old tool schema. No second MCP registration needed.

## Normal use

Open the existing COS ERP DB. Select the exact customer project within Source-Control-Mapping, and use Core in the normal chat. Ask for the task in business terms, with exact database/customer, reference implementation if authorized, and attached TLGP workbook if relevant. The model is still the existing ChatGPT model, not a new model; profile instructions and Engineering actions supply evidence and validation. For a read-only smoke test, ask for engineering context/profile, prepare a small investigation, and verify that the four actions `workbook_inspect`, `contract_put`, `contract_check`, `checklist_put` are advertised. An incomplete task must not become Machine Verified.

For future updates, ask: "Fetch the official Chat On Steroids upstream; integrate its newest verified version into my COS ERP DB, retain all ERP/LinkQ changes and unrelated local work, run the regression gate and affected upstream tests, build for the existing profile, and report any conflict or unverified runtime step."

The existing Codex router installer is independent of app deployment: `node --experimental-transform-types scripts/install-linkq-codex-policy.mjs` (dry run), add `--apply` only for a deliberate policy update. Codex can follow the local policy, but COS machine evidence requires the live Core tools.
