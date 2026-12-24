import { describe, expect, it } from 'vitest';
import { designerText, formBaseType, isMatchingDesigner, isWinFormsDesigner, nativeDesignerFindings, sameFormBase } from '../src/cos-erp-db/engineering/linkq-form-style.js';

const native = `partial class frmExample {
  private void InitializeComponent() {
    this.panel = new System.Windows.Forms.Panel();
    this.dgv = new LinkQ.Systems.Controls.dgvControl();
    this.panel.SuspendLayout();
    ((System.ComponentModel.ISupportInitialize)(this.dgv)).BeginInit();
    this.panel.Controls.Add(this.dgv);
    this.panel.TabIndex = 0;
    this.dgv.TabIndex = 0;
    ((System.ComponentModel.ISupportInitialize)(this.dgv)).EndInit();
    this.panel.ResumeLayout(false);
  }
}`;

describe('LinkQ native Designer structural evidence', () => {
  it('accepts native shape without forcing resource-manager boilerplate or line counts', () => {
    expect(nativeDesignerFindings(native)).toEqual([]);
    expect(nativeDesignerFindings(designerText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(native, 'utf16le')])))).toEqual([]);
  });
  it('reports specific missing structural operations with real line numbers, not comments or strings', () => {
    const draft = native.replace('this.panel.SuspendLayout();', '// this.panel.SuspendLayout();')
      .replace('this.dgv.TabIndex = 0;', 'this.dgv.Text = "this.dgv.TabIndex = 0;";')
      .replace('((System.ComponentModel.ISupportInitialize)(this.dgv)).EndInit();', '');
    expect(nativeDesignerFindings(draft).map(f => f.key)).toEqual(['panel:SuspendLayout', 'dgv:tab', 'dgv:EndInit']);
    expect(nativeDesignerFindings(draft).every(f => f.line > 1)).toBe(true);
  });
  it('distinguishes form identity and actual native base from generated settings/resources', () => {
    expect(isWinFormsDesigner('Properties/Resources.Designer.cs')).toBe(false);
    expect(isWinFormsDesigner('Forms/frmExample.Designer.cs')).toBe(true);
    expect(isMatchingDesigner(native, 'frmExample')).toBe(true);
    expect(isMatchingDesigner(native, 'frmOther')).toBe(false);
    expect(formBaseType('partial class frmExample : LinkQ.Lists.frmView {}', 'frmExample')).toBe('LinkQ.Lists.frmView');
    expect(sameFormBase('LinkQ.Lists.frmView', 'frmView')).toBe(true);
    expect(sameFormBase('LinkQ.Lists.frmView', 'LinkQ.Other.frmView')).toBe(false);
  });
});
