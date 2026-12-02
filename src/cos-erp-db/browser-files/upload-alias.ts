import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { InputAttachment } from '../../shared/input.js';
import { resolveInputAttachmentFile } from '../../main/session/input-attachments.js';

const ALIAS_TTL_MS = 30 * 60 * 1000;

function uploadName(name: string): string {
  const base = path.win32.basename(path.posix.basename(name))
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '');
  return base && base !== '.' && base !== '..' ? base.slice(0, 255) : 'attachment';
}

async function removeAliasDirectory(directory: string): Promise<void> {
  await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Resolve an already-authorized immutable attachment to a private upload path whose basename
 * preserves the user-visible filename. Chrome derives File.name from the path passed to
 * DOM.setFileInputFiles, while the durable attachment store deliberately uses opaque UUID names.
 *
 * A hard-link keeps this alias zero-copy and on the same private volume. The alias is never
 * returned to the model and is retired shortly after browser dispatch; stale aliases are also
 * pruned whenever another upload is prepared.
 */
export async function resolveBrowserUploadFile(attachment: InputAttachment, now = Date.now()): Promise<string> {
  const backing = await resolveInputAttachmentFile(attachment);
  const root = path.join(path.dirname(backing), '.browser-upload');
  await fs.mkdir(root, { recursive: true });

  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f\d-]{36}$/i.test(entry.name)) continue;
    const directory = path.join(root, entry.name);
    const stat = await fs.stat(directory).catch(() => null);
    if (stat && now - stat.mtimeMs > ALIAS_TTL_MS) await removeAliasDirectory(directory);
  }

  const directory = path.join(root, attachment.id);
  await fs.mkdir(directory, { recursive: true });
  const alias = path.join(directory, uploadName(attachment.name));
  try {
    await fs.link(backing, alias);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const [source, existing] = await Promise.all([fs.stat(backing), fs.stat(alias)]);
    if (source.size !== existing.size) throw new Error('Browser upload alias changed; attach the file again.');
  }
  const touched = new Date(now);
  await fs.utimes(directory, touched, touched).catch(() => undefined);

  const timer = setTimeout(() => { void removeAliasDirectory(directory); }, ALIAS_TTL_MS);
  timer.unref?.();
  return alias;
}

