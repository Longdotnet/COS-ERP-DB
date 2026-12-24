export interface SsmsTextInspection {
  format: string;
  totalLines: number;
  tables: Array<{
    headerLine: number;
    separatorLine: number;
    columns: string[];
    rows: Array<{ line: number; cells: string[] }>;
    endReason: string;
  }>;
  rowsTotal: number;
  ambiguousLines: number[];
  limitations: string[];
}
export function inspectSsmsText(text: string): SsmsTextInspection;
export function inspectSsmsFile(file: string): Promise<SsmsTextInspection & { sourceHash: string }>;
