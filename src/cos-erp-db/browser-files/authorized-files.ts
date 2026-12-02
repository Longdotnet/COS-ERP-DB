import type { InputAttachment } from '../../shared/input.js';

const TTL_MS = 30 * 60 * 1000;
const MAX_PER_SESSION = 20;
const generated = new Map<string, Map<string, { attachment: InputAttachment; expiresAt: number }>>();

function prune(sessionId: string, now = Date.now()): Map<string, { attachment: InputAttachment; expiresAt: number }> {
  const files = generated.get(sessionId) ?? new Map();
  for (const [id, entry] of files) if (entry.expiresAt <= now) files.delete(id);
  if (!files.size) generated.delete(sessionId);
  else generated.set(sessionId, files);
  return files;
}

/** Fork-owned grants for files COS itself created for this exact local session. */
export function authorizeGeneratedBrowserFile(sessionId: string, attachment: InputAttachment, now = Date.now()): string {
  const files = prune(sessionId, now);
  while (files.size >= MAX_PER_SESSION) files.delete(files.keys().next().value!);
  files.set(attachment.id, { attachment, expiresAt: now + TTL_MS });
  generated.set(sessionId, files);
  return `attachment:${attachment.id}`;
}

export function generatedBrowserAttachment(sessionId: string, id: string, now = Date.now()): InputAttachment | null {
  return prune(sessionId, now).get(id)?.attachment ?? null;
}

export function resetAuthorizedBrowserFilesForTests(): void {
  generated.clear();
}
