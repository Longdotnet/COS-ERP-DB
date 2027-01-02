import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseConnectionProfile } from '../src/shared/database.js';

vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
    decryptStringAsync: vi.fn(async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }))
  }
}));
const { makeTempDir, removeTempDir } = await import('./helpers.js');
const {
  initDatabaseStore, resetDatabaseStoreForTests, saveDatabaseProfile, saveRegisteredDatabaseAliases,
  saveRegisteredDatabaseOwnerAndAliases, readDatabaseSettings, removeDatabaseProfile
} = await import('../src/main/database/store.js');
const {
  initDatabaseCredentials, resetDatabaseCredentialsForTests, getDatabasePassword, setDatabasePassword,
  databasePasswordPresence, clearDatabasePassword
} = await import('../src/main/database/credentials.js');
const { resolveSqlServerProfile } = await import('../src/main/database/profiles.js');

let dir: string;
let owner: DatabaseConnectionProfile;
const ownDraft = {
  name: 'Fixture server', database: 'BASE', server: 'fixture.local', port: 1433,
  encrypt: true, trustServerCertificate: false, authentication: { type: 'sql' as const, user: 'CaseSensitive' }
};

async function checkPresence(owners: readonly DatabaseConnectionProfile[]) {
  const presence = await databasePasswordPresence(owners);
  if (owners.some(row => !presence[row.id])) throw new Error('missing stored credential');
}
function alias(database: string, overrides = {}) {
  return { name: database, database, credentialProfileId: owner.id, expectedOwner: owner, ...overrides };
}
beforeEach(async () => {
  dir = await makeTempDir('cos-synthetic-db-aliases-');
  initDatabaseStore(dir);
  initDatabaseCredentials(dir);
  const saved = await saveDatabaseProfile(ownDraft);
  owner = saved.settings.connections[0]!;
  await setDatabasePassword(owner, 'fixture-not-real-secret');
});

describe('one new direct credential for the first selected real database and its aliases', () => {
  const login = {server:'new-fixture.invalid',port:1444,encrypt:true,trustServerCertificate:false,authentication:{type:'sql' as const,user:'NewUser'}};
  const databases = [{name:'New A',database:'A'},{name:'New B',database:'B'}];
  it('validates and commits two real selected database profiles, writes a single new credential slot, retains previous owner unchanged', async () => {
    const store = vi.fn(async (profile: DatabaseConnectionProfile)=>setDatabasePassword(profile,'new-synthetic-secret'));
    const rollback = vi.fn(clearDatabasePassword);
    const saved = await saveRegisteredDatabaseOwnerAndAliases({...login,databases},store,rollback);
    const direct = saved.settings.connections[1]!, child = saved.settings.connections[2]!;
    expect(saved.profileIds).toEqual([direct.id,child.id]);
    expect(saved.settings.connections[0]).toEqual(owner);
    expect(direct).toMatchObject({database:'A',accessMode:'read-only',server:login.server});
    expect(direct.credentialProfileId).toBeUndefined();
    expect(child).toMatchObject({database:'B',credentialProfileId:direct.id,accessMode:'read-only'});
    expect(store).toHaveBeenCalledOnce(); expect(rollback).not.toHaveBeenCalled();
    expect(await getDatabasePassword(child)).toBe('new-synthetic-secret');
    const slots = JSON.parse((await fs.readFile(path.join(dir,'database-secrets.bin'))).toString('utf8'));
    expect(Object.keys(slots).sort()).toEqual([direct.id,owner.id].sort());
  });
  it('rejects duplicate database/name, existing same direct owner, and missing selection before any credential write', async () => {
    const write = vi.fn(async()=>{}), rollback = vi.fn(async()=>{}), before = await readDatabaseSettings();
    await expect(saveRegisteredDatabaseOwnerAndAliases({...login,databases:[...databases,{name:'new',database:'a'}]},write,rollback)).rejects.toThrow(/already configured/);
    await expect(saveRegisteredDatabaseOwnerAndAliases({...login,databases:[...databases,{name:'New A',database:'C'}]},write,rollback)).rejects.toThrow(/name is already/);
    await expect(saveRegisteredDatabaseOwnerAndAliases({...ownDraft,databases},write,rollback)).rejects.toThrow(/direct credential owner already exists/);
    await expect(saveRegisteredDatabaseOwnerAndAliases({...login,encrypt:false,databases},write,rollback)).rejects.toThrow(/encrypted transport/);
    await expect(saveRegisteredDatabaseOwnerAndAliases({...login,trustServerCertificate:true,databases},write,rollback)).rejects.toThrow(/certificate verification risk/);
    const insecure = await saveDatabaseProfile({...login, name:'Existing weaker settings', database:'Other', encrypt:false});
    expect(insecure.settings.connections).toHaveLength(2);
    await expect(saveRegisteredDatabaseOwnerAndAliases({...login,databases},write,rollback)).rejects.toThrow(/direct credential owner already exists/);
    await expect(saveRegisteredDatabaseOwnerAndAliases({...login,databases:[]},write,rollback)).rejects.toThrow(/Choose/);
    expect(write).not.toHaveBeenCalled(); expect(rollback).not.toHaveBeenCalled();
    expect((await readDatabaseSettings()).connections.slice(0,1)).toEqual(before.connections);
  });
  it('attempts credential cleanup if callback throws after writing or metadata atomic write fails; creates no profile', async () => {
    const before = await readDatabaseSettings(); const rollback = vi.fn(clearDatabasePassword);
    const realCallback = (profile: DatabaseConnectionProfile)=>setDatabasePassword(profile,'new-synthetic-secret');
    await expect(saveRegisteredDatabaseOwnerAndAliases({...login,databases},async profile=>{await realCallback(profile);throw new Error('mock callback fault');},rollback)).rejects.toThrow(/No new profile/);
    expect(rollback).toHaveBeenCalledOnce(); expect(await readDatabaseSettings()).toEqual(before);
    const blockedTemp = path.join(dir,'database-profiles.json.tmp');
    await fs.mkdir(blockedTemp);
    try {
      await expect(saveRegisteredDatabaseOwnerAndAliases({...login,databases},realCallback,rollback)).rejects.toThrow(/No new profile/);
      expect(rollback).toHaveBeenCalledTimes(2); expect(await readDatabaseSettings()).toEqual(before);
    } finally { await fs.rmdir(blockedTemp); }
    const slots = JSON.parse((await fs.readFile(path.join(dir,'database-secrets.bin'))).toString('utf8'));
    expect(Object.keys(slots)).toEqual([owner.id]);
  });
  it('persists only the explicitly accepted trust policy on owner and every alias, with one credential', async () => {
    const credential = vi.fn(async (profile:DatabaseConnectionProfile)=>setDatabasePassword(profile,'trusted-fixture-only'));
    const rollback = vi.fn(clearDatabasePassword);
    const saved = await saveRegisteredDatabaseOwnerAndAliases({...login,trustServerCertificate:true,confirmTrustServerCertificate:true,databases},credential,rollback);
    const direct = saved.settings.connections[1]!, alias = saved.settings.connections[2]!;
    expect(direct).toMatchObject({encrypt:true,trustServerCertificate:true});
    expect(alias).toMatchObject({encrypt:true,trustServerCertificate:true,credentialProfileId:direct.id});
    expect(direct).not.toHaveProperty('confirmTrustServerCertificate'); expect(alias).not.toHaveProperty('confirmTrustServerCertificate');
    expect(credential).toHaveBeenCalledOnce(); expect(rollback).not.toHaveBeenCalled();
    expect(await getDatabasePassword(alias)).toBe('trusted-fixture-only');
  });
});
afterEach(async () => {
  resetDatabaseStoreForTests();
  resetDatabaseCredentialsForTests();
  await removeTempDir(dir);
});

describe('atomic confirmed Registered Servers alias metadata', () => {
  it('rejects explicit blank scope rather than silently falling back to the default profile', async () => {
    await expect(resolveSqlServerProfile('')).rejects.toThrow(/DATABASE_CONNECTION_REQUIRED/);
    await expect(resolveSqlServerProfile('  ')).rejects.toThrow(/DATABASE_CONNECTION_REQUIRED/);
    expect((await resolveSqlServerProfile()).id).toBe(owner.id);
    expect((await resolveSqlServerProfile(owner.id)).id).toBe(owner.id);
  });

  it('creates two readonly profiles against one direct owner without copying its password', async () => {
    const saved = await saveRegisteredDatabaseAliases([alias('DB_A'), alias('DB_B')], checkPresence);
    expect(saved.profileIds).toHaveLength(2);
    expect(saved.settings.connections[0]).toEqual(owner);
    const a = saved.settings.connections[1]!, b = saved.settings.connections[2]!;
    expect(a).toMatchObject({ database: 'DB_A', accessMode: 'read-only', credentialProfileId: owner.id });
    expect(b).toMatchObject({ database: 'DB_B', accessMode: 'read-only', credentialProfileId: owner.id });
    const secured = JSON.parse((await fs.readFile(path.join(dir, 'database-secrets.bin'))).toString('utf8'));
    expect(Object.keys(secured)).toEqual([owner.id]);
    expect(await getDatabasePassword(a)).toBe('fixture-not-real-secret');
    expect(await databasePasswordPresence(saved.settings.connections)).toEqual({ [owner.id]: true, [a.id]: true, [b.id]: true });
    expect(await getDatabasePassword({ ...a, server: 'other.local' })).toBeNull();
    expect(await getDatabasePassword({ ...a, authentication: { type: 'sql', user: 'casesensitive' } })).toBeNull();
    expect(await getDatabasePassword({ ...a, trustServerCertificate: true })).toBeNull();
    expect(await getDatabasePassword({ ...a, database: 'UNAPPROVED' })).toBeNull();
    await expect(setDatabasePassword(a, 'bad')).rejects.toThrow(/detach/i);
  });

  it('rejects all rows when one selected owner is stale, a chained alias, or duplicate database', async () => {
    const before = await readDatabaseSettings();
    await expect(saveRegisteredDatabaseAliases([alias('DB_A'), alias('DB_B', { expectedOwner: { ...owner, server: 'stale.local' } })], checkPresence)).rejects.toThrow(/changed/i);
    expect(await readDatabaseSettings()).toEqual(before);
    await expect(saveRegisteredDatabaseAliases([alias('DB_A'), alias('DB_B', { expectedOwner: { ...owner, database: 'STALE_CONTEXT' } })], checkPresence)).rejects.toThrow(/changed/i);
    expect(await readDatabaseSettings()).toEqual(before);
    await expect(saveRegisteredDatabaseAliases([alias('DB_A'), alias('DB_A', { name: 'another name' })], checkPresence)).rejects.toThrow(/already configured/i);
    expect(await readDatabaseSettings()).toEqual(before);
    const first = await saveRegisteredDatabaseAliases([alias('DB_A')], checkPresence);
    const child = first.settings.connections[1]!;
    await expect(saveRegisteredDatabaseAliases([alias('DB_B', { credentialProfileId: child.id, expectedOwner: child })], checkPresence)).rejects.toThrow(/changed/i);
    expect((await readDatabaseSettings()).connections).toHaveLength(2);
  });

  it('preserves owner credentials when deletion is blocked and refuses dangerous edits', async () => {
    const saved = await saveRegisteredDatabaseAliases([alias('DB_A')], checkPresence);
    const child = saved.settings.connections[1]!;
    const removeSecret = vi.fn(async () => { await clearDatabasePassword(owner.id); });
    await expect(removeDatabaseProfile(owner.id, removeSecret)).rejects.toThrow(/linked database profiles/i);
    expect(removeSecret).not.toHaveBeenCalled();
    expect(await getDatabasePassword(child)).toBe('fixture-not-real-secret');
    await expect(saveDatabaseProfile({ ...ownDraft, id: owner.id, server: 'other.local' })).rejects.toThrow(/linked credential/i);
    await expect(saveDatabaseProfile({ ...ownDraft, id: owner.id, authentication: { type: 'sql', user: 'casesensitive' } })).rejects.toThrow(/linked credential/i);
    const { provider: _provider, ...childDraft } = child;
    await expect(saveDatabaseProfile({ ...childDraft, accessMode: 'full-access' })).rejects.toThrow(/linked credential/i);
    await expect(saveDatabaseProfile({ ...childDraft, database: 'OTHER_DB' })).rejects.toThrow(/detach/i);
    await saveDatabaseProfile({ ...childDraft, credentialProfileId: null });
    expect(await getDatabasePassword(child)).toBeNull();
    const detached = (await readDatabaseSettings()).connections[1]!;
    expect(detached.credentialProfileId).toBeUndefined();
    expect(await getDatabasePassword(detached)).toBeNull();
    await removeDatabaseProfile(owner.id, removeSecret);
    expect(removeSecret).toHaveBeenCalledTimes(1);
  });

  it('fails closed if credential presence cannot be verified and prevents generic alias creation', async () => {
    const before = await readDatabaseSettings();
    await expect(saveRegisteredDatabaseAliases([alias('DB_A')])).rejects.toThrow(/presence/i);
    await expect(saveRegisteredDatabaseAliases([alias('DB_A')], async () => { throw new Error('missing credential'); })).rejects.toThrow(/missing credential/);
    await expect(saveDatabaseProfile({ ...ownDraft, name: 'Bypass', database: 'DB_A', credentialProfileId: owner.id })).rejects.toThrow(/confirmed Registered Servers/);
    expect(await readDatabaseSettings()).toEqual(before);
  });

  it('rejects an over-capacity or concurrent duplicate batch without partial overwrite', async () => {
    const all = Array.from({ length: 31 }, (_, i) => alias('DB_' + i));
    await saveRegisteredDatabaseAliases(all, checkPresence);
    const full = await readDatabaseSettings();
    await expect(saveRegisteredDatabaseAliases([alias('TOO_MANY')], checkPresence)).rejects.toThrow(/limit/i);
    expect(await readDatabaseSettings()).toEqual(full);
  });
});
