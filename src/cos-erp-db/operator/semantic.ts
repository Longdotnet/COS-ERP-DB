export interface OperatorSemanticNode {
  id: string;
  role: string;
  name: string;
  depth: number;
  context: string[];
  line: string;
}

export interface OperatorSemanticTarget {
  role?: string;
  name: string;
  match?: 'exact' | 'contains';
  context?: readonly string[];
}

interface ParsedLine {
  id: string;
  role: string;
  name: string;
  depth: number;
  line: string;
}

function parsedName(value: string): string | null {
  try {
    const name = JSON.parse(value);
    return typeof name === 'string' && name ? name : null;
  } catch {
    return null;
  }
}

function parseTree(text: string, parse: (raw: string) => ParsedLine | null): OperatorSemanticNode[] {
  const nodes: OperatorSemanticNode[] = [];
  const ancestors: Array<{ depth: number; text: string }> = [];
  for (const raw of text.split('\n')) {
    const item = parse(raw);
    const depth = item?.depth ?? Math.min(30, Math.floor((raw.match(/^\s*/)?.[0].replace(/[^\t]/g, '').length ?? 0)));
    const line = raw.trim();
    while (ancestors.length && ancestors.at(-1)!.depth >= depth) ancestors.pop();
    if (item) nodes.push({
      id: item.id,
      role: item.role,
      name: item.name,
      depth: item.depth,
      context: ancestors.slice(-8).map(value => value.text),
      line: item.line
    });
    if (line) ancestors.push({ depth, text: line });
  }
  return nodes;
}

const BROWSER_LINE = /^(\s*)\[([^\]]+)\]\s+([^\s]+)\s+("(?:\\.|[^"\\])*")/;
const WINDOWS_LINE = /^(\t*)(\d+):\s+([^\s]+)\s+("(?:\\.|[^"\\])*")/;

export function parseBrowserSemanticTree(text: string): OperatorSemanticNode[] {
  return parseTree(text, raw => {
    const match = BROWSER_LINE.exec(raw);
    if (!match) return null;
    const name = parsedName(match[4]!);
    if (!name) return null;
    return {
      id: match[2]!, role: match[3]!, name,
      depth: Math.min(16, Math.floor(match[1]!.length / 2)), line: raw.trim()
    };
  });
}

export function parseWindowsSemanticTree(text: string): OperatorSemanticNode[] {
  return parseTree(text, raw => {
    const match = WINDOWS_LINE.exec(raw);
    if (!match) return null;
    const name = parsedName(match[4]!);
    if (!name) return null;
    return {
      id: match[2]!, role: match[3]!, name,
      depth: Math.min(30, match[1]!.length), line: raw.trim()
    };
  });
}

export function semanticNodeMatchesContext(node: OperatorSemanticNode, hints: readonly string[] = []): boolean {
  if (!hints.length) return true;
  const context = [...node.context, node.line].join(' ').toLocaleLowerCase();
  return hints.every(hint => context.includes(hint.toLocaleLowerCase()));
}

export function findSemanticNodes(nodes: OperatorSemanticNode[], target: OperatorSemanticTarget): OperatorSemanticNode[] {
  const wantedRole = target.role?.toLocaleLowerCase();
  const wantedName = target.name.toLocaleLowerCase();
  return nodes.filter(node => {
    if (wantedRole && node.role.toLocaleLowerCase() !== wantedRole) return false;
    const name = node.name.toLocaleLowerCase();
    const matchesName = target.match === 'contains' ? name.includes(wantedName) : name === wantedName;
    return matchesName && semanticNodeMatchesContext(node, target.context);
  });
}

export function semanticNodeView(node: OperatorSemanticNode): string {
  const context = node.context.slice(-2).join(' > ');
  return `${node.role} ${JSON.stringify(node.name)}${context ? ` under ${JSON.stringify(context.slice(0, 240))}` : ''}`;
}
