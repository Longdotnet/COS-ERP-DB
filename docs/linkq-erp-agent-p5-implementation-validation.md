# P5 — Kiểm chứng implementation trên source ERP thật (01/12/2026)

Branch `feature/linkq-erp-agent-v1`. Bổ sung cho `linkq-erp-agent-p5-validation.md`, không thay thế kết quả điều tra TLGP trước đó.

## Phạm vi và nguyên tắc

Ca QA do agent chọn: sau Copy thành công ở Danh mục máy Nam Hưng, phải giữ dòng gốc, thêm/chọn dòng mới và ghi history N; không thay New/Edit/Cancel. Đây là yêu cầu kiểm thử độc lập, không phải quyết định nghiệp vụ khách hàng về Ma_Cong_Doan hoặc phê duyệt triển khai lỗi Copy. Không sửa source TFVC gốc, ghi SQL, check-in, commit/push, thay live COS hoặc dùng sub-agent.

- Original: `C:\Project\Source-Control-Mapping\Cus2016\NamHung\src4.8`.
- QA: `C:\Users\MAYTINHLINKQ\Downloads\LinkQ_ERP_Agent_P5_QA_20261201\Source-Control-Mapping\NamHung-P5-QA\src4.8`. Đây là bản sao có đường dẫn nhận diện profile, không phải TFVC checkout.
- Owning project: `Modules\LinkQ.Lists\LinkQ.Lists.csproj`, .NET Framework v4.8, original Debug build, explicit Compile/EmbeddedResource. Bản sao 219 file source và DLL dependency, không sao chép cấu hình kết nối hay chạy ERP startup.
- MSBuild thật từ Visual Studio 18 Community, `/t:Rebuild /p:Configuration=Debug`. Baseline và after đều 37 warnings, 0 errors. Không thay project properties, target framework hay reference để ép build pass.
- Đối chiếu SHA256 219 file gốc và bản sao trước build. Sau thử nghiệm, 219 file gốc vẫn giống baseline; một file hiện hữu trong QA module đổi, `DmMay/frmDmMay.cs`, cộng test artifact mới được khai báo ở QA root. Build outputs không phải source changes.

## Trace và thay đổi tối thiểu

1. Actual DLL ILDasm: `LinkQ.Systems.Commons.il` 21516–21579, inherited OnKeyDown Ctrl+F2 gọi Edit(67), enum Copy. `LinkQ.Systems.Data.il` SQLSave dùng INSERT cho New/Copy và UPDATE cho Edit. Không suy đoán từ tên API.
2. `frmDmMay.cs` GetAutoCode dùng New/Copy; sau editor isAccept hai nhánh history/append chỉ kiểm tra New. Copy đi vào nhánh cập nhật dòng hiện tại. `frmDmMay_Edit.cs` không đổi; immutable Edit key giữ nguyên.
3. So sánh 3 analogue cùng module được prepare chọn và đọc thân hàm thực; pattern lặp lại không tự động thành convention. Chỉ dùng convention grid/history, không nhân rộng lỗi.
4. Đổi đúng hai điều kiện `if (enuNew_Edit == enuEdit.New)` thành `if (enuNew_Edit == enuEdit.New || enuNew_Edit == enuEdit.Copy)` trong QA copy. Giữ BOM, formatting, Designer/resx, API, SQL, metadata, Ma_Data và Ma_May. Không thêm helper/guard/service.

## Runtime evidence thật nhưng giới hạn phạm vi

`test/fixtures/linkq-copy-regression.cjs` trích chính xác post-accept block từ source trước/sau sửa, compile bằng csc .NET Framework 4.8 với DLL LinkQ thật, thực thi với DataTable, WinForms BindingSource và Common.CopyDataRow thật. Thay thế biên editor acceptance và persistence của history bằng dữ liệu/hook kiểm thử; không thực thi full form, Designer, SQL INSERT hay history SP.

| Scenario | Baseline | Sau sửa |
|---|---|---|
| New đang chọn | Pass | Pass |
| New grid trống | Pass | Pass |
| Copy giữ dòng gốc, thêm/chọn dòng mới và history N | Fail: expected 2 rows, actual 1 | Pass |
| Edit đổi tên | Pass | Pass |
| Edit không đổi | Pass | Pass |
| Copy cancel | Pass | Pass |

Actual opt-in `test/linkq-namhung-implementation.test.ts`: 1/1 passed (15.415s test, 22.25s wall). Production services trực tiếp trong isolated stores: prepare, reviewed solution + analogue evidence, contract before, patch exact scope, impact review, contract after, actual runEngineeringValidation commands, checklist and quality gate. Build receipt 5695ms, behavior receipt 962ms. Không mock command runner. Sau lượt chạy thực, typecheck phát hiện locator.path kiểu unknown; test harness thêm kiểm tra string/path prefix thay vì type assertion. Không thay logic patch hay scenario.

Contract before ready_for_implementation, after review_ready. Isolated impact graph coverage complete, required=0; không suy ra production business graph đã phủ hết. Gate attention: 22 reviewed, 7 N/A, 1 pending (Q27 full ERP UI/DB/history), machineVerified=false. Không đánh dấu pass toàn bộ bằng build và in-memory tests. DB N/A chỉ đúng với scope QA sau Save; read-only catalog thực vẫn xác nhận L60NAMHUNG L81DMMAY sáu cột cũ, chưa có Ma_Cong_Doan.

## Hardening từ negative tests

Ba regression test mới đã fail trên implementation trước fix rồi pass sau fix (focused 25/25):

- SQL-only contract không được chứa C#/csproj/solution/resource, không gắn nhãn configuration cho .cs/.resx, không đổi production target/caller thành test artifact, kiểm tra layer decision nhất quán.
- Q27 không chấp nhận generic unrelated successful suite: phải có artifact thuộc contract (planned test hoặc existing runtime test evidence) và command runner phù hợp. Chặn các flag list/help/no-build thường gặp. Đây là binding artifact/receipt, không chứng minh nội dung test đầy đủ.
- Q26 không chấp nhận MSBuild Clean như compilation; loại Restore-only và các thao tác đọc/project inspection phổ biến, yêu cầu Build/Rebuild khi chỉ định target. Không coi parser là bằng chứng tuyệt đối về mọi MSBuild custom target.

Policy nguồn và README đã cập nhật; installer Codex chạy apply exit 0, dry-run Already current. Backup `C:\Users\MAYTINHLINKQ\.codex\AGENTS.md.linkq-backup-2026-12-01T09-03-49-905Z`.

Regression tổng sau type fix: `npm run typecheck` exit 0; 7 files, 72/72 tests passed, 1 opt-in real implementation test skipped theo thiết kế khi không có env; `git diff --check` exit 0. Vitest 34.59s. Opt-in đã chạy riêng trước type narrowing (1/1 như trên). Warning PDF standardFontDataUrl đã có từ red-team test, không fail.

## Ma trận P0 R01–R12 (mức bằng chứng, không tự chấm 12/12)

| Case | Mức xác minh hiện có | Còn thiếu |
|---|---|---|
| R01 workbook | Component fixture + registered handler và P5 real TLGP scan | Không chứng minh hiểu mọi hình/ô hoặc mọi workbook |
| R02 NamHung | Real TLGP + source + catalog, preflight chặn đúng; thêm ca Copy QA độc lập có build và bounded execution | Quy tắc công đoạn/mã máy vẫn chưa chốt; chưa triển khai TLGP |
| R03 ThaiViet runtime | Đọc lại Assets v4.5 và Machine ThaiViet-Cus v4.8 từ đúng csproj | Donor/feature-specific implementation, Designer runtime |
| R04 selector | Đọc lại form thật: EndEdit cả grid/binding, CHON, duplicate lot guard, selected rows | Caller, resource/Designer acceptance và runtime replay đầy đủ |
| R05 voucher column | Historical requirement only | Exact approved columns/screenshots/schema và implementation replay |
| R06 NoiBo trace | Baseline source convention | Full original repro, callers và runtime replay |
| R07 LamHa SQL | Baseline catalog/definition evidence, component SQL delivery constraints | Task-specific BACKUP/NEW and actual controlled SQL validation |
| R08 performance | Baseline object differences and component evidence rules | Measured reads/CPU/duration, multiset/boundary equivalence |
| R09 CRM reference | Baseline source observations | Approved requirement replay, both DB contracts, actual behavior |
| R10 net8/net10 | Đọc lại props net8/net10 và frmListView LoadAsync: strID/sync show vs Id/await ShowDialogAsync/ShowAsync; frmDmHTMM_Edit FindInValidControl vs FindInvalidControl | Full API migration and build/runtime replay |
| R11 identity/isolation | Live SELECT DB_NAME(): l60thaiviet_test -> LinkQAiHub.Test; l60thaiviet_test-2 -> L60THAIVIET_13102026; component workspace policy regression | New handler live DB receipt and actual installed transport |
| R12 truthful gate | Component negative tests + actual QA gate attention despite build and 6 behavior passes | Full runtime acceptance, no universal semantic proof |

## Evidence và nghiệm thu còn lại

`C:\Users\MAYTINHLINKQ\Downloads\LinkQ_ERP_Agent_P5_QA_20261201\Evidence`: baseline-behavior.json, prepare.json, contract.json, contract-before.json, impact.json, contract-after.json, build-receipt.json, after-build.log, behavior-receipt.json, source-integrity.json, quality-gate.json và isolated stores. Baseline build log, IL evidence và source-before.json trong QA root.

Opt-in harness cần fresh QA copy có source-before.json và IL evidence, original root, output evidence directory ngoài QA, actual MSBuild executable. Set `COS_LINKQ_P5_QA`, `COS_LINKQ_P5_ORIGINAL_ROOT`, `COS_LINKQ_P5_QA_EVIDENCE`, `COS_LINKQ_P5_MSBUILD`, chạy `npx.cmd vitest run test/linkq-namhung-implementation.test.ts`. Không chạy trên khách hàng thật; test intentionally modifies the disposable copy only. Normal suite skips when env absent. Không re-run trên bản đã patch vì kiểm tra baseline và test artifact absence sẽ fail đúng thiết kế.

Chưa nghiệm thu live COS connector: bản đang cài vẫn không expose các action P3/P4 mới; không cài đè. P5 first run dùng registered handler in-process, implementation QA dùng production services trực tiếp. Không gọi credential store Electron ngoài app để lấy SQL secret. DB read-only connector evidence không phải direct live receipt của new handler. Codex policy đã đồng bộ, chưa chạy độc lập một implementation task trong phiên Codex mới. Full ERP UI/Designer/SQL writes, customer approval, TLGP Ma_Cong_Doan và lịch sử R05–R09 chưa nghiệm thu. Không chuyển sang full P5 pass.
