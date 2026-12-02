import { desktopCapturer, screen } from 'electron';
import { z } from 'zod';
import { currentCall } from '../../main/mcp/call-context.js';
import { failIdentity, type SurfaceRegistrar, type ToolAnnotations, type ToolResult } from '../../main/mcp/kernel.js';
import { toolDeclaration } from '../../main/mcp/tool-declarations.js';
import { readEvents } from '../../main/session/store.js';
import { listInputs } from '../../main/session/input.js';
import { stageInputAttachment } from '../../main/session/input-attachments.js';
import { authorizeGeneratedBrowserFile } from '../browser-files/authorized-files.js';

const schema = z.object({ action: z.enum(['list', 'capture_screen']) }).strict();

function result(value: unknown): ToolResult {
  // Nested browser_operator calls consume the same { value } envelope as the
  // upstream browser tools. Keep the model-facing text compact, but preserve
  // one consistent structured contract for direct and nested callers.
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: { value } };
}

async function retainedInputAttachments(): Promise<Set<string>> {
  return new Set((await listInputs())
    .filter(row => !['sent', 'failed', 'cancelled'].includes(row.state))
    .flatMap(row => row.attachments?.map(file => file.id) ?? []));
}

async function recordedFileRefs(sessionId: string) {
  const events = await readEvents(sessionId, { kinds: ['user_message'] });
  const files = new Map<string, { fileRef: string; name: string; size: number; mimeType: string }>();
  for (const event of events) {
    if (event.kind !== 'user_message') continue;
    for (const attachment of event.attachments ?? []) files.set(attachment.id, {
      fileRef: `attachment:${attachment.id}`,
      name: attachment.name,
      size: attachment.size,
      mimeType: attachment.mimeType
    });
  }
  return [...files.values()].slice(-50);
}

async function capturePrimaryScreen(sessionId: string) {
  const display = screen.getPrimaryDisplay();
  const width = Math.max(1, Math.round(display.size.width * display.scaleFactor));
  const height = Math.max(1, Math.round(display.size.height * display.scaleFactor));
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height }, fetchWindowIcons: false });
  const source = sources.find(item => String(item.display_id) === String(display.id)) ?? sources[0];
  if (!source || source.thumbnail.isEmpty()) throw new Error('BROWSER_SCREEN_CAPTURE_UNAVAILABLE: primary display capture returned no pixels.');
  const bytes = source.thumbnail.toPNG();
  const attachment = await stageInputAttachment({ name: 'current-screen.png', bytes: new Uint8Array(bytes) }, await retainedInputAttachments());
  const fileRef = authorizeGeneratedBrowserFile(sessionId, attachment);
  return { fileRef, name: attachment.name, size: attachment.size, mimeType: attachment.mimeType, width, height };
}

export function registerBrowserFilesTool(reg: SurfaceRegistrar): void {
  if (!reg.exposedCaps.screen) return;
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false } as ToolAnnotations;
  reg.register('browser_files', toolDeclaration('browser_files', () => ({
    title: 'Browser File References',
    description: 'Create or inspect safe browser-upload fileRefs without exposing local filesystem paths. list returns user attachments recorded in this exact COS session. capture_screen captures the current primary display at native pixel scale into an immutable staged PNG and returns a short-lived same-session fileRef.',
    inputSchema: schema,
    annotations
  })), async input => {
    const sessionId = currentCall()?.caller.sessionId;
    if (!sessionId) return failIdentity('BROWSER_FILE_REF_IDENTITY_REQUIRED: an exact current COS session is required.');
    return reg.guarded('screen', 'browser_files', async () => result(input.action === 'list'
      ? { files: await recordedFileRefs(sessionId) }
      : await capturePrimaryScreen(sessionId)));
  });
}
