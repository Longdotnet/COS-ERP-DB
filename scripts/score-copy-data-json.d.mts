export function scoreCopyDataReview(raw: string, answer: unknown): {
  fixture: string; coverage: boolean; exactCells: { passed: number; total: number };
  originalStrictMetrics: { passed: number; total: number }; duplicates: string[];
  unexpected: string[]; requiredMissing: string[]; mismatches: unknown[];
  machineNumericPass: boolean; semanticReview: string; completionPass: boolean;
  limitations: string;
};
