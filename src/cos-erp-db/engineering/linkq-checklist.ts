import { z } from 'zod';
import { semanticReviewBindingSchema } from './semantic-review-schema.js';

// P0 LQ-01..20 mapped to the 30 review dimensions in the LinkQ policy.
// A semantic review is never equivalent to a machine execution receipt.
export const LINKQ_CRITERIA = [
  { id: 'Q01', title: 'Đúng dự án và owning project', rules: ['LQ-01'], kinds: ['source'], check: 'Đối chiếu đường dẫn customer, solution, owning csproj và phạm vi task.' },
  { id: 'Q02', title: 'Runtime và framework thực tế', rules: ['LQ-01', 'LQ-13'], kinds: ['source'], check: 'TFM, props/imports, dependency và API thật; không đoán theo tên thư mục.' },
  { id: 'Q03', title: 'Đúng database và vai trò', rules: ['LQ-02'], kinds: ['database'], check: 'DB_NAME, server, target/reference và scope dữ liệu; chỉ đọc.' },
  { id: 'Q04', title: 'Đúng core/donor tham chiếu', rules: ['LQ-01', 'LQ-05'], kinds: ['source', 'database'], check: 'Đúng đời core, đúng mẫu hoặc donor được chỉ định; không sửa donor.' },
  { id: 'Q05', title: 'TFVC và pending changes', rules: ['LQ-01'], kinds: ['source', 'verification'], check: 'Kiểm tra pending changes trước/sau, readonly, giữ thay đổi có sẵn; không reset/check-in.' },
  { id: 'Q06', title: 'Toàn bộ sheet visible', rules: ['LQ-03'], kinds: ['workbook'], check: 'Đọc toàn bộ visible, deep-read sheet giao; không dùng hidden/veryHidden.' },
  { id: 'Q07', title: 'Hình ảnh, shape và bố cục', rules: ['LQ-03'], kinds: ['workbook'], check: 'Đối chiếu ảnh thật, anchor, textbox, merged range; nêu rõ hình không có hoặc chưa đọc được.' },
  { id: 'Q08', title: 'Phụ thuộc giữa yêu cầu và sheet', rules: ['LQ-03', 'LQ-04'], kinds: ['workbook', 'source', 'database'], check: 'Trace các yêu cầu liên quan, phát hiện mâu thuẫn, tác động upstream/downstream.' },
  { id: 'Q09', title: 'Vòng đời nghiệp vụ', rules: ['LQ-04', 'LQ-09'], kinds: ['source', 'database', 'workbook'], check: 'Grain, key, state, approval, quyền, đơn vị, lịch sử; giữ behavior hiện có.' },
  { id: 'Q10', title: 'Nguồn gốc yêu cầu và bằng chứng', rules: ['LQ-03', 'LQ-04'], kinds: ['source', 'workbook', 'database', 'task'], check: 'Phân biệt yêu cầu, hiện trạng, donor, suy luận và quyết định; chỉ rõ nguồn.' },
  { id: 'Q11', title: 'Luồng source và caller', rules: ['LQ-05', 'LQ-08', 'LQ-09'], kinds: ['source'], check: 'Đọc thân hàm/caller, lifecycle, API lưu/xóa/copy/refresh, không tạo đường xử lý song song.' },
  { id: 'Q12', title: 'Mẫu độc lập và phân loại', rules: ['LQ-05'], kinds: ['source', 'database'], check: '3–7 mẫu độc lập hoặc ngoại lệ có căn cứ, phân loại convention/business rule/debt/improvement.' },
  { id: 'Q13', title: 'Metadata và cơ chế có sẵn', rules: ['LQ-06', 'LQ-16'], kinds: ['source', 'database', 'file'], check: 'Kiểm tra metadata và helper phù hợp trước khi hardcode hoặc tạo object mới.' },
  { id: 'Q14', title: 'Contract database', rules: ['LQ-02', 'LQ-14', 'LQ-16'], kinds: ['database', 'source'], check: 'Định nghĩa, column/type/keys, parameter/default, metadata và result contract thực tế.' },
  { id: 'Q15', title: 'Impact review', rules: ['LQ-04', 'LQ-19'], kinds: ['source', 'file', 'database', 'task'], check: 'Kiểm tra downstream và impact graph, không bỏ sót nghiệp vụ liên quan.' },
  { id: 'Q16', title: 'Phương án triển khai', rules: ['LQ-04', 'LQ-06'], kinds: ['task', 'source', 'database'], check: 'So sánh phương án hoặc giải thích vì sao chỉ có một phương án hợp lệ.' },
  { id: 'Q17', title: 'Quyết định và điểm mâu thuẫn', rules: ['LQ-04'], kinds: ['task', 'workbook', 'source', 'database'], check: 'Không còn câu hỏi trọng yếu; thay đổi nghiệp vụ phải có quyết định đúng thẩm quyền.' },
  { id: 'Q18', title: 'Phân tầng C#/SQL/metadata', rules: ['LQ-06', 'LQ-08'], kinds: ['file', 'source', 'database'], check: 'Chọn đúng tầng và form family, dùng cơ chế sẵn có; không ép kiến trúc mới.' },
  { id: 'Q19', title: 'Phạm vi sửa tối thiểu', rules: ['LQ-06', 'LQ-19'], kinds: ['file', 'source'], check: 'Đối chiếu delta với contract và tránh thay đổi không cần thiết.' },
  { id: 'Q20', title: 'Tương thích API và lifecycle', rules: ['LQ-08', 'LQ-09', 'LQ-13'], kinds: ['source', 'file'], check: 'API sync/async, caller, lifecycle và framework đúng đời; giữ contract công khai.' },
  { id: 'Q21', title: 'C# style, comment và summary', rules: ['LQ-07', 'LQ-12'], kinds: ['file', 'source'], check: 'So với mẫu gần nhất: naming, region, indent, comment Việt, encoding, không reformat ngoài phạm vi.' },
  { id: 'Q22', title: 'WinForms Designer và resource', rules: ['LQ-11'], kinds: ['file', 'source', 'verification'], check: 'Partial/base/namespace, InitializeComponent, events, dispose, resx, project wiring và actual Designer nếu có.' },
  { id: 'Q23', title: 'Helper, guard và validation', rules: ['LQ-08', 'LQ-10', 'LQ-15'], kinds: ['file'], check: 'Rà diff thực tế; mỗi addition có rule, owner, failure path; giữ checks cần thiết.' },
  { id: 'Q24', title: 'SQL native style và contract', rules: ['LQ-14', 'LQ-15', 'LQ-16'], kinds: ['file', 'database'], check: 'Giữ parameter, SET, result shape/grain, comment, branch/date; tránh lỗi/SQL động thừa và injection.' },
  { id: 'Q25', title: 'BACKUP, NEW và rollback SQL', rules: ['LQ-18'], kinds: ['file', 'database'], check: 'Backup đầy đủ định nghĩa/SET, NEW và rollback đúng phạm vi, script thứ tự và SELECT kiểm tra; user chạy.' },
  { id: 'Q26', title: 'Build đúng owning project', rules: ['LQ-19'], kinds: ['verification'], check: 'Core receipt build đúng project/solution, không dùng build project khác hoặc typecheck thay thế.' },
  { id: 'Q27', title: 'Kiểm thử hành vi và regression', rules: ['LQ-09', 'LQ-11', 'LQ-19'], kinds: ['verification', 'file', 'workbook'], check: 'Nêu scenario, input/expected/actual, runtime/Designer/load/save/delete nếu liên quan; chưa chạy thì pending.' },
  { id: 'Q28', title: 'SQL correctness và performance', rules: ['LQ-17', 'LQ-19'], kinds: ['database', 'file', 'verification'], check: 'Kiểm tra kết quả, NULL/boundary/duplicate/scope; nếu ảnh hưởng dữ liệu lớn cần runtime proof và so sánh reads/CPU/duration.' },
  { id: 'Q29', title: 'Diff cuối và bảo toàn thay đổi', rules: ['LQ-07', 'LQ-18', 'LQ-19'], kinds: ['file', 'verification'], check: 'Review diff, pending changes, comment cũ, tài nguyên, không đổi file ngoài scope.' },
  { id: 'Q30', title: 'Bàn giao trung thực', rules: ['LQ-19', 'LQ-20'], kinds: ['task', 'file', 'verification'], check: 'Báo cáo .md dễ đọc, có đường dẫn thực và dẫn chứng kiểm tra được; tách thay đổi, phát hiện ngoài phạm vi, kết quả và phụ lục kỹ thuật. Phân biệt static/script-ready/build/runtime/user applied; nêu giới hạn, rủi ro và việc chưa làm; không tự tick hoàn thành.' }
] as const;

const note = z.string().trim().min(1).max(2000);
const path = z.string().trim().min(1).max(4096);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const criterion = z.enum(LINKQ_CRITERIA.map(c => c.id) as [typeof LINKQ_CRITERIA[number]['id'], ...typeof LINKQ_CRITERIA[number]['id'][]]);
const anchor = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('source'), path, locator: note }).strict(),
  z.object({ kind: z.literal('file'), path, locator: note }).strict(),
  z.object({ kind: z.literal('workbook'), path, sheet: z.string().min(1).max(128), locator: note }).strict(),
  z.object({ kind: z.literal('database'), connection: z.string().min(1).max(64), schema: z.string().min(1).max(128), name: z.string().min(1).max(128), locator: note }).strict(),
  z.object({ kind: z.literal('verification'), id: sha, locator: note }).strict(),
  z.object({ kind: z.literal('task'), section: z.enum(['requirements', 'decisions', 'solutionReview', 'deliberation', 'impact', 'delivery']), locator: note }).strict()
]);
export const checklistAssessmentSchema = z.object({
  id: criterion, status: z.enum(['reviewed', 'pending', 'failed', 'blocked']),
  note, evidence: z.array(anchor).max(16),
  checks: z.array(z.object({
    level: z.enum(['static', 'runtime']), scenario: note, expected: note, observed: note,
    scope: z.enum(['code_convention', 'designer_roundtrip']).optional(),
    result: z.enum(['passed', 'failed', 'pending'])
  }).strict()).max(12).optional()
}).strict();
export const checklistRequestSchema = z.object({
  taskKey: z.string().trim().min(1).max(160), expectedRevision: z.number().int().positive(),
  assessments: z.array(checklistAssessmentSchema).max(30),
  semanticReviews: z.array(semanticReviewBindingSchema).max(64).optional()
}).strict();
export const checklistReviewSchema = z.object({
  version: z.literal(1), taskKey: z.string().min(1).max(160), taskRevision: z.number().int().positive(),
  capturedAt: z.string().datetime(), basisHash: sha,
  files: z.array(z.object({ path, sha256: sha.nullable() }).strict()).max(64),
  assessments: z.array(checklistAssessmentSchema).max(30),
  semanticReviews: z.array(semanticReviewBindingSchema).max(64).optional()
}).strict();
export type LinkqChecklistReview = z.infer<typeof checklistReviewSchema>;
export type LinkqChecklistAssessment = z.infer<typeof checklistAssessmentSchema>;
export type LinkqCriterion = typeof LINKQ_CRITERIA[number];
export type LinkqChecklistRow = {
  id: LinkqCriterion['id']; title: string; rules: readonly string[]; check: string;
  status: 'reviewed' | 'not_applicable' | 'pending' | 'failed' | 'blocked';
  machine: 'current' | 'missing' | 'blocked' | 'not_checked' | 'not_applicable';
  machineDetail: string;
  note: string; evidence: LinkqChecklistAssessment['evidence'];
  checks?: LinkqChecklistAssessment['checks'];
};
export interface LinkqChecklistResult {
  version: 1;
  taskRevision: number;
  reviewCapturedAt: string | null;
  reviewDigest: string | null;
  reviewCurrent: boolean;
  rows: LinkqChecklistRow[];
  counts: Record<LinkqChecklistRow['status'], number>;
  complete: boolean;
  delivery: 'not_ready' | 'investigation_reviewed' | 'script_ready' | 'implementation_reviewed';
  limitations: string[];
}
