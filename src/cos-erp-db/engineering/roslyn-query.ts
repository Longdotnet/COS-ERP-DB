import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { isContained, nativePathIdentity, resolvePath } from '../../main/sandbox.js';
import { SaxesParser } from 'saxes';
import type { Root } from '../../shared/types.js';
import { designerText } from './linkq-form-style.js';
import { roslynProbeSource } from './roslyn-probe-source.js';

const execute = promisify(execFile);
const symbol = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/).max(160);
export const roslynQuerySchema = z.object({
  paths: z.array(z.string().min(1).max(4096)).min(1).max(64),
  reviewPaths: z.array(z.string().min(1).max(4096)).max(16).default([]),
  projectPath: z.string().min(1).max(4096).optional(),
  referencePaths: z.array(z.string().min(1).max(4096)).max(32).default([]),
  languageVersion: z.string().regex(/^(?:default|latest|latestmajor|preview|[0-9]+(?:\.[0-9]+)?)$/i).optional(),
  reviewLimit: z.number().int().min(1).max(80).default(20),
  taskReview: z.object({ taskKey:z.string().trim().min(1).max(160),
    expectedRevision:z.number().int().positive(), phase:z.enum(['before','after']) }).strict().optional(),
  symbols: z.array(symbol).max(20).default([]),
  types: z.array(symbol).max(8).default([]),
  framework: z.enum(['snapshot', 'net48', 'net8', 'net10']).optional(),
  defines: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(80)).max(32).default([]),
  usages: z.boolean().default(true),
  limit: z.number().int().min(1).max(20).default(12)
}).strict().refine(q => q.symbols.length + q.types.length + q.reviewPaths.length > 0, 'Specify symbols, types or reviewPaths.')
  .refine(q=>!q.taskReview || q.reviewPaths.length>0,'Task review requires reviewPaths.');

const maxBytes = 8 * 1024 * 1024;
const maxFileBytes = 2 * 1024 * 1024;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export async function readRoslynSnapshot(filename: string, limit = maxFileBytes) {
  const file = await fs.open(filename, 'r');
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size > limit) throw new Error('Snapshot exceeds byte limit or is not a file.');
    // Bounded read even when an external writer grows the file after stat.
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('File changed during snapshot.');
      offset += bytesRead;
    }
    const after = await file.stat();
    if (bytes.length !== before.size || after.size !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
      throw new Error('C# source changed during snapshot.');
    return bytes;
  } finally { await file.close(); }
}

// Static inventory only: never expand properties, imports, wildcards or MSBuild
// tasks. Conditional declarations are candidates, not effective settings.
export function inspectRoslynProject(xml: string) {
  const properties: Array<{ name: string; value: string; conditional: boolean }> = [];
  const references: Array<{ kind: string; value: string; conditional: boolean }> = [];
  const stack: Array<{ name: string; conditional: boolean; text: string }> = [];
  let imports = 0;
  const parser = new SaxesParser({ xmlns: true });
  parser.on('doctype', () => { throw new Error('Project DTD is not supported.'); });
  parser.on('opentag', tag => {
    const name = tag.local;
    const attrs = Object.values(tag.attributes);
    const conditional = Boolean(stack.at(-1)?.conditional || attrs.some(a => a.local === 'Condition'));
    const include = attrs.find(a => a.local === 'Include')?.value;
    if (name === 'Import') imports++;
    if (include && ['Reference','ProjectReference','PackageReference'].includes(name) && references.length < 64)
      references.push({ kind: name, value: include.slice(0,512), conditional });
    stack.push({ name, conditional, text: '' });
  });
  parser.on('text', value => { const frame = stack.at(-1); if (frame) frame.text = (frame.text + value).slice(0, 1024); });
  parser.on('closetag', () => {
    const frame = stack.pop()!;
    const value = frame.text.trim();
    if (value && ['TargetFramework','TargetFrameworks','TargetFrameworkVersion','DefineConstants','LangVersion','ImplicitUsings','HintPath'].includes(frame.name) && properties.length < 64)
      properties.push({ name: frame.name, value, conditional: frame.conditional });
  });
  parser.write(xml).close();
  return { properties, references, imports, evaluation: 'static_inventory_only' as const };
}

async function latestVersion(folder: string, major: number) {
  const names = (await fs.readdir(folder, { withFileTypes: true })).filter(e => e.isDirectory() &&
    /^\d+\.\d+\.\d+$/.test(e.name) && Number(e.name.split('.')[0]) === major).map(e => e.name);
  return names.sort((a,b) => b.localeCompare(a, 'en', { numeric: true }))[0];
}

// Fixed, installed Windows .NET SDK only. No project evaluation, restore, NuGet,
// user-provided executable, compiler plugin, analyzer or generator.
async function installedCompiler() {
  if (process.platform !== 'win32') throw new Error('Roslyn source query currently supports Windows with the local .NET 10 SDK.');
  const root = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'dotnet');
  const sdk = await latestVersion(path.join(root, 'sdk'), 10);
  const pack = await latestVersion(path.join(root, 'packs', 'Microsoft.NETCore.App.Ref'), 10);
  if (!sdk || !pack) throw new Error('Roslyn source query requires an installed .NET 10 SDK and reference pack.');
  const compiler = path.join(root, 'sdk', sdk, 'Roslyn', 'bincore');
  const refs = path.join(root, 'packs', 'Microsoft.NETCore.App.Ref', pack, 'ref', 'net10.0');
  return { dotnet: path.join(root, 'dotnet.exe'), compiler, refs, sdk, root, pack };
}

async function frameworkReferences(root: string, family: string) {
  if (family === 'snapshot') return [];
  const directories: string[] = [];
  if (family === 'net48') {
    directories.push(path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
      'Reference Assemblies', 'Microsoft', 'Framework', '.NETFramework', 'v4.8'));
  } else {
    const major = family === 'net8' ? 8 : 10;
    for (const name of ['Microsoft.NETCore.App.Ref', 'Microsoft.WindowsDesktop.App.Ref']) {
      const folder = path.join(root, 'packs', name);
      const version = await latestVersion(folder, major);
      if (!version) throw new Error('Target framework reference pack is unavailable: ' + family + '/' + name);
      directories.push(path.join(folder, version, 'ref', 'net' + major + '.0'));
    }
  }
  const files = new Map<string, string>();
  for (const directory of directories) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      // The .NET Framework pack includes two native EnterpriseServices
      // companions, not CLR assembly references (CS1509).
      if (entry.isFile() && /\.dll$/i.test(entry.name) && !/^System\.EnterpriseServices\.(Thunk|Wrapper)\.dll$/i.test(entry.name)) {
        if (!files.has(entry.name.toLowerCase())) files.set(entry.name.toLowerCase(), path.join(directory, entry.name));
      }
    }
  }
  if (!files.has('system.windows.forms.dll')) throw new Error('Target WinForms reference assembly is unavailable: ' + family);
  return [...files.values()];
}

let running = false;
// Only the fixed helper binary is cached in memory, never the customer source or
// semantic result. A new SDK/reference-pack version builds a new helper.
let compiledProbe: { key: string; bytes: Buffer } | undefined;
export async function queryRoslyn(roots: readonly Root[], workspace: { real: string; runtimeFamily?: string | null }, raw: unknown) {
  const totalStart = performance.now();
  const request = roslynQuerySchema.parse(raw);
  if (running) throw new Error('A Roslyn query is already running; retry after it completes.');
  running = true;
  let dir: string | undefined;
  try {
    const compiler = await installedCompiler();
    const family = request.framework ?? (['net48', 'net8', 'net10'].includes(workspace.runtimeFamily ?? '') ? workspace.runtimeFamily! : 'snapshot');
    const referenceFiles = await frameworkReferences(compiler.root, family);
    const frameworkReferenceCount = referenceFiles.length;
    const sources: { path: string; real: string; sha256: string; text: string }[] = [];
    let size = 0;
    for (const filename of request.paths) {
      const file = await resolvePath(roots, filename);
      if (file.root.remote || !isContained(workspace.real, file.real) || !/\.cs$/i.test(file.real))
        throw new Error('Roslyn input must be local C# source inside the selected owning project.');
      if (sources.some(s => nativePathIdentity(s.real) === nativePathIdentity(file.real))) continue;
      const bytes = await readRoslynSnapshot(file.real);
      size += bytes.length;
      if (size > maxBytes) throw new Error('Roslyn source snapshot exceeds 8 MiB; narrow the file set.');
      sources.push({ path: file.virtual, real: file.real, sha256: sha(bytes), text: designerText(bytes) });
    }
    const reviewPaths: string[] = [];
    for (const filename of request.reviewPaths) {
      const file = await resolvePath(roots, filename);
      const source = sources.find(s => nativePathIdentity(s.real) === nativePathIdentity(file.real));
      if (!source) throw new Error('Roslyn reviewPaths must be a subset of the approved source snapshot.');
      if (!reviewPaths.includes(source.path)) reviewPaths.push(source.path);
    }
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-roslyn-'));
    const extraInputs: { path: string; real: string; sha256: string; limit: number }[] = [];
    let projectContext;
    if (request.projectPath) {
      const file = await resolvePath(roots, request.projectPath);
      if (file.root.remote || !isContained(workspace.real,file.real) || !/\.csproj$/i.test(file.real))
        throw new Error('Project context must be a local csproj inside the selected workspace.');
      const bytes = await readRoslynSnapshot(file.real);
      extraInputs.push({ path:file.virtual,real:file.real,sha256:sha(bytes),limit:maxFileBytes });
      projectContext = { path:file.virtual,sha256:sha(bytes),...inspectRoslynProject(designerText(bytes)) };
    }
    if (request.referencePaths.length && family === 'snapshot')
      throw new Error('Choose the actual target framework when supplying metadata references.');
    let metadataBytes = 0;
    const metadataLimit = 32 * 1024 * 1024;
    const referenceNames = new Set(referenceFiles.map(f=>path.basename(f).toLowerCase()));
    for (const filename of request.referencePaths) {
      const file = await resolvePath(roots,filename);
      if (file.root.remote || !isContained(workspace.real,file.real) || !/\.dll$/i.test(file.real))
        throw new Error('Metadata reference must be an approved local DLL inside the selected workspace.');
      if (extraInputs.some(s=>nativePathIdentity(s.real)===nativePathIdentity(file.real))) continue;
      const basename = path.basename(file.real).toLowerCase();
      if (referenceNames.has(basename)) throw new Error('Duplicate metadata reference filename: '+basename);
      const bytes = await readRoslynSnapshot(file.real,metadataLimit);
      metadataBytes += bytes.length;
      if (metadataBytes > 128 * 1024 * 1024) throw new Error('Metadata reference snapshot exceeds 128 MiB.');
      extraInputs.push({path:file.virtual,real:file.real,sha256:sha(bytes),limit:metadataLimit});
      referenceNames.add(basename);
      // MetadataReference reads PE metadata only. Stage separately from the
      // helper load directory; never add these DLLs to its runtime dependencies.
      const folder=path.join(dir,'metadata');
      await fs.mkdir(folder,{recursive:true});
      const staged=path.join(folder,basename);
      await fs.writeFile(staged,bytes,{flag:'wx'});
      referenceFiles.push(staged);
    }
    const helper = path.join(dir, 'probe.dll'), source = path.join(dir, 'probe.cs');
    const response = path.join(dir, 'compile.rsp'), job = path.join(dir, 'query.json');
    const references = (await fs.readdir(compiler.refs)).filter(n => n.endsWith('.dll')).map(n => path.join(compiler.refs, n));
    const roslyn = ['Microsoft.CodeAnalysis.dll', 'Microsoft.CodeAnalysis.CSharp.dll'];
    for (const name of roslyn) {
      const from = path.join(compiler.compiler, name);
      references.push(from);
      await fs.copyFile(from, path.join(dir, name));
    }
    await fs.copyFile(path.join(compiler.compiler, 'csc.runtimeconfig.json'), path.join(dir, 'probe.runtimeconfig.json'));
    await fs.writeFile(source, roslynProbeSource, { flag: 'wx' });
    // csc response file avoids the Windows command-line length limit. Only
    // internally generated paths and installed SDK references enter the compiler.
    await fs.writeFile(response, ['/nologo', '/nostdlib+', '/target:exe', '/out:"' + helper + '"',
      ...references.map(r => '/reference:"' + r + '"'), '"' + source + '"'].join('\n'), { flag: 'wx' });
    await fs.writeFile(job, JSON.stringify({ sources: sources.map(s => ({ path: s.path, text: s.text })),
      symbols: request.symbols, types: request.types, usages: request.usages, limit: request.limit, referenceFiles, defines: request.defines, reviewPaths, reviewLimit:request.reviewLimit, languageVersion:request.languageVersion ?? 'latest' }), { flag: 'wx' });
    const start = performance.now();
    const options = { cwd: dir, windowsHide: true, timeout: 25_000, maxBuffer: 256 * 1024 };
    const key = JSON.stringify([compiler.compiler, compiler.pack]);
    const reusedHelper = compiledProbe?.key === key;
    if (reusedHelper && compiledProbe) await fs.writeFile(helper, compiledProbe.bytes, { flag: 'wx' });
    else {
      await execute(compiler.dotnet, [path.join(compiler.compiler, 'csc.dll'), '/noconfig', '@' + response], options);
      compiledProbe = { key, bytes: await fs.readFile(helper) };
    }
    const builtMs = performance.now() - start;
    const { stdout } = await execute(compiler.dotnet, [helper, job], options);
    const analysisMs = performance.now() - start - builtMs;
    for (const s of sources) {
      const current = await resolvePath(roots, s.path);
      if (nativePathIdentity(current.real) !== nativePathIdentity(s.real) || !isContained(workspace.real, current.real) || sha(await readRoslynSnapshot(current.real)) !== s.sha256)
        throw new Error('C# source changed during Roslyn query; retry with current files.');
    }
    for (const s of extraInputs) {
      const current=await resolvePath(roots,s.path);
      if (nativePathIdentity(current.real)!==nativePathIdentity(s.real) || !isContained(workspace.real,current.real) || sha(await readRoslynSnapshot(current.real,s.limit))!==s.sha256)
        throw new Error('Project or metadata reference changed during Roslyn query.');
    }
    const output = { mode: 'bounded_source_semantics', sdk: compiler.sdk, framework: family, frameworkReferenceCount,
      projectContext, metadataReferences:extraInputs.filter(s=>/\.dll$/i.test(s.path)).map(s=>({path:s.path,sha256:s.sha256})), totalMs:Math.round(performance.now()-totalStart),
      defines: request.defines, reusedHelper, builtMs: Math.round(builtMs), analysisMs: Math.round(analysisMs),
      reviewPaths,
      sources: sources.map(s => ({ path: s.path, sha256: s.sha256 })),
      ...JSON.parse(stdout),
      limitations: 'Only supplied C# files, installed framework metadata, explicitly selected local metadata references and explicit defines/language version are analyzed. Optional csproj inventory is not evaluated; effective project references/defines, generated code and complete callers may be missing. Coverage applies only to the supplied snapshot, never the whole project. Verify actual build and native behavior before changes.' };
    if (Buffer.byteLength(JSON.stringify(output)) > 36_000) throw new Error('Roslyn output exceeds 36 KB; reduce limit or split symbols/types.');
    return output;
  } finally {
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    running = false;
  }
}
