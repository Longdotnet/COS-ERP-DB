/** Bounded static evidence for WinForms Designer shape, not a C# compiler or Designer runtime.
 * Report per-control omissions rather than scoring line counts or requiring unused resources.
 * Existing debt is compared against the pre-code snapshot by the contract service. */
export interface DesignerFinding {
  key: string;
  line: number;
  message: string;
}

export function maskSource(source: string): string {
  // Preserve line offsets; ignore comments and ordinary/verbatim string literals.
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|@"(?:[^"]|"")*"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
    value => value.replace(/[^\r\n]/g, ' '));
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function isWinFormsDesigner(filename: string): boolean {
  return /\.designer\.cs$/i.test(filename)
    && !/(?:^|[\\/])(?:resources|settings)\.designer\.cs$/i.test(filename);
}

export function designerText(bytes: Uint8Array): string {
  return new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8').decode(bytes);
}

export function formBaseType(source: string, className: string): string | null {
  const code = maskSource(source);
  return new RegExp('\\bpartial\\s+class\\s+' + escapeRegex(className)
    + '\\s*:\\s*((?:global::)?[\\w.]+)').exec(code)?.[1]?.replace(/^global::/, '') ?? null;
}

export function isMatchingDesigner(source: string, className: string): boolean {
  const code = maskSource(source);
  return new RegExp('\\bpartial\\s+class\\s+' + escapeRegex(className) + '\\b').test(code)
    && /\bvoid\s+InitializeComponent\s*\(/.test(code);
}

export function sameFormBase(left: string, right: string): boolean {
  if (left === right) return true;
  // A short name can be qualified by using directives; the semantic review
  // must still establish the actual resolved type and native lifecycle.
  return (!left.includes('.') || !right.includes('.')) && left.split('.').at(-1) === right.split('.').at(-1);
}

export function nativeDesignerFindings(source: string): DesignerFinding[] {
  const code = maskSource(source);
  const findings: DesignerFinding[] = [];
  const add = (key: string, offset: number, message: string) => findings.push({
    key, line: code.slice(0, offset).split('\n').length, message
  });
  const init = /\bvoid\s+InitializeComponent\s*\(/.exec(code);
  if (!init) {
    add('initialize', 0, 'Missing InitializeComponent.');
    return findings;
  }
  const esc = escapeRegex;
  const has = (pattern: string) => new RegExp(pattern).test(code);
  const controls = [...code.matchAll(/\bthis\.(\w+)\s*=\s*new\s+([\w.]+)\s*\(/g)];
  for (const m of controls) {
    const name = m[1]!, type = m[2]!.split('.').at(-1)!, receiver = 'this\\.' + esc(name);
    const grid = /^(?:dgv\w+|DataGridView)$/i.test(type);
    const container = /^(?:SplitContainer|Panel|TabControl|TabPage|GroupBox|grbControl|FlowLayoutPanel|TableLayoutPanel)$/i.test(type);
    const added = has('\\.Controls\\.Add(?:Range)?\\s*\\([^;]*\\b' + receiver + '\\b')
      || has('\\.TabPages\\.Add(?:Range)?\\s*\\([^;]*\\b' + receiver + '\\b');
    if ((grid || container || added) && !/^(?:TabPage)$/i.test(type)
        && !has(receiver + '\\.TabIndex\\s*=')) {
      add(name + ':tab', m.index!, name + ': missing explicit TabIndex; preserve native keyboard navigation.');
    }
    if (grid) {
      for (const method of ['BeginInit', 'EndInit']) {
        if (!has(receiver + '\\s*\\)*\\s*\\.' + method + '\\s*\\(')) {
          add(name + ':' + method, m.index!, name + ': missing ISupportInitialize.' + method + ' for grid.');
        }
      }
    }
    // Only demand nested layout pairs for containers that actually own children.
    const targets = type === 'SplitContainer' ? [name, name + '.Panel1', name + '.Panel2'] : [name];
    for (const target of container ? targets : []) {
      const r = 'this\\.' + esc(target);
      const owns = target === name && type === 'SplitContainer'
        || has(r + '\\.(?:Controls|TabPages)\\.Add(?:Range)?\\s*\\(');
      if (!owns) continue;
      for (const method of ['SuspendLayout', 'ResumeLayout']) {
        if (!has(r + '\\.' + method + '\\s*\\(')) {
          add(target + ':' + method, m.index!, target + ': missing ' + method + ' for nested layout.');
        }
      }
    }
  }
  return findings;
}
