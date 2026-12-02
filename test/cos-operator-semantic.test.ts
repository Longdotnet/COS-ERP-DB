import { describe, expect, it } from 'vitest';
import { parseBrowserSemanticTree, parseWindowsSemanticTree, semanticNodeMatchesContext } from '../src/cos-erp-db/operator/semantic.js';

describe('COS operator semantic tree', () => {
  it('normalizes browser accessibility snapshots into reusable semantic nodes', () => {
    const nodes = parseBrowserSemanticTree([
      '[page:0:e1] heading "Free plan"',
      '  [page:0:e2] button "Continue"',
      '[page:0:e3] heading "Pro plan"',
      '  [page:0:e4] button "Continue"'
    ].join('\n'));

    expect(nodes).toHaveLength(4);
    expect(nodes[3]).toMatchObject({ id: 'page:0:e4', role: 'button', name: 'Continue', depth: 1 });
    expect(nodes[3]?.context.at(-1)).toContain('Pro plan');
    expect(semanticNodeMatchesContext(nodes[3]!, ['Pro plan'])).toBe(true);
    expect(semanticNodeMatchesContext(nodes[1]!, ['Pro plan'])).toBe(false);
  });

  it('normalizes the existing Windows get_window_state accessibility tree with the same context model', () => {
    const nodes = parseWindowsSemanticTree([
      '0: window "LinkQ ERP"',
      '\t1: group "Phiếu nhập"',
      '\t\t2: textbox "Mã chứng từ"',
      '\t\t3: button "Lưu"'
    ].join('\n'));

    expect(nodes).toHaveLength(4);
    expect(nodes[3]).toMatchObject({ id: '3', role: 'button', name: 'Lưu', depth: 2 });
    expect(nodes[3]?.context.join(' ')).toContain('Phiếu nhập');
    expect(semanticNodeMatchesContext(nodes[3]!, ['LinkQ ERP', 'Phiếu nhập'])).toBe(true);
  });
});
