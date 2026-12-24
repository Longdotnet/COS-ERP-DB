import { promises as fs } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { queryRoslyn, roslynQuerySchema, inspectRoslynProject } from '../src/cos-erp-db/engineering/roslyn-query.js';

it('rejects unbounded or empty semantic queries', () => {
  expect(roslynQuerySchema.safeParse({ paths: ['a.cs'] }).success).toBe(false);
  expect(roslynQuerySchema.safeParse({ paths: ['a.cs'], symbols: ['a; b'] }).success).toBe(false);
  expect(roslynQuerySchema.safeParse({ paths: Array(65).fill('a.cs'), symbols: ['A'] }).success).toBe(false);
});

const sdk = process.platform === 'win32' && (await fs.readdir(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'dotnet', 'sdk')).catch(() => [])).some(n => /^10\.\d+\.\d+$/.test(n));
it('inventories conditional project settings without evaluating MSBuild imports',()=>{
  const result=inspectRoslynProject('<Project><PropertyGroup><TargetFramework>net48</TargetFramework></PropertyGroup><PropertyGroup Condition="x"><DefineConstants>DEBUG</DefineConstants></PropertyGroup><ItemGroup><Reference Include="Native"><HintPath>lib/Native.dll</HintPath></Reference></ItemGroup><Import Project="never-execute.targets"/></Project>');
  expect(result.evaluation).toBe('static_inventory_only');
  expect(result.imports).toBe(1);
  expect(result.properties).toContainEqual({name:'DefineConstants',value:'DEBUG',conditional:true});
  expect(result.references).toContainEqual({kind:'Reference',value:'Native',conditional:false});
  expect(()=>inspectRoslynProject('<!DOCTYPE Project [<!ENTITY x SYSTEM "file:///test">]><Project/>')).toThrow();
});

it.skipIf(!sdk)('reports unresolved compilation, resolves generic identities and excludes inaccessible inherited members',async()=>{
  const dir=await makeTempDir('cos-semantic-context-');
  try{
    await fs.writeFile(path.join(dir,'Native.cs'),'namespace Native { public class Base<T> { private void Secret() {} protected void Save(T x) {} } public class Derived : Base<int> { void Run(){ Save(1); } } public class Broken : MissingDependency {} }');
    const result=await queryRoslyn([{name:'workspace',path:dir}],{real:dir,runtimeFamily:'net48'},{paths:['/workspace/Native.cs'],symbols:['Native.Base.Save'],types:['Native.Derived'],reviewPaths:['/workspace/Native.cs']});
    expect(result.coverage).toBe('partial_unresolved');
    expect(result.semanticErrors).toBeGreaterThan(0);
    expect(result.declarations).toEqual(expect.arrayContaining([expect.objectContaining({name:'Save',symbolId:expect.stringContaining('Native.Base')})]));
    expect(result.types[0].members.some((m:{name:string})=>m.name==='Secret')).toBe(false);
    expect(result.globalErrors).toBe(0);
  }finally{await removeTempDir(dir);}
},60_000);
it.skipIf(!sdk)('resolves properties, inherited members and the exact overload without executing source', async () => {
  const dir = await makeTempDir('cos-roslyn-query-');
  const project = path.join(dir, 'project');
  try {
    await fs.mkdir(project);
    const filename = path.join(project, 'Controls.cs');
    await fs.writeFile(filename, [
      'namespace Native {',
      '  class Base { protected void Save(int value) {} public void Save(string value) {} }',
      '  class Grid : Base { public bool UseAutoFilter { get; set; }',
      '    void Bind() { UseAutoFilter = true; Save(7); } }',
      '  class Text { public bool UseAutoFilter { get; set; } void Bind() { UseAutoFilter = false; } }',
      '  class Broken : MissingBase {}',
      '#if FEATURE',
      '  class Conditional { public int Enabled { get; set; } }',
      '#endif',
      '  // public void Fake() {}',
      '}'
    ].join('\n'));
    const roots = [{ name: 'workspace', path: dir }];
    const output = await queryRoslyn(roots, { real: project }, { paths: ['/workspace/project/Controls.cs'],
      symbols: ['Grid.UseAutoFilter', 'Base.Save', 'Fake'], types: ['Grid', 'Broken'], limit: 12 });
    expect(output.declarations).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'UseAutoFilter', kind: 'Property', owner: 'Native.Grid', declaration: expect.objectContaining({ line: 3 }) }),
      expect.objectContaining({ name: 'Save', signature: expect.stringContaining('int value') }),
      expect.objectContaining({ name: 'Save', signature: expect.stringContaining('string value') })
    ]));
    expect(output.declarationCount).toBe(3);
    expect(output.usages).toHaveLength(2);
    expect(output.usages).toEqual(expect.arrayContaining([
      expect.objectContaining({ symbol: expect.objectContaining({ signature: expect.stringContaining('int value') }) }),
      expect.objectContaining({ symbol: expect.objectContaining({ owner: 'Native.Grid' }) })
    ]));
    expect(output.types).toEqual(expect.arrayContaining([
      expect.objectContaining({ baseChain: ['Native.Grid', 'Native.Base', 'object'], members: expect.arrayContaining([
        expect.objectContaining({ name: 'Save', owner: 'Native.Base' })]) }),
      expect.objectContaining({ baseChain: ['Native.Broken'], unresolvedBase: true })
    ]));
    expect(output.sources[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    const second = await queryRoslyn(roots, { real: project }, { paths: ['/workspace/project/Controls.cs'],
      symbols: ['Conditional.Enabled'], defines: ['FEATURE'] });
    expect(second.reusedHelper).toBe(true);
    expect(second.declarations).toEqual([expect.objectContaining({ name: 'Enabled', owner: 'Native.Conditional' })]);
    // An approved sibling project remains outside the selected owning project.
    await fs.writeFile(path.join(dir, 'Other.cs'), 'class Other {}');
    await expect(queryRoslyn(roots, { real: project }, { paths: ['/workspace/Other.cs'], symbols: ['Other'] })).rejects.toThrow(/owning project/);
    console.log('ROSLYN_FIXTURE', JSON.stringify({ sdk: output.sdk, builtMs: output.builtMs, analysisMs: output.analysisMs,
      warmBuildMs: second.builtMs, warmAnalysisMs: second.analysisMs, reusedHelper: second.reusedHelper }));
  } finally { await removeTempDir(dir); }
}, 60_000);

const actual = process.env.COS_NAMHUNG_NATIVE_REPLAY_ROOT;
it.skipIf(!sdk)('reports semantic maintainability evidence and excludes native parameter calls, side-effecting guards and unrelated source', async () => {
  const dir = await makeTempDir('cos-roslyn-review-');
  try {
    const source = [
      'using System.Data.SqlClient;',
      'using Ado = System.Data.SqlClient.SqlCommand;',
      'namespace LinkQ.Systems { public class DataTool { public static int Execute(string sql) => 1; public static int Run(int value) => value; } }',
      'class Form {',
      '  string Ma_Tk = "";',
      '  bool Check() => true;',
      '  private int Wrap(int value) => LinkQ.Systems.DataTool.Run(value);',
      '  void Save(bool valid) {',
      '    if (!valid) return;',
      '    if (!valid) return;',
      '    if (Check()) return;',
      '    if (Check()) return;',
      '    var cmd = new Ado();',
      '    var p = new SqlParameter();',
      '    LinkQ.Systems.DataTool.Execute("SELECT * FROM L00DMTK");',
      '    LinkQ.Systems.DataTool.Execute("sp_Save");',
      '    if (Ma_Tk == "SECRET_ACCOUNT_CODE") return;',
      '    if (Ma_Tk == "") return;',
      '    return;',
      '    LinkQ.Systems.DataTool.Execute("sp_Unreachable");',
      '  }',
      '}',
      'class SqlCommand {}',
      'class Other { void Make() { var fake = new SqlCommand(); } }'
    ].join('\n');
    await fs.writeFile(path.join(dir, 'Form.cs'), source);
    await fs.writeFile(path.join(dir, 'Donor.cs'), 'class Donor { void Save() { var c = new System.Data.SqlClient.SqlCommand(); } }');
    const roots = [{ name: 'workspace', path: dir }];
    const result = await queryRoslyn(roots, { real: dir, runtimeFamily: 'net48' }, {
      paths: ['/workspace/Form.cs', '/workspace/Donor.cs'], reviewPaths: ['/workspace/Form.cs'], limit: 20
    });
    const findings = result.review as { kind: string; at: { path: string; line: number }; detail: string }[];
    expect(findings.map(f => f.kind)).toEqual(expect.arrayContaining(['direct_ado_net', 'raw_sql_argument', 'repeated_exit_guard',
      'business_literal_candidate', 'native_forwarder_candidate', 'unreachable_statement']));
    expect(findings.filter(f => f.kind === 'direct_ado_net')).toHaveLength(1);
    expect(findings.filter(f => f.kind === 'raw_sql_argument')).toHaveLength(1);
    expect(findings.filter(f => f.kind === 'repeated_exit_guard')).toHaveLength(1);
    expect(findings.filter(f => f.kind === 'business_literal_candidate')).toHaveLength(1);
    expect(findings.every(f => f.at.path === '/workspace/Form.cs')).toBe(true);
    expect(JSON.stringify(findings)).not.toContain('SECRET_ACCOUNT_CODE');
    expect(result.reviewTruncated).toBe(false);
    await expect(queryRoslyn(roots, { real: dir }, { paths: ['/workspace/Form.cs'], reviewPaths: ['/workspace/Donor.cs'] })).rejects.toThrow(/subset/);
    console.log('ROSLYN_QUALITY_FIXTURE', JSON.stringify({ findings, analysisMs: result.analysisMs, reviewCount: result.reviewCount }));
  } finally { await removeTempDir(dir); }
}, 60_000);

it.skipIf(!sdk)('resolves WinForms metadata for installed net8 and net10 reference packs', async () => {
  const dir = await makeTempDir('cos-roslyn-framework-');
  try {
    await fs.writeFile(path.join(dir, 'Grid.cs'), 'class Grid : System.Windows.Forms.DataGridViewTextBoxColumn {}');
    for (const framework of ['net8', 'net10']) {
      const refs = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'dotnet', 'packs', 'Microsoft.WindowsDesktop.App.Ref');
      if (!(await fs.readdir(refs).catch(() => [])).some(n => n.startsWith(framework.slice(3) + '.'))) continue;
      const result = await queryRoslyn([{ name: 'workspace', path: dir }], { real: dir }, {
        paths: ['/workspace/Grid.cs'], symbols: ['ReadOnly'], types: ['Grid'], framework
      });
      expect(result.types[0].baseChain).toContain('System.Windows.Forms.DataGridViewTextBoxColumn');
      expect(result.types[0].unresolvedBase).toBe(false);
      expect(result.types[0].members).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'ReadOnly', kind: 'Property' })]));
      console.log('ROSLYN_FRAMEWORK', JSON.stringify({ framework, refs: result.frameworkReferenceCount, reusedHelper: result.reusedHelper, analysisMs: result.analysisMs }));
    }
  } finally { await removeTempDir(dir); }
}, 60_000);

it.skipIf(!sdk || !actual)('finds actual Nam Hung grid property and method by resolved owner', async () => {
  const target = actual!;
  const grid = 'Libraries/LinkQ.Systems.Librarys/Controls/dgvControl.cs';
  const textbox = 'Libraries/LinkQ.Systems.Librarys/Controls/txtTextBox.cs';
  const form = 'Modules/LinkQ.NamHung/SanXuat/frmSXTonKem_Edit.Designer.cs';
  const code = 'Modules/LinkQ.NamHung/SanXuat/frmSXTonKem_Edit.cs';
  const native = ['Libraries/LinkQ.Systems.Data/SQLExec.cs', 'Libraries/LinkQ.Systems.Data/DataTool.cs',
    'Libraries/LinkQ.Systems.Commons/Customizes/frmEdit.cs'];
  const output = await queryRoslyn([{ name: 'project', path: target }], { real: target, runtimeFamily: 'net48' }, {
    paths: [grid, textbox, form, code, ...native].map(p => '/project/' + p),
    symbols: ['dgvTextBoxColumn.UseAutoFilter', 'dgvControl.SetEditableTrue'], types: ['dgvTextBoxColumn'], reviewPaths: ['/project/' + code], limit: 20
  });
  expect(output.declarations).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'UseAutoFilter', kind: 'Property', owner: expect.stringContaining('dgvTextBoxColumn'), declaration: expect.objectContaining({ path: '/project/' + grid }) }),
    expect.objectContaining({ name: 'SetEditableTrue', kind: 'Method', owner: expect.stringContaining('dgvControl'), signature: expect.stringContaining('strColumnsEditable') })
  ]));
  expect(output.declarations.every((d: { owner: string }) => !d.owner.includes('txtTextBox'))).toBe(true);
  expect(output.framework).toBe('net48');
  expect(output.coverage).toBe(output.semanticErrors?'partial_unresolved':'supplied_snapshot_resolved');
  expect(output.types[0].baseChain).toContain('System.Windows.Forms.DataGridViewTextBoxColumn');
  expect(output.types[0].unresolvedBase).toBe(false);
  expect(output.review.every((f: { at: { path: string } }) => f.at.path === '/project/' + code)).toBe(true);
  // The real editor calls native SQLExec with stored procedure names. Those
  // strings and SqlParameter/SqlCommand variable declarations are not raw SQL.
  expect(output.review.filter((f: { kind: string }) => f.kind === 'raw_sql_argument' || f.kind === 'direct_ado_net')).toHaveLength(0);
  console.log('ROSLYN_NAMHUNG', JSON.stringify({ sdk: output.sdk, builtMs: output.builtMs, analysisMs: output.analysisMs,
    declarations: output.declarations, usageCount: output.usageCount, unresolvedUsageCount: output.unresolvedUsageCount,
    syntaxErrors: output.syntaxErrors, semanticErrors:output.semanticErrors, coverage:output.coverage, totalMs:output.totalMs, baseChain: output.types[0]?.baseChain, framework: output.framework,
    frameworkReferenceCount: output.frameworkReferenceCount, reusedHelper: output.reusedHelper, sources: output.sources,
    qualityFindings: output.review, qualityFindingCount: output.reviewCount, reviewTruncated: output.reviewTruncated }));
}, 60_000);
