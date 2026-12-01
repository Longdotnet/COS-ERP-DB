import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertWorkbookNativeRenderSafe, workbookInventory } from './xlsx-workbook.js';

const execute = promisify(execFile);
// Explicit native render only; fixed script, no interpolation of workbook/sheet/range into code.
const EXCEL_RENDER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$job = Get-Content -LiteralPath $env:COS_XLSX_RENDER_JOB -Raw -Encoding UTF8 | ConvertFrom-Json
$app = $null
$book = $null
$blank = $null
$sheet = $null
$area = $null
$setup = $null
function Release-Com($o) { if ($null -ne $o) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($o) } }
try {
  $app = New-Object -ComObject Excel.Application
  $app.Visible = $false
  $app.DisplayAlerts = $false
  $app.EnableEvents = $false
  $app.AskToUpdateLinks = $false
  $app.AutomationSecurity = 3
  # Set manual calculation before opening the inspected snapshot.
  $blank = $app.Workbooks.Add()
  $app.Calculation = -4135
  $app.CalculateBeforeSave = $false
  $book = $app.Workbooks.Open([string]$job.input, 0, $true)
  $sheet = $book.Worksheets.Item([string]$job.sheet)
  if ($sheet.Visible -ne -1) { throw 'Requested worksheet is not visible.' }
  $area = $sheet.Range([string]$job.range)
  $setup = $sheet.PageSetup
  $setup.PrintArea = $area.Address()
  $setup.Orientation = if ($area.Width -gt $area.Height) { 2 } else { 1 }
  $setup.Zoom = $false
  $setup.FitToPagesWide = 1
  $setup.FitToPagesTall = 1
  $setup.LeftMargin = 12
  $setup.RightMargin = 12
  $setup.TopMargin = 12
  $setup.BottomMargin = 12
  $setup.CenterHorizontally = $false
  $setup.CenterVertically = $false
  $setup.PrintTitleRows = ''
  $setup.PrintTitleColumns = ''
  $setup.LeftHeader = ''; $setup.CenterHeader = ''; $setup.RightHeader = ''
  $setup.LeftFooter = ''; $setup.CenterFooter = ''; $setup.RightFooter = ''
  # Export only the selected visible sheet/range. Source is a disposable, read-only copy.
  $sheet.ExportAsFixedFormat(0, [string]$job.output, 0, $false, $false)
} finally {
  Release-Com $setup
  Release-Com $area
  Release-Com $sheet
  if ($null -ne $book) { try { $book.Close($false) } finally { Release-Com $book } }
  if ($null -ne $blank) { try { $blank.Close($false) } finally { Release-Com $blank } }
  if ($null -ne $app) { try { $app.Quit() } finally { Release-Com $app } }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
}
`;

function cellPosition(value: string): { row: number; col: number } {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(value);
  if (!match) throw new Error('Use a bounded A1 range, for example A1:Q35.');
  let col = 0;
  for (const char of match[1]!) col = col * 26 + char.charCodeAt(0) - 64;
  const row = Number(match[2]);
  if (col > 16_384 || row > 1_048_576) throw new Error('Range outside worksheet.');
  return { row, col };
}

export function boundedWorkbookRenderRange(value: string): string {
  const range = value.trim().toUpperCase();
  const parts = range.split(':');
  if (parts.length !== 2) throw new Error('Use an explicit A1:B2 rectangle.');
  const first = cellPosition(parts[0]!), last = cellPosition(parts[1]!);
  if (last.row < first.row || last.col < first.col || last.row - first.row >= 200 || last.col - first.col >= 80) {
    throw new Error('Render range must be ordered and at most 200 rows by 80 columns; split larger ranges.');
  }
  return range;
}

let rendering = false;

/** Optional Windows-only native print-layout preview. The actual workbook is never saved.
 * This is not automatic semantic review and does not run on text-only inspection. */
export async function renderWorkbookRange(buffer: Buffer, sheetName: string, expectedSourceHash: string, requestedRange: string): Promise<{
  bytes: Buffer; range: string; sourceHash: string; renderer: string;
}> {
  if (process.platform !== 'win32') throw new Error('Native Excel rendering is available only on Windows with Excel installed; inspect original pictures and use an approved Office renderer for other drawings.');
  const inventory = workbookInventory(buffer);
  if (inventory.sourceHash !== expectedSourceHash) throw new Error('Workbook changed since inventory.');
  if (inventory.visible.filter(s => s.name === sheetName && s.kind === 'worksheet').length !== 1) throw new Error('Requested sheet is not a unique visible worksheet.');
  const range = boundedWorkbookRenderRange(requestedRange);
  assertWorkbookNativeRenderSafe(buffer);
  if (rendering) throw new Error('An Excel render is already running; use the existing result or retry after it completes.');
  rendering = true;
  let directory: string | undefined;
  try {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-xlsx-render-'));
    const input = path.join(directory, 'snapshot.xlsx'), output = path.join(directory, 'preview.pdf');
    const jobPath = path.join(directory, 'job.json');
    await fs.writeFile(input, buffer, { flag: 'wx' });
    await fs.writeFile(jobPath, JSON.stringify({ input, output, sheet: sheetName, range }), { flag: 'wx' });
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    await execute(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(EXCEL_RENDER_SCRIPT, 'utf16le').toString('base64')], {
      windowsHide: true, timeout: 90_000, maxBuffer: 64 * 1024,
      env: { ...process.env, COS_XLSX_RENDER_JOB: jobPath }
    });
    const stat = await fs.stat(output);
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Error('Native render exceeds PDF preview byte limit.');
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loading = pdfjs.getDocument({ data: new Uint8Array(await fs.readFile(output)), useWorkerFetch: false });
    const pdf = await loading.promise;
    try {
      if (pdf.numPages !== 1) throw new Error('Native Excel export did not fit one page; request a smaller range.');
      const page = await pdf.getPage(1);
      const unit = page.getViewport({ scale: 1 });
      const scale = Math.min(3, 2400 / Math.max(unit.width, unit.height));
      const viewport = page.getViewport({ scale });
      // Use the existing pdfjs Node canvas factory instead of adding a second PDF dependency.
      const factory = pdf.canvasFactory as { create(width: number, height: number): { canvas: { toBuffer(type: 'image/png'): Buffer }; context: CanvasRenderingContext2D }; destroy(value: unknown): void };
      const surface = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
      try {
        await page.render({ canvas: null, canvasContext: surface.context, viewport }).promise;
        const bytes = surface.canvas.toBuffer('image/png');
        if (bytes.length > 6 * 1024 * 1024) throw new Error('Native render image too large; request a smaller range.');
        return { bytes, range, sourceHash: createHash('sha256').update(buffer).digest('hex'), renderer: 'Microsoft Excel print-layout / PDF raster' };
      } finally { factory.destroy(surface); page.cleanup(); }
    } finally { await loading.destroy(); }
  } finally {
    rendering = false;
    if (directory) await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}
