# REA plugin integration

This change integrates [morluto/rea](https://github.com/morluto/rea) through the existing CoS
Plugins boundary. REA remains a separate local stdio MCP server and keeps ownership of its binary
session, provider lifecycle and Evidence records. CoS keeps its existing ownership of plugin
installation, process lifetime, MCP connection, tool publication and per-call deadline.

The reviewed catalog recipe pins `rea-agents@6.5.0`, launches `mcp`, and supplies two non-secret
environment defaults: `REA_MCP_INPUT_SCHEMA_PROFILE=compact` and
`REA_MCP_OUTPUT_SCHEMA_PROFILE=off`. A live probe of that exact package on Node 22.23.2 returned
207 tools and 214,803 serialized discovery bytes with those settings, compared with 3,087,942
bytes for the default full catalog. The existing Plugins publication limits are 256 tools and
250,000 schema bytes. The recipe uses a 600-second local tool-call limit; an explicit installation
override remains authoritative.

To keep this generic, catalog entries can now declare `defaultConfig` and
`defaultLongestCallSeconds`. `PluginManager.install()` merges reviewed recipe config underneath
the caller's explicit config, validates the merged plaintext values with the existing secret guard,
and persists that exact result. No REA-specific branch was added to PluginManager.

The recommended Skill `/reverse-engineer-anything` gives ChatGPT target routing for managed .NET,
Electron/JavaScript and active-target native/package analysis, plus Evidence/Unknown discipline.
It is offered through the existing recommended Skills flow and is not installed automatically.
When REA tools are unavailable, the Skill directs the user to the CoS plugin rather than running
REA's client-registration `setup` command.

Verification recorded for this source change:

- `npm test -- --run test/plugins-manager.test.ts test/plugins-installer.test.ts test/recommended-skills.test.ts`: 97 passed, 2 skipped.
- `npm run typecheck`: passed.
- `npm run verify:notices`: passed; package/native-source notice checks remained valid.
- Live `rea-agents@6.5.0` MCP discovery: 207 tools; compact/off catalog 214,803 bytes.

No app package, installed release or native reverse-engineering provider was claimed by these
checks. Those remain separate evidence levels.
