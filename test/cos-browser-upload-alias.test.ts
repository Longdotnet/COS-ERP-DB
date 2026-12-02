import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { initSessionStore } from '../src/main/session/store.js';
import { stageInputAttachment } from '../src/main/session/input-attachments.js';
import { resolveBrowserUploadFile } from '../src/cos-erp-db/browser-files/upload-alias.js';

let directory: string;
beforeEach(async () => { directory = await makeTempDir('cos-browser-upload-'); initSessionStore(directory); });
afterEach(async () => { await removeTempDir(directory); });

it('preserves the authorized attachment basename for Chrome without exposing the opaque backing filename', async () => {
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const attachment = await stageInputAttachment({ name: 'current-screen.png', bytes }, new Set());
  const upload = await resolveBrowserUploadFile(attachment, 1_000_000);
  expect(path.basename(upload)).toBe('current-screen.png');
  expect(path.basename(path.dirname(upload))).toBe(attachment.id);
  expect(await fs.readFile(upload)).toEqual(Buffer.from(bytes));
  expect(upload).not.toBe(path.join(directory, 'input-attachments', attachment.id));
});

