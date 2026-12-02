import { describe, expect, it } from 'vitest';
import { findSemanticNodes, parseBrowserSemanticTree, parseWindowsSemanticTree } from '../src/cos-erp-db/operator/semantic.js';

describe('COS adaptive operator open-world semantic benchmark', () => {
  const browserCases = [
    {
      label: 'marketplace',
      text: [
        '[p:0:e1] heading "Data entry job"',
        '  [p:0:e2] button "Apply"',
        '[p:0:e3] heading "Playwright automation job"',
        '  [p:0:e4] button "Apply"'
      ].join('\n'),
      target: { role: 'button', name: 'Apply', context: ['Playwright automation'] },
      expected: 'p:0:e4'
    },
    {
      label: 'saas pricing',
      text: [
        '[p:0:e1] heading "Starter"',
        '  [p:0:e2] button "Start trial"',
        '[p:0:e3] heading "Business"',
        '  [p:0:e4] button "Start trial"'
      ].join('\n'),
      target: { role: 'button', name: 'Start trial', context: ['Business'] },
      expected: 'p:0:e4'
    },
    {
      label: 'ai task platform',
      text: [
        '[p:0:e1] heading "English image review"',
        '  [p:0:e2] button "Start task"',
        '[p:0:e3] heading "Vietnamese voice evaluation"',
        '  [p:0:e4] button "Start task"'
      ].join('\n'),
      target: { role: 'button', name: 'Start task', context: ['Vietnamese voice'] },
      expected: 'p:0:e4'
    },
    {
      label: 'ecommerce',
      text: [
        '[p:0:e1] heading "USB cable"',
        '  [p:0:e2] button "Add to cart"',
        '[p:0:e3] heading "Mechanical keyboard"',
        '  [p:0:e4] button "Add to cart"'
      ].join('\n'),
      target: { role: 'button', name: 'Add to cart', context: ['Mechanical keyboard'] },
      expected: 'p:0:e4'
    },
    {
      label: 'cms',
      text: [
        '[p:0:e1] heading "Draft settings"',
        '  [p:0:e2] button "Save"',
        '[p:0:e3] heading "Publishing"',
        '  [p:0:e4] button "Save"'
      ].join('\n'),
      target: { role: 'button', name: 'Save', context: ['Publishing'] },
      expected: 'p:0:e4'
    }
  ] as const;

  for (const scenario of browserCases) {
    it(`resolves ${scenario.label} controls without a site adapter`, () => {
      const nodes = parseBrowserSemanticTree(scenario.text);
      const matches = findSemanticNodes(nodes, scenario.target);
      expect(matches).toHaveLength(1);
      expect(matches[0]?.id).toBe(scenario.expected);
    });
  }

  it('uses the same matcher for native ERP accessibility state', () => {
    const nodes = parseWindowsSemanticTree([
      '0: window "LinkQ ERP"',
      '\t1: group "Phiếu xuất"',
      '\t\t2: button "Lưu"',
      '\t3: group "Phiếu nhập"',
      '\t\t4: button "Lưu"'
    ].join('\n'));
    const matches = findSemanticNodes(nodes, { role: 'button', name: 'Lưu', context: ['Phiếu nhập'] });
    expect(matches).toHaveLength(1);
    expect(matches[0]?.id).toBe('4');
  });
});
