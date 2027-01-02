import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseConnectionProfile } from '../src/shared/database.js';
import type { SqlServerConnection, SqlServerQueryOptions, SqlServerQueryResult } from '../src/main/database/sqlserver.js';

const mocks = vi.hoisted(() => ({ settings: vi.fn(), password: vi.fn(), query: vi.fn() }));
vi.mock('../src/main/database/store.js', () => ({ readDatabaseSettings: mocks.settings }));
vi.mock('../src/main/database/credentials.js', () => ({ getDatabasePassword: mocks.password }));
vi.mock('../src/main/database/sqlserver.js', () => ({ querySqlServer: mocks.query }));
import { listRegisteredServerDatabases, listRegisteredServerDatabasesWithLogin } from '../src/main/database/registered-database-list.js';

const owner: DatabaseConnectionProfile = {
  id: 'fixture-owner', name: 'Fixture owner', provider: 'sqlserver', accessMode: 'read-only',
  server: 'fixture.invalid', database: 'Existing', port: 1444, encrypt: true, trustServerCertificate: false,
  authentication: { type: 'sql', user: 'ExactUser' }
};

function result(names: unknown[], overrides: Partial<SqlServerQueryResult> = {}): SqlServerQueryResult {
  return { columns:[], rows:names.map(database_name=>({database_name})), rowCount:names.length, elapsedMs:8, truncated:false, ...overrides };
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.settings.mockResolvedValue({connections:[owner]});
  mocks.password.mockResolvedValue('synthetic-password');
  mocks.query.mockResolvedValue(result(['A','B']));
});

describe('explicit Registered Servers metadata listing', () => {
  it('uses one fixed read-only query with exact owner endpoint, context, login and bounded time/rows', async () => {
    const response = await listRegisteredServerDatabases(owner);
    expect(response).toMatchObject({ ownerId:owner.id, databases:['A','B'], truncated:false });
    expect(mocks.query).toHaveBeenCalledTimes(1);
    const [connection,sql,,options] = mocks.query.mock.calls[0] as [SqlServerConnection,string,undefined,SqlServerQueryOptions];
    expect(connection).toMatchObject({ server:owner.server, database:'Existing', port:1444,
      encrypt:true, trustServerCertificate:false, authentication:{type:'sql',user:'ExactUser',password:'synthetic-password'},
      connectionTimeoutMs:8000,requestTimeoutMs:10000 });
    expect(sql).toMatch(/SELECT TOP \(257\) name AS database_name/);
    expect(sql).toMatch(/FROM sys\.databases/);
    expect(sql).toMatch(/database_id > 4\s+AND state = 0\s+AND HAS_DBACCESS\(name\) = 1/);
    expect(sql).not.toMatch(/\b(?:USE|INSERT|UPDATE|DELETE|EXEC(?:UTE)?|ALTER|DROP)\b/i);
    expect(options).toMatchObject({maxRows:257,maxBytes:256000,reusePool:false});
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.stringify(response)).not.toContain('synthetic-password');
  });
  it('bounds the visible list and preserves exact names/case without inventing missing or trimmed databases', async () => {
    const names = Array.from({length:257},(_,i)=>'DB_'+i);
    mocks.query.mockResolvedValueOnce(result(names));
    const capped = await listRegisteredServerDatabases(owner);
    expect(capped.databases).toEqual(names.slice(0,256));
    expect(capped.truncated).toBe(true);
    mocks.query.mockResolvedValueOnce(result(['Case','case','With space',' trailing ','',null]));
    const partial = await listRegisteredServerDatabases(owner);
    expect(partial.databases).toEqual(['Case','case','With space']);
    expect(partial.truncated).toBe(true);
    mocks.query.mockResolvedValueOnce(result([],{truncated:true}));
    expect(await listRegisteredServerDatabases(owner)).toMatchObject({ databases:[],truncated:true });
    mocks.query.mockResolvedValueOnce(result([]));
    expect(await listRegisteredServerDatabases(owner)).toMatchObject({ databases:[],truncated:false });
  });
  it('refuses stale, deleted, linked or unsupported owner identities before querying', async () => {
    const bad = [ {...owner,server:'other.invalid'}, {...owner, database:'Different'},
      {...owner,authentication:{type:'sql' as const,user:'exactuser'}}, {...owner,encrypt:false},
      {...owner,credentialProfileId:'other-owner'}, {...owner,authentication:{type:'ntlm' as const,user:'ExactUser',domain:'Fixture'}} ];
    for (const expected of bad) await expect(listRegisteredServerDatabases(expected)).rejects.toThrow(/REGISTRATION_CHANGED/);
    mocks.settings.mockResolvedValue({connections:[]});
    await expect(listRegisteredServerDatabases(owner)).rejects.toThrow(/REGISTRATION_CHANGED/);
    expect(mocks.password).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
  });
  it('never queries if the saved password is gone or the owner changes during credential resolution', async () => {
    mocks.password.mockResolvedValueOnce(null);
    await expect(listRegisteredServerDatabases(owner)).rejects.toThrow(/CREDENTIAL_MISSING/);
    mocks.settings.mockResolvedValueOnce({connections:[owner]}).mockResolvedValueOnce({connections:[{...owner,server:'other.invalid'}]});
    await expect(listRegisteredServerDatabases(owner)).rejects.toThrow(/REGISTRATION_CHANGED/);
    expect(mocks.query).not.toHaveBeenCalled();
  });
  it('discards results if owner scope changes during the read and hides raw SQL driver exceptions', async () => {
    mocks.settings.mockResolvedValueOnce({connections:[owner]}).mockResolvedValueOnce({connections:[owner]})
      .mockResolvedValueOnce({connections:[{...owner,trustServerCertificate:true}]});
    await expect(listRegisteredServerDatabases(owner)).rejects.toThrow(/REGISTRATION_CHANGED/);
    mocks.query.mockRejectedValueOnce(new Error('login synthetic-password server fixture.invalid'));
    const failure = await listRegisteredServerDatabases(owner).catch(error=>String(error));
    expect(failure).toMatch(/REGISTRATION_METADATA_UNAVAILABLE/);
    expect(failure).not.toContain('synthetic-password');
    expect(failure).not.toContain('fixture.invalid');
    const rawTimeout = new Error('driver timeout synthetic-password'); rawTimeout.name='TimeoutError';
    mocks.query.mockRejectedValueOnce(rawTimeout);
    const timeout = await listRegisteredServerDatabases(owner).catch(error=>String(error));
    expect(timeout).toMatch(/DATABASE_DEADLINE_EXCEEDED/);
    expect(timeout).not.toContain('synthetic-password');
  });
  it('cancels before SQL or while a driver read is pending, never returns late data', async () => {
    const early = new AbortController(); early.abort();
    await expect(listRegisteredServerDatabases(owner,{signal:early.signal})).rejects.toMatchObject({name:'AbortError'});
    expect(mocks.query).not.toHaveBeenCalled();
    const later = new AbortController();
    let enter!:()=>void;
    const entered = new Promise<void>(resolve=>{enter=resolve;});
    let finish!:(value:SqlServerQueryResult)=>void;
    mocks.query.mockImplementationOnce(()=>new Promise<SqlServerQueryResult>(resolve=>{finish=resolve;enter();}));
    const running = listRegisteredServerDatabases(owner,{signal:later.signal});
    await entered; later.abort();
    await expect(running).rejects.toMatchObject({name:'AbortError'});
    expect(mocks.query.mock.calls[0]![3].signal.aborted).toBe(true);
    finish(result(['Late']));
  });
});

describe('explicit new server login, before choosing any database', () => {
  const login = { server:'new-fixture.invalid', port:1444, encrypt:true, trustServerCertificate:false, user:'ExactUser', password:' synthetic-password ' };
  it('omits database (uses the SQL login default), performs only the bounded query, and does not write or read credentials', async () => {
    const response = await listRegisteredServerDatabasesWithLogin(login);
    expect(response).toMatchObject({databases:['A','B'],truncated:false});
    expect(response).not.toHaveProperty('ownerId');
    const [connection,sql,,options] = mocks.query.mock.calls[0] as [SqlServerConnection,string,undefined,SqlServerQueryOptions];
    expect(connection).not.toHaveProperty('database');
    expect(connection).toMatchObject({server:login.server,port:1444,encrypt:true,trustServerCertificate:false,
      authentication:{type:'sql',user:'ExactUser',password:' synthetic-password '}});
    expect(sql).toMatch(/HAS_DBACCESS\(name\) = 1/);
    expect(options.reusePool).toBe(false);
    expect(mocks.settings).not.toHaveBeenCalled(); expect(mocks.password).not.toHaveBeenCalled();
    expect(JSON.stringify(response)).not.toContain('synthetic-password');
  });
  it('rejects invalid login and endpoint shapes without connecting; does not retry with master/default guesses on failure', async () => {
    for (const invalid of [{...login,server:'bad;other=x'}, {...login,instanceName:'INST'}, {...login,user:' '}, {...login,password:''}, {...login,encrypt:false}]) {
      await expect(listRegisteredServerDatabasesWithLogin(invalid)).rejects.toThrow(/LOGIN_INVALID/);
    }
    await expect(listRegisteredServerDatabasesWithLogin({...login,trustServerCertificate:true})).rejects.toThrow(/TLS_TRUST_CONFIRMATION_REQUIRED/);
    expect(mocks.query).not.toHaveBeenCalled();
    mocks.query.mockRejectedValueOnce(new Error('default database unavailable: synthetic-password'));
    const failure = await listRegisteredServerDatabasesWithLogin(login).catch(error=>String(error));
    expect(failure).toMatch(/METADATA_UNAVAILABLE/); expect(failure).not.toContain('synthetic-password');
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });
  it('allows only explicitly acknowledged TLS trust, passes the exact policy, and never auto retries a certificate failure', async () => {
    const nested = Object.assign(new Error('Connection failed secret text'),{originalError:Object.assign(new Error('self-signed certificate synthetic-password'),{code:'DEPTH_ZERO_SELF_SIGNED_CERT'})});
    mocks.query.mockRejectedValueOnce(nested);
    const failure = await listRegisteredServerDatabasesWithLogin(login).catch(error=>String(error));
    expect(failure).toMatch(/DATABASE_TLS_CERTIFICATE_UNVERIFIED/);
    expect(failure).not.toContain('synthetic-password');
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(mocks.query.mock.calls[0]![0]).toMatchObject({encrypt:true,trustServerCertificate:false});
    await expect(listRegisteredServerDatabasesWithLogin({...login,trustServerCertificate:true,confirmTrustServerCertificate:false})).rejects.toThrow(/TLS_TRUST_CONFIRMATION_REQUIRED/);
    expect(mocks.query).toHaveBeenCalledTimes(1);
    await expect(listRegisteredServerDatabasesWithLogin({...login,trustServerCertificate:true,confirmTrustServerCertificate:true})).resolves.toMatchObject({databases:['A','B']});
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(mocks.query.mock.calls[1]![0]).toMatchObject({encrypt:true,trustServerCertificate:true});
    expect(mocks.query.mock.calls[1]![0]).not.toHaveProperty('database');
    expect(mocks.query.mock.calls[1]![0]).not.toHaveProperty('confirmTrustServerCertificate');
  });
});
