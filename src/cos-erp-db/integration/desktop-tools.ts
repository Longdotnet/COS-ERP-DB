import type { SurfaceRegistrar } from '../../main/mcp/kernel.js';
import { registerWebAutomationTool } from '../mcp/web-automation-tool.js';
import { registerBrowserFilesTool } from '../mcp/browser-files-tool.js';

/** Fork-owned Desktop extensions. Upstream MCP composition should call only this bridge. */
export function registerCosErpDbDesktopTools(reg: SurfaceRegistrar): void {
  registerBrowserFilesTool(reg);
  registerWebAutomationTool(reg);
}
