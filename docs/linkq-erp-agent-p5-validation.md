# P5 — Nghiệm thu trên dữ liệu thực Nam Hưng

Ngày 01/12/2026 | Branch `feature/linkq-erp-agent-v1`.

## Kết luận và giới hạn nghiệm thu

Đạt hai ca kiểm chứng trên source/TLGP thật: (A) yêu cầu thay đổi mơ hồ phải bị chặn trước code; (B) nhiệm vụ điều tra source chỉ đọc có thể hoàn tất với checklist đúng phạm vi. Chưa nghiệm thu triển khai chức năng Danh mục máy, runtime ERP, SQL deploy hoặc bản COS đang cài. Không có code/SQL triển khai khách hàng vì các quyết định nghiệp vụ còn thiếu. Không commit/push, không check-in TFVC, không sửa source hoặc DB khách hàng, không dùng sub-agent.

Driver opt-in `test/linkq-namhung-acceptance.test.ts` chạy production registered engineering handler trong process Vitest riêng, gắn context dự án và store riêng ở Downloads. Không dùng source/workbook giả; không thay binary COS hiện hành. DB được đọc trực tiếp bằng connector SQL Server trong phiên phân tích, **không** phải receipt SQL do handler mới thực hiện. Những câu hỏi, phân loại, nhận xét nghiệp vụ và checklist do agent hiện tại lập từ bằng chứng, không phải model độc lập tự chạy. Không dùng kết quả này để tuyên bố agent tự động hiểu mọi TLGP hoặc tất cả regression lịch sử đều đạt.

## 1. Phạm vi thật

- Target: `C:\Project\Source-Control-Mapping\Cus2016\NamHung\src4.8`; owning project `Modules\LinkQ.Lists\LinkQ.Lists.csproj`, TargetFrameworkVersion v4.8, old-style MSBuild, explicit Compile/DependentUpon/EmbeddedResource.
- TFVC: `tf status Modules\LinkQ.Lists\DmMay /recursive /format:detailed /noprompt` trước và sau đều “There are no pending changes.” Các file mục tiêu read-only.
- DB: connection `l60namhung`, SQL `SELECT DB_NAME()` xác nhận `L60NAMHUNG`. Chỉ SELECT catalog/data. Không suy ra DB từ connection label.
- TLGP: `C:\Users\MAYTINHLINKQ\Downloads\TLPT Nam Hung 28112026.xlsx`. SHA256 `bf2fd91ab704c52187753bf8a6d22bac4afd7b8835ef0d6609a59af8b6f865dd`.
- 36/36 visible sheets, 4698 meaningful cells, 7 trang scan, next=null, 0 excluded; 6 ảnh gốc được trích đúng hash, 3 shape. Đã xem 6 ảnh; dùng lại 2 ảnh native Excel render P2 cùng hash cho 2 sheet có overlay. Không coi extraction là semantic review toàn bộ từng ô. Đã rà danh sách 36 sheet và tìm dấu vết liên quan; đọc sâu sheet máy, công đoạn, quy trình, LSX, NVL, phần liên quan giá thành/phiếu xuất TP. Một số shared formula chỉ có cache/ref; không dùng chúng để phê duyệt công thức mới. Các sheet không liên quan trực tiếp chưa được nghiệm thu nghiệp vụ riêng.
- Artifact trước/sau xác minh SHA-256 workbook và 5 file source/project trọng yếu giữ nguyên; đây không phải inventory diff toàn cây TFVC.

## 2. Trace nghiệp vụ và phương án

| Nguồn | Bằng chứng | Ý nghĩa |
|---|---|---|
| Danh mục máy S4/S5, ảnh A3:R57 | Bổ sung Ma_Cong_Doan VARCHAR(5), grid thêm cột; không có quy tắc chi tiết sinh Ma_May | Không tự suy diễn editor/code format |
| Danh mục công đoạn A8:K28 | Xa_01 5 ký tự; Tay_01/Can_01 6; MaKem_01/MaMau_01 8; ký hiệu X1/T1/C1/MK1/MM1; kho và tài khoản thuộc dòng con | VARCHAR(5) không thể chứa toàn bộ khóa con, không cắt chuỗi; không đánh đồng mã/cha/ký hiệu |
| Quy trình S15–S29, 3 ảnh | Chuyển công đoạn xả/tẩy/cán/mạ; hai diagram đè cùng vùng, có khác biệt về luồng | Ưu tiên text được xác định, không tự quyết version diagram |
| LSX Tôn kẽm I7; LSX Tôn màu H8 | Mã công đoạn ở lưới lệnh | Cần thống nhất định danh với máy và danh mục |
| NVL đầu vào SX Tôn kẽm AP9:AP12, AQ29/AQ31; Tôn màu AP27/AP29 | Lấy công đoạn theo máy; sinh mã thành phẩm theo công thức, xác nhận sinh PN/PX theo kho và tài khoản công đoạn; tồn theo kho | Công thức mã thành phẩm không phải công thức mã máy |
| Giá thành O47/O48; Phiếu xuất kho TP-T.Đạo L12/A45 | Phân bổ 622/627 theo công đoạn/m2, chứng từ chứa Ma_May | Không đổi khóa lịch sử tùy ý |

DB L81DMMAY: Ma_May varchar(20) khóa chính toàn bảng; Ten_May nvarchar(100), QuyUoc varchar(2), Create_Log/LastModify_Log varchar(35), Ma_Data varchar(5). Chưa có Ma_Cong_Doan. 26 máy A01, 7 QuyUoc rỗng. Chưa tìm thấy bảng/cột đúng tên công đoạn trong catalog (không chứng minh không có tên khác).

Metadata thực: L00COLUMNS DMMAY có MA_MAY, TEN_MAY, QUYUOC; DMMAY_LK chỉ MA_MAY, TEN_MAY. L00FormLayout frmDmMay_Edit có 3 textbox; L00LOOKUP MA_MAY -> L81DMMAY, zone DMMAY_LK. L00DMTABLE tìm chính xác L81DMMAY không có dòng; không insert theo thói quen.

Code:
- frmDmMay.cs Build/FillData đọc zone, select list từ frmView.GetColumnZone, filter Ma_Data; Edit lấy DataRow đầy đủ, New/Copy GetAutoCode trước Load, ghi history khi isAccept. Chú ý behavior Copy cũ; không tự sửa ngoài scope.
- frmDmMay_Edit.cs 27–52: InitializeComponent, LoadLayout, GetControl, ScaterMemvar, BindingLanguage, ShowDialog. 87–129: GatherMemvar -> FormCheckValid -> log -> DataTool.SQLUpdate. Edit so sánh original Ma_May và từ chối đổi mã; không thêm SQLChangeID. Designer dùng FormLayout.
- frmView.cs 254–268: native GetColumnZone và GetAutoCode -> sp_GetAutoCode. SP hiện có @CurrentCode varchar(20), @CodeName varchar(50), lấy table theo L00LOOKUP, tăng suffix số; không nhận tham số công đoạn. Không sửa SP dùng chung khi chưa có yêu cầu rõ.
- frmCtNO_Edit.cs 2170/2310/2461 đọc QuyUoc từ L81DMMAY, dùng sinh mã lô; frmKHSX_Edit.cs 843 lookup Ma_May; cần giữ hợp đồng cũ. Catalog 6 bảng có Ma_May gồm L81DMMAY, L05CTCP, L05CTNHAPTHEP, L05CTNX, L05CTXUATTHEP, L05KEHOACHSANXUAT. 8 SP text nhắc L81DMMAY: Sp_Printrpt_KeHoachSanXuat, Sp_SX_BANG09, sp_SX_THEP01, sp_SX_THEP03, sp_SX_THEP08, sp_SX_THEP09, Sp_THBO001, Sp_THCB001T. Đây là discovery, không khẳng định đã review body toàn bộ 8 SP.

Phương án có điều kiện: ưu tiên mã công đoạn con (nếu user xác nhận 1 máy -> 1 công đoạn con), dùng cùng kiểu/độ dài với danh mục công đoạn thật, giữ Ky_Hieu riêng cho quy tắc sinh mã; khai báo cột grid/lookup/editor qua metadata sẵn có. Chỉ sửa C# cục bộ khi cần sinh Ma_May sau chọn công đoạn; giữ New/Copy/Edit, Ma_Data, key lịch sử và QuyUoc. Không chọn 5/8/20 ký tự, không tự backfill và không tạo danh mục/cấu trúc giả. Chốt ba nhóm quyết định: khóa cha/con/ký hiệu + type; công thức Ma_May và thời điểm New/Copy; mapping 26 máy hiện hữu, thay đổi công đoạn/lịch sử và scope.

## 3. P5 sửa lỗi harness từ dữ liệu thật

| Lỗi quan sát | Sửa | Bằng chứng re-run |
|---|---|---|
| Discovery đếm target, Designer, base form như analogue | prepare thêm analogueTargetPaths, analogueScope; lọc trước cửa sổ ranking; gom cặp view/editor, bỏ generated; contract không chấp nhận target/caller/generator giả danh analogue | 7 candidate khác nhau đúng LinkQ.Lists, không còn DmMay/Designer/base |
| 7 file C# BOM FF-FE bị đánh dấu binary | Decode UTF-16 LE/BE BOM khi index, SHA256 vẫn trên bytes gốc | Không còn limitation binary content skipped |
| Start/packages chiếm 64 MiB index budget | Bỏ restored packages trong cây Source-Control-Mapping khi index source; không áp cho generic monorepo | Không còn source byte budget reached |

7 candidate R2/final: DmCbNv, DmJob, DmNv, DmPo, DmSo, DmTc, DmTte (editor). Đọc lifecycle: GatherMemvar, FormCheckValid, SQLUpdate; các editor này có SQLChangeID, trái quy tắc khóa mã DmMay; DmTte khác về LoadLayout. Phân loại convention chỉ cho lifecycle; không sao chép hành vi đổi key. Candidate hash khác nhau không tự chứng minh tương đương nghiệp vụ.

Policy COS và Codex đã cập nhật; installer dry-run báo Already current, backup AGENTS.md ngày 2026-12-01T08-26-27-901Z. Chưa thay live COS.

## 4. Hai ca nghiệm thu

**A — TLGP thay đổi chưa đủ quyết định:** prepare profile generic vẫn resolve linkq/net48. Scan đầy đủ, target workbook bị bind. task_put ghi 3 nhóm câu hỏi nghiệp vụ + câu hỏi review workbook. Gửi contract_put với plan đúng schema nhưng còn openQuestions, tool từ chối: Resolve outstanding task questions first; solution review/deliberation chưa hoàn tất. contract_check before blocked, quality_gate blocked, 12 blocked + 18 pending, 0 reviewed, machineVerified=false. PASS là kết quả bài kiểm tra *chặn đúng*, không phải task implementation pass.

**B — Đối chứng điều tra chỉ đọc:** tự chọn scope QA độc lập, hỏi source hiện tại Save và khóa Ma_May; không thay yêu cầu A, không phê duyệt nghiệp vụ mới. Cùng source thật, chuẩn bị, so sánh current evidence, phân loại 7 analogue, contract mode investigation (no files, database N/A riêng vì câu hỏi chỉ source), contract_check before ready_for_implementation, after review_ready; checklist_put và quality_gate pass, 15 reviewed + 15 N/A; delivery investigation_reviewed, machineVerified=false. Không có build, Designer runtime, SQL execution hay deployment; N/A chỉ cho ca B.

| Q | Ca A (Core) | Ca B (Core) | Nhận xét nghiệm thu |
|---|---|---|---|
| 01 | blocked | reviewed | Exact target/csproj |
| 02 | pending | reviewed | v4.8 và sync override |
| 03 | blocked | N/A | DB A đã đọc riêng, chưa bound contract; B source-only |
| 04 | blocked | reviewed | Same-module analogue, không donor |
| 05 | pending | reviewed | TFVC manual status trước/sau |
| 06 | blocked | N/A | A scan 36 sheet; chưa semantic approval |
| 07 | pending | N/A | 6 ảnh gốc + 3 shape; visual review riêng |
| 08 | pending | reviewed | Cross-sheet impact A; caller B |
| 09 | pending | reviewed | Save và immutable key; business mapping A chưa chốt |
| 10 | blocked | reviewed | Tách tài liệu/hiện trạng/đề xuất |
| 11 | pending | reviewed | Caller -> Load -> Save |
| 12 | blocked | reviewed | 7 candidates, phân loại cho B |
| 13 | pending | reviewed | Metadata/native mechanism |
| 14 | blocked | N/A | A live catalog read-only; chưa contract fingerprint |
| 15 | blocked | reviewed | A impact chưa hết; B no delta |
| 16 | blocked | reviewed | A lựa chọn chưa quyết; B source-only |
| 17 | blocked | reviewed | A 3 nhóm quyết định mở |
| 18 | pending | reviewed | A đề xuất có điều kiện; B không sửa |
| 19 | blocked | N/A | A chưa implementation |
| 20 | pending | N/A | Chưa thay API C# |
| 21 | pending | N/A | Chưa có C# diff khách hàng |
| 22 | pending | N/A | Chưa Designer change/load runtime |
| 23 | pending | N/A | Không thêm helper/guard |
| 24 | pending | N/A | Chưa SQL script |
| 25 | blocked | N/A | Chưa BACKUP/NEW do nghiệp vụ chưa chốt |
| 26 | pending | N/A | Chưa build LinkQ.Lists |
| 27 | pending | N/A | Chưa runtime ERP |
| 28 | pending | N/A | Chưa so sánh SQL sau thay đổi |
| 29 | pending | N/A | Chưa diff implementation; 5 source hash giữ nguyên |
| 30 | pending | reviewed | B bàn giao investigation, không báo deployed |

## 5. Evidence và cách chạy lại

Thư mục `C:\Users\MAYTINHLINKQ\Downloads\LinkQ_ERP_Agent_P5_20261201_FINAL`.

- prepare.json, inventory.json, scan-pages.json, sheet-01.txt..sheet-36.txt, machine-detail.json, visuals.json, 6 ảnh.
- rejected-contract.json, preflight-gate.json, task.json, run.json.
- positive-investigation.json: contract before/after và full 30 rows của ca B.
- source-integrity.json: workbook + 5 source/project SHA256 trước/sau.
- R1/R2 giữ ở thư mục P5_20261201 và P5_20261201_R2 để đối chiếu lỗi và bản fix.

Real opt-in test cuối: 1/1 test (hai scenario), 42.235 s test / 51.06 s total. Chuẩn bị A 10.969 s, quality gate A 3.568 s (một lần đo, không benchmark tuyệt đối). Chạy lại từ repo khi env vars trỏ chính xác root/workbook/output riêng: `npx.cmd vitest run test/linkq-namhung-acceptance.test.ts`. Không tự chạy real test trong suite mặc định.

Regression cuối sau P5: 7 test files, 69/69 passed (22 implementation-contract, 2 engineering-tool, 2 XLSX, 14 red-team, 10 engineering-workflow, 10 session-prompt, 9 knowledge). Typecheck và git diff --check exit 0. Warning PDF standardFontDataUrl có sẵn trong red-team test; không gây fail. Những test component này không thay thế build/runtime ERP.

## 6. Remaining acceptance

P5 pre-code/read-only evidence đạt. P5 full ERP implementation acceptance còn pending: xác nhận quy tắc công đoạn/mã máy, tạo contract thật và bản code/script đúng scope, review 30 tiêu chí với evidence thực, build owning project, test New/Copy/Edit/Cancel, duplicate/truncation, map hiện hữu, warehouse/accounting, historical key; user chạy SQL trong môi trường test đã duyệt và xác nhận runtime. Test transport của bản COS mới sau khi được phép cài/chạy riêng, chưa thay app hiện hành. Không tính P0 R01–R12 là 12/12 behavioral cases đã nghiệm thu.
