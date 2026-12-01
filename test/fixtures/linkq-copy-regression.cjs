// P5 isolated QA: execute the exact post-accept block extracted from the real
// source with real WinForms BindingSource and LinkQ Common.CopyDataRow. Only
// the editor acceptance and history persistence boundary are substituted.
// Never starts the ERP, connects to SQL Server, or edits the source.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = fs.realpathSync(process.argv[2] || __dirname);
if (!root.split(path.sep).includes('NamHung-P5-QA')) throw new Error('QA copy required');
const modulePath = path.join(root, 'Modules', 'LinkQ.Lists');
const target = fs.readFileSync(path.join(modulePath, 'DmMay', 'frmDmMay.cs'), 'utf8');
const start = target.indexOf('if (frmEdit.isAccept)', target.indexOf('public override void Edit('));
const endToken = 'dtDmLoaiHang.RejectChanges();';
const end = target.indexOf(endToken, start);
if (start < 0 || end < 0) throw new Error('Exact post-accept block not found');
const body = target.slice(start, end + endToken.length);
const csharp = `
using System;
using System.Collections;
using System.Collections.Generic;
using System.Data;
using System.Windows.Forms;
using LinkQ.Systems;
using LinkQ.Systems.Commons;

class CopyRegression {
    class Editor { public bool isAccept; }
    DataTable dtDmLoaiHang = new DataTable();
    BindingSource bdsDmLoaiHang = new BindingSource();
    DataRow drCurrent;
    Hashtable htHistory = new Hashtable();
    List<string> history = new List<string>();
    const string strCode = "Ma_May", strName = "Ten_May";
    void UpdateHistory() {
        history.Add(htHistory["UPDATE_TYPE"] + ":" + htHistory["CODE"]);
        htHistory.Remove("UPDATE_TYPE");
        htHistory.Remove("CODE_OLD");
        htHistory.Remove("NAME_OLD");
    }
    void AfterEditor(enuEdit enuNew_Edit, bool accepted) {
        var frmEdit = new Editor { isAccept = accepted };
        ${body}
    }
    CopyRegression(bool empty) {
        // Six string columns observed in the live L81DMMAY catalog. This is
        // deliberately an in-memory projection, not an emulated database.
        foreach (string column in new[] { "Ma_May", "Ten_May", "QuyUoc", "Create_Log", "LastModify_Log", "Ma_Data" })
            dtDmLoaiHang.Columns.Add(column, typeof(string));
        if (!empty) dtDmLoaiHang.Rows.Add("M01", "Original", "A", "create", "", "*");
        dtDmLoaiHang.AcceptChanges();
        bdsDmLoaiHang.DataSource = dtDmLoaiHang;
        if (!empty) bdsDmLoaiHang.Position = 0;
    }
    void SetSavedRow(string code, string name) {
        DataTable saved = dtDmLoaiHang.Clone();
        drCurrent = saved.Rows.Add(code, name, "A", "create", "", "*");
        saved.AcceptChanges();
    }
    static void Require(bool value, string message) { if (!value) throw new Exception(message); }
    void Verify(enuEdit mode, bool accept, bool empty, string code, string name, int count, string expectedHistory, bool preserve) {
        SetSavedRow(code, name);
        AfterEditor(mode, accept);
        Require(dtDmLoaiHang.Rows.Count == count, "row count expected " + count + ", actual " + dtDmLoaiHang.Rows.Count);
        if (preserve) Require((string)dtDmLoaiHang.Rows[0][strCode] == "M01" && (string)dtDmLoaiHang.Rows[0][strName] == "Original", "original row changed");
        Require(String.Join(",", history.ToArray()) == expectedHistory, "history expected " + expectedHistory + ", actual " + String.Join(",", history.ToArray()));
        if (accept) {
            Require(bdsDmLoaiHang.Position >= 0 && (string)((DataRowView)bdsDmLoaiHang.Current)[strCode] == code, "selected row differs");
            Require((string)((DataRowView)bdsDmLoaiHang.Current)[strName] == name, "selected name differs");
        }
        foreach (DataRow row in dtDmLoaiHang.Rows) Require(row.RowState == DataRowState.Unchanged, "grid row not accepted");
    }
    [STAThread] static int Main() {
        int failed = 0;
        Action<string, Action> check = (label, test) => {
            try { test(); Console.WriteLine("PASS " + label); }
            catch (Exception e) { failed++; Console.WriteLine("FAIL " + label + ": " + e.Message); }
        };
        check("New with selection", () => new CopyRegression(false).Verify(enuEdit.New, true, false, "M02", "New", 2, "N:M02", true));
        check("New empty grid", () => new CopyRegression(true).Verify(enuEdit.New, true, true, "M02", "New", 1, "N:M02", false));
        check("Copy retains original and logs New", () => new CopyRegression(false).Verify(enuEdit.Copy, true, false, "M02", "Copied", 2, "N:M02", true));
        check("Edit changed name", () => new CopyRegression(false).Verify(enuEdit.Edit, true, false, "M01", "Edited", 1, "E:M01", false));
        check("Edit unchanged", () => new CopyRegression(false).Verify(enuEdit.Edit, true, false, "M01", "Original", 1, "", true));
        check("Copy cancelled", () => new CopyRegression(false).Verify(enuEdit.Copy, false, false, "M02", "Cancelled", 1, "", true));
        Console.WriteLine("Scenarios: 6; failed: " + failed);
        return failed == 0 ? 0 : 1;
    }
}
`;
const obj = path.join(modulePath, 'obj', 'P5CopyRegression');
fs.mkdirSync(obj, { recursive: true });
const source = path.join(obj, 'CopyRegression.cs');
fs.writeFileSync(source, csharp, 'utf8');
const dlls = path.join(root, 'LinkQ');
const exe = path.join(dlls, 'P5CopyRegression.exe');
const compiler = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const compile = spawnSync(compiler, ['/nologo', '/target:exe', '/out:' + exe,
    '/r:System.Data.dll', '/r:System.Windows.Forms.dll', '/r:' + path.join(dlls, 'LinkQ.Systems.dll'),
    '/r:' + path.join(dlls, 'LinkQ.Systems.Commons.dll'), source], { encoding: 'utf8', timeout: 30000 });
process.stdout.write(compile.stdout || '');
process.stderr.write(compile.stderr || '');
if (compile.error || compile.status !== 0) throw new Error('Compiler failed: ' + (compile.error || compile.status));
const run = spawnSync(exe, [], { cwd: dlls, encoding: 'utf8', timeout: 30000 });
process.stdout.write(run.stdout || '');
process.stderr.write(run.stderr || '');
if (run.error) throw run.error;
process.exitCode = run.status === null ? 1 : run.status;
