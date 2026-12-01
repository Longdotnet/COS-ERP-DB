import { promises as fs } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { readWorkbookFile, workbookInventory } from '../src/cos-erp-db/knowledge/xlsx-workbook.js';
import { renderWorkbookRange } from '../src/cos-erp-db/knowledge/xlsx-render.js';
import { validateImageBytes } from '../src/main/codex/view-image.js';

const source = process.env.COS_TLGP_REAL_WORKBOOK;
const output = process.env.COS_TLGP_RENDER_OUTPUT;
// Opt-in integration only: no customer files in the repository or ordinary CI.
it.skipIf(process.platform !== 'win32' || !source || !output)('renders the real Nam Hung worksheet overlays in Excel and preserves source bytes', async () => {
  const buffer = await readWorkbookFile(source!);
  const inventory = workbookInventory(buffer);
  await fs.mkdir(output!, { recursive: true });
  const results = [];
  for (const request of [
    { sheet: 'Cập nhật tình trạng hàng hóa', range: 'A1:S37', name: 'Cap_nhat_tinh_trang_hang_hoa.png' },
    { sheet: 'Phiếu cân xe- Thuận Đạo', range: 'A1:Q35', name: 'Phieu_can_xe_Thuan_Dao.png' }
  ]) {
    const started = Date.now();
    const rendered = await renderWorkbookRange(buffer, request.sheet, inventory.sourceHash, request.range);
    expect(await validateImageBytes(rendered.bytes)).toBe('image/png');
    expect(rendered.sourceHash).toBe(inventory.sourceHash);
    await fs.writeFile(path.join(output!, request.name), rendered.bytes);
    results.push({ ...request, bytes: rendered.bytes.length, elapsedMs: Date.now() - started, sourceHash: rendered.sourceHash, renderer: rendered.renderer });
  }
  expect(workbookInventory(await readWorkbookFile(source!)).sourceHash).toBe(inventory.sourceHash);
  await fs.writeFile(path.join(output!, 'NATIVE_RENDER_EVIDENCE.json'), JSON.stringify({ results, sourceUnchanged: true }, null, 2));
  console.log(JSON.stringify(results));
}, 240_000);
