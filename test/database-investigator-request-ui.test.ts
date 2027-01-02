import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type { DatabaseSettingsState } from '../src/shared/database.js';

let dom: JSDOM;
let api: { searchDatabaseColumns: ReturnType<typeof vi.fn>; cancelDatabaseInvestigation: ReturnType<typeof vi.fn>; readDatabaseIncidentWatchStatus: ReturnType<typeof vi.fn> };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};
const answer = (connection: string, table: string) => ({ ok: true as const, data: {
  connection, database: connection, search: 'Ma_Test',
  matches: [{ objectId: 42, schema: 'dbo', table, columnId: 1, column: 'Ma_Test', type: 'varchar(20)', nullable: false, identity: false, computed: false, primaryKey: false, indexed: false }],
  elapsedMs: 3, truncated: false
}});
const state = {
  settings: { defaultConnectionId: 'a', connections: ['a', 'b'].map(id => ({
    id, name: id, database: id, server: 'synthetic', provider: 'sqlserver' as const,
    accessMode: 'read-only' as const, port: 1433, encrypt: true, trustServerCertificate: false,
    authentication: { type: 'sql' as const, user: 'synthetic' }
  })) },
  passwordStored: {}, secureStorage: { available: true, detail: null }
} as DatabaseSettingsState;
beforeEach(() => {
  vi.resetModules();
  dom = new JSDOM('<main id="mount"></main>', { url: 'http://localhost', pretendToBeVisual: true });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  api = {
    searchDatabaseColumns: vi.fn(),
    cancelDatabaseInvestigation: vi.fn(() => Promise.resolve({ ok: true, data: true })),
    readDatabaseIncidentWatchStatus: vi.fn(() => Promise.resolve({ ok: false, error: 'not used' }))
  };
  Object.defineProperty(dom.window, 'api', { value: api });
});
afterEach(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});
async function setup() {
  const mod = await import('../src/cos-erp-db/renderer/database-investigator.js');
  mod.initDatabaseInvestigator(document.getElementById('mount')!);
  mod.setDatabaseInvestigatorState(state);
  mod.openDatabaseInvestigatorTool('column');
  return mod;
}
function search() {
  const input = document.getElementById('databaseInvestigatorColumnSearch') as HTMLInputElement;
  input.value = 'Ma_Test';
  input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
}
function body() { return document.querySelector('.database-investigator-body')!; }

it('discards late A results while B runs and only commits B', async () => {
  const a = deferred<ReturnType<typeof answer>>();
  const b = deferred<ReturnType<typeof answer>>();
  api.searchDatabaseColumns.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
  const mod = await setup();
  search();
  const aId = api.searchDatabaseColumns.mock.calls[0]![2];
  expect(body().querySelector('[role=timer]')).not.toBeNull();
  mod.setDatabaseInvestigatorConnection('b');
  expect(api.cancelDatabaseInvestigation).toHaveBeenCalledWith(aId);
  search();
  const bId = api.searchDatabaseColumns.mock.calls[1]![2];
  expect(bId).not.toBe(aId);
  a.resolve(answer('a', 'ONLY_A')); await tick();
  expect(body().textContent).not.toContain('ONLY_A');
  expect(body().querySelector('[role=timer]')).not.toBeNull();
  b.resolve(answer('b', 'ONLY_B')); await tick();
  expect(body().textContent).toContain('ONLY_B');
  expect(body().textContent).not.toContain('ONLY_A');
  expect(body().querySelector('[role=timer]')).toBeNull();
  mod.setDatabaseInvestigatorVisible(false);
});

it('Stop abandons the exact request and discards a late reply without blocking a retry', async () => {
  const a = deferred<ReturnType<typeof answer>>();
  api.searchDatabaseColumns.mockReturnValueOnce(a.promise).mockResolvedValueOnce(answer('a', 'NEW'));
  const mod = await setup();
  search();
  const id = api.searchDatabaseColumns.mock.calls[0]![2];
  (body().querySelector('.database-investigator-progress button') as HTMLButtonElement).click();
  expect(api.cancelDatabaseInvestigation).toHaveBeenCalledWith(id);
  search(); await tick();
  a.resolve(answer('a', 'STOPPED')); await tick();
  expect(body().textContent).toContain('NEW');
  expect(body().textContent).not.toContain('STOPPED');
  mod.setDatabaseInvestigatorVisible(false);
});

it('switching tabs or hiding the workspace invalidates pending result and cancels the request', async () => {
  const a = deferred<ReturnType<typeof answer>>();
  const b = deferred<ReturnType<typeof answer>>();
  api.searchDatabaseColumns.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
  const mod = await setup();
  search();
  mod.openDatabaseInvestigatorTool('jobs');
  a.resolve(answer('a', 'OTHER_TAB')); await tick();
  expect(body().textContent).not.toContain('OTHER_TAB');
  mod.openDatabaseInvestigatorTool('column');
  search();
  mod.setDatabaseInvestigatorVisible(false);
  b.resolve(answer('a', 'HIDDEN')); await tick();
  mod.setDatabaseInvestigatorVisible(true);
  expect(body().textContent).not.toContain('HIDDEN');
  expect(api.cancelDatabaseInvestigation).toHaveBeenCalledTimes(2);
  mod.setDatabaseInvestigatorVisible(false);
});

it('detaching the actual mount rejects a late response', async () => {
  const a = deferred<ReturnType<typeof answer>>();
  api.searchDatabaseColumns.mockReturnValueOnce(a.promise);
  await setup();
  search();
  const old = body();
  document.getElementById('mount')!.remove();
  a.resolve(answer('a', 'UNMOUNTED')); await tick();
  expect(old.textContent).not.toContain('UNMOUNTED');
  expect(api.cancelDatabaseInvestigation).toHaveBeenCalledTimes(1);
});

it('guides the symptom to explicit evidence without querying the symptom or running a profile automatically', async () => {
  api.searchDatabaseColumns.mockResolvedValueOnce(answer('a', 'VoucherDetail'));
  const mod = await setup();
  const note = body().querySelector('textarea') as HTMLTextAreaElement;
  note.value = 'Synthetic VAT mismatch';
  note.dispatchEvent(new dom.window.Event('input', { bubbles:true }));
  expect(api.searchDatabaseColumns).not.toHaveBeenCalled();
  search(); await tick();
  expect(api.searchDatabaseColumns).toHaveBeenCalledWith('a','Ma_Test',expect.any(String));
  expect(JSON.stringify(api.searchDatabaseColumns.mock.calls)).not.toContain('Synthetic VAT mismatch');
  (body().querySelector('.database-column-result') as HTMLButtonElement).click();
  expect(body().querySelectorAll('.database-investigator-trace-action')).toHaveLength(3);
  expect(body().querySelector('.database-trace-unresolved')?.textContent).toMatch(/Runtime cause is not confirmed|Chưa xác nhận nguyên nhân/);
  expect((body().querySelector('textarea') as HTMLTextAreaElement).value).toBe('Synthetic VAT mismatch');
  expect(body().querySelector('.database-investigator-source-root input')).not.toBeNull();
  mod.setDatabaseInvestigatorConnection('b');
  expect((body().querySelector('textarea') as HTMLTextAreaElement).value).toBe('');
  expect(body().textContent).not.toContain('VoucherDetail');
  mod.setDatabaseInvestigatorVisible(false);
});
