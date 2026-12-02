# COS ERP DB — Codex workflow

When working on ERP projects with COS Core, select the configured database connection for the actual customer and version. Use `list_connections` if uncertain.

- For a known ERP identifier (Form_ID, Report_ID, List_ID, Lookup, menu, parameter, stored procedure or SQL object), start with `database` action `business_trace` (connection + search). Use `business_graph` (connection + search, optional depth and sourceRoot) when tracing dependencies, callers or multi-hop impact.
- For cross-database feature parity, use `business_compare` (baselineConnection + currentConnection + search). For an exact SQL object's columns, DDL, indexes or dependencies, use `object_details` with its objectId and section.
- Use plain read-only `query` for actual rows, filters, business-rule validation and gaps the structured actions cannot cover; simple data questions do not need a graph. Avoid manually rediscovering metadata already available from the structured actions.
- For a running LinkQ incident, start with `incident_workspace` if applicable. Metadata/dependencies are evidence, not proof of runtime execution, authorization or root cause. Verify against current source and actual data; do not assume a different customer's database is equivalent.
- Use `migration_preflight`/`migration_audit`, `result_compare`, or `object_verify` where appropriate to the requested migration, result comparison or deployed SQL definition. Never execute SQL writes through COS read-only database tools.
- For reference-driven code changes, inspect the exact reference implementation, existing target and callers before editing. Preserve local conventions and unrelated changes.
- If using COS through a composed `exec` tool, inspect the live database schema/description if an action or its parameters are unknown. Do not rely on an old session's remembered action list.
