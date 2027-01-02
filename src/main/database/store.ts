import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DatabaseConnectionProfile, DatabaseSettings, SsmsNativeReference } from '../../shared/database.js';
import { credentialOwner, sameDatabaseCredentialScope } from './profile-credential-scope.js';
import { sameRegisteredServerLoginIdentity } from './registered-server-preview.js';

const FILE_NAME = 'database-profiles.json';
const EMPTY_SETTINGS: DatabaseSettings = { connections: [] };
let settingsPath = '';
let mutationQueue: Promise<void> = Promise.resolve();

const cleanNativeLabel = (max: number) => z.string().min(1).max(max).refine(value =>
  value === value.trim() && !/[\x00-\x1f\x7f]/.test(value));
const nativeReferenceSchema = z.object({
  sourceRelativePath: z.string().min(1).max(512).refine(value => /^(?:Microsoft\/SQL Server Management Studio\/(?:RegSrvr(?:[1-9][0-9]{0,2})?\.xml|[0-9]{1,3}(?:\.[0-9]{1,3}){0,2}\/RegSrvr\.xml)|Microsoft\/Microsoft SQL Server\/[0-9]{1,3}(?:\.[0-9]{1,3}){0,2}\/Tools\/Shell\/RegSrvr\.xml)$/i.test(value.replace(/\\/g,'/'))),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  groupPath: z.array(cleanNativeLabel(1024)).min(1).max(64),
  name: cleanNativeLabel(1024),
  server: cleanNativeLabel(512),
  port: z.number().int().min(1).max(65535).optional(),
  instanceName: cleanNativeLabel(128).optional(),
  authentication: z.enum(['sql','windows']),
  username: cleanNativeLabel(256).nullable(),
  encrypt: z.boolean().optional(),
  trustServerCertificate: z.boolean().optional()
}).strict().refine(value => !(value.port !== undefined && value.instanceName) &&
  (value.authentication === 'sql' ? value.username !== null : value.username === null), 'Invalid native SSMS reference identity');

const authentication = z.discriminatedUnion('type', [
  z.object({ type: z.literal('sql'), user: z.string().trim().min(1).max(256) }).strict(),
  z.object({ type: z.literal('ntlm'), user: z.string().trim().min(1).max(256), domain: z.string().trim().min(1).max(256) }).strict(),
  z.object({type:z.literal('ssms'),user:cleanNativeLabel(256),reference:nativeReferenceSchema}).strict()
]);

const accessMode = z.enum(['read-only', 'full-access']);

const profileObjectSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/i),
  name: z.string().trim().min(1).max(120),
  provider: z.literal('sqlserver'),
  // Existing COS-ERP-DB profiles predate access modes. Missing persisted values migrate
  // conservatively to read-only at the single profile-store boundary.
  accessMode: accessMode.default('read-only'),
  server: z.string().trim().min(1).max(512),
  database: z.string().trim().min(1).max(256),
  port: z.number().int().min(1).max(65_535).optional(),
  instanceName: z.string().trim().min(1).max(128).optional(),
  encrypt: z.boolean(),
  trustServerCertificate: z.boolean(),
  authentication,
  credentialProfileId: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/i).optional()
}).strict();

const profileSchema = profileObjectSchema.refine(
  profile => !(profile.port !== undefined && profile.instanceName),
  'port and instanceName cannot both be set'
).superRefine((profile,ctx)=>{
  if (profile.authentication.type !== 'ssms') return;
  const ref = profile.authentication.reference;
  if (profile.accessMode !== 'read-only' || profile.credentialProfileId || profile.server !== ref.server ||
      profile.port !== ref.port || profile.instanceName !== ref.instanceName ||
      profile.authentication.user !== (ref.username ?? 'Windows') ||
      (ref.encrypt !== undefined && profile.encrypt !== ref.encrypt) ||
      (ref.trustServerCertificate !== undefined && profile.trustServerCertificate !== ref.trustServerCertificate)) {
    ctx.addIssue({code:'custom',message:'Native SSMS profile must preserve its read-only registration reference.'});
  }
});

const settingsSchema = z.object({
  connections: z.array(profileSchema).max(32).refine(
    rows => new Set(rows.map(row => row.id.toLowerCase())).size === rows.length,
    'Duplicate database connection id'
  ),
  defaultConnectionId: z.string().min(1).max(64).optional()
}).strict().superRefine((settings, ctx) => {
  for (const [index, profile] of settings.connections.entries()) {
    if (profile.credentialProfileId && !credentialOwner(profile, settings.connections)) {
      ctx.addIssue({ code: 'custom', path: ['connections', index, 'credentialProfileId'], message: 'Linked credential must reference a direct owner with identical endpoint/login/TLS and read-only access; detach dependent profiles before changing or deleting the owner.' });
    }
  }
  if (settings.defaultConnectionId && !settings.connections.some(row => row.id.toLowerCase() === settings.defaultConnectionId!.toLowerCase())) {
    ctx.addIssue({ code: 'custom', path: ['defaultConnectionId'], message: 'Default database connection must refer to a configured connection id' });
  }
});

const draftSchema = profileObjectSchema.omit({ id: true, provider: true }).extend({
  id: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/i).optional(),
  // Omission means "preserve the existing mode" for legacy callers and read-only for new profiles.
  accessMode: accessMode.optional(),
  credentialProfileId: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/i).nullable().optional(),
  makeDefault: z.boolean().optional()
}).strict().refine(profile => !(profile.port !== undefined && profile.instanceName), 'port and instanceName cannot both be set');

function assertInitialized(): string {
  if (!settingsPath) throw new Error('Database profile store is not initialized');
  return settingsPath;
}

export function initDatabaseStore(userDataDir: string): void {
  settingsPath = path.join(userDataDir, FILE_NAME);
}

async function readSettingsFromDisk(): Promise<DatabaseSettings> {
  const file = assertInitialized();
  try {
    return settingsSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...EMPTY_SETTINGS, connections: [] };
    throw new Error(`Database profile store could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function writeSettings(settings: DatabaseSettings): Promise<void> {
  const file = assertInitialized();
  const parsed = settingsSchema.parse(settings);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  await fs.rename(temp, file);
}

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const run = mutationQueue.then(operation);
  mutationQueue = run.then(() => undefined, () => undefined);
  return run;
}

export function readDatabaseSettings(): Promise<DatabaseSettings> {
  return readSettingsFromDisk();
}

function newProfileId(name: string, existing: readonly DatabaseConnectionProfile[]): string {
  const normalized = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const base = normalized.replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').slice(0, 48) || 'sqlserver';
  const occupied = new Set(existing.map(profile => profile.id.toLowerCase()));
  if (!occupied.has(base)) return base;
  for (let suffix = 2; suffix < 10_000; suffix++) {
    const candidate = `${base.slice(0, Math.max(1, 60 - String(suffix).length))}-${suffix}`;
    if (!occupied.has(candidate)) return candidate;
  }
  return `db-${randomUUID().slice(0, 8)}`;
}

export function saveDatabaseProfile(input: unknown): Promise<{ settings: DatabaseSettings; profileId: string }> {
  return enqueue(async () => {
    const draft = draftSchema.parse(input);
    const current = await readSettingsFromDisk();
    const existingIndex = draft.id
      ? current.connections.findIndex(profile => profile.id.toLowerCase() === draft.id!.toLowerCase())
      : -1;
    if (draft.id && existingIndex < 0) throw new Error('Database connection not found');
    if (current.connections.some((profile, index) => index !== existingIndex && profile.name.toLowerCase() === draft.name.toLowerCase())) {
      throw new Error('Database connection name is already in use');
    }
    const profileId = draft.id ?? newProfileId(draft.name, current.connections);
    const existing = existingIndex >= 0 ? current.connections[existingIndex] : undefined;
    if (existing?.authentication.type === 'ssms') {
      if (draft.authentication.type !== 'ssms' || JSON.stringify(draft.authentication) !== JSON.stringify(existing.authentication) ||
          draft.server !== existing.server || draft.database !== existing.database || draft.port !== existing.port ||
          draft.instanceName !== existing.instanceName || draft.encrypt !== existing.encrypt ||
          draft.trustServerCertificate !== existing.trustServerCertificate || draft.credentialProfileId != null ||
          (draft.accessMode !== undefined && draft.accessMode !== 'read-only')) {
        throw new Error('Native SSMS profiles are read-only references. Only the display name and default selection can change.');
      }
      const connections=[...current.connections];
      connections[existingIndex]={...existing,name:draft.name};
      const settings={connections,defaultConnectionId:draft.makeDefault||!current.defaultConnectionId?existing.id:current.defaultConnectionId};
      await writeSettings(settings);
      return {settings,profileId:existing.id};
    }
    if (draft.authentication.type === 'ssms') throw new Error('Create native SSMS profiles only through confirmed registration import.');
    if (draft.credentialProfileId && draft.credentialProfileId !== existing?.credentialProfileId) {
      throw new Error('Choose an existing credential through the confirmed Registered Servers import.');
    }
    const linkedId = draft.credentialProfileId === null ? undefined : existing?.credentialProfileId;
    if (linkedId && existing && draft.database !== existing.database) {
      throw new Error('Detach the credential reference or add another explicitly approved database through Registered Servers.');
    }
    const profile: DatabaseConnectionProfile = {
      id: profileId,
      name: draft.name,
      provider: 'sqlserver',
      accessMode: draft.accessMode ?? existing?.accessMode ?? 'read-only',
      server: draft.server,
      database: draft.database,
      ...(draft.port === undefined ? {} : { port: draft.port }),
      ...(draft.instanceName ? { instanceName: draft.instanceName } : {}),
      encrypt: draft.encrypt,
      trustServerCertificate: draft.trustServerCertificate,
      authentication: draft.authentication,
      ...(linkedId ? { credentialProfileId: linkedId } : {})
    };
    const connections = [...current.connections];
    if (existingIndex >= 0) connections[existingIndex] = profile;
    else connections.push(profile);
    const settings: DatabaseSettings = {
      connections,
      defaultConnectionId: draft.makeDefault || !current.defaultConnectionId ? profileId : current.defaultConnectionId
    };
    await writeSettings(settings);
    return { settings, profileId };
  });
}

export interface RegisteredDatabaseAliasDraft {
  name: string;
  database: string;
  credentialProfileId: string;
  /** Fresh checked metadata, not a secret; protects against owner changes before atomic commit. */
  expectedOwner: DatabaseConnectionProfile;
}

/** One metadata transaction for a user-confirmed set. Never opens a connection or copies credentials. */
export function saveRegisteredDatabaseAliases(
  inputs: readonly RegisteredDatabaseAliasDraft[],
  beforeCommit?: (owners: readonly DatabaseConnectionProfile[]) => Promise<void>
): Promise<{ settings: DatabaseSettings; profileIds: string[] }> {
  return enqueue(async () => {
    if (inputs.length < 1 || inputs.length > 32) throw new Error('Choose between 1 and 32 database profiles.');
    const current = await readSettingsFromDisk();
    if (current.connections.length + inputs.length > 32) throw new Error('Database connection limit (32) would be exceeded.');
    const connections = [...current.connections];
    const profileIds: string[] = [];
    const owners: DatabaseConnectionProfile[] = [];
    for (const input of inputs) {
      const owner = current.connections.find(row => row.id.toLowerCase() === input.credentialProfileId.toLowerCase());
      if (!owner || owner.credentialProfileId || input.expectedOwner.id.toLowerCase() !== owner.id.toLowerCase()
        || input.expectedOwner.credentialProfileId || input.expectedOwner.database !== owner.database ||
        !sameDatabaseCredentialScope(input.expectedOwner, owner)) {
        throw new Error('The selected direct credential owner has changed. Refresh the preview.');
      }
      const draft = profileSchema.parse({
        ...owner,
        id: 'db-alias-' + randomUUID().replace(/-/g, '').slice(0, 24),
        name: input.name,
        database: input.database,
        accessMode: 'read-only',
        credentialProfileId: owner.id
      });
      if (connections.some(row => row.name.toLowerCase() === draft.name.toLowerCase())) throw new Error('Database connection name is already in use.');
      if (connections.some(row => row.database.toLowerCase() === draft.database.toLowerCase() && sameDatabaseCredentialScope(row, draft))) {
        throw new Error('Database already configured for this endpoint and login; no profile was created.');
      }
      connections.push(draft);
      profileIds.push(draft.id);
      if (!owners.some(row => row.id === owner.id)) owners.push(owner);
    }
    const settings: DatabaseSettings = { connections, defaultConnectionId: current.defaultConnectionId ?? profileIds[0] };
    settingsSchema.parse(settings);
    if (!beforeCommit) throw new Error('Credential presence must be checked before importing linked profiles.');
    await beforeCommit(owners);
    await writeSettings(settings);
    return { settings, profileIds };
  });
}

export interface RegisteredDatabaseOwnerDraft {
  server: string;
  port?: number;
  instanceName?: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
  /** Explicit confirmation of certificate verification risk, not part of saved profile metadata. */
  confirmTrustServerCertificate?: boolean;
  authentication: { type: 'sql'; user: string };
  databases: readonly { name: string; database: string }[];
}

/** One confirmed server login and selected database set. The first real selected database
 * owns the secure credential; the rest reference it. There is no dummy/default DB profile.
 * Validate every row under the settings queue before storing a single credential. If the
 * metadata write fails, remove the new random credential slot; no existing owner is changed.
 */
export function saveRegisteredDatabaseOwnerAndAliases(
  input: RegisteredDatabaseOwnerDraft,
  storeOwnerCredential: (owner: DatabaseConnectionProfile) => Promise<void>,
  rollbackOwnerCredential: (ownerId: string) => Promise<void>
): Promise<{ settings: DatabaseSettings; profileIds: string[] }> {
  return enqueue(async () => {
    if (input.databases.length < 1 || input.databases.length > 32) throw new Error('Choose between 1 and 32 database profiles.');
    if (!storeOwnerCredential || !rollbackOwnerCredential) throw new Error('Secure credential save and rollback are required.');
    if (input.encrypt !== true || typeof input.trustServerCertificate !== 'boolean') throw new Error('New SQL server login requires encrypted transport.');
    if (input.trustServerCertificate && input.confirmTrustServerCertificate !== true) throw new Error('Confirm the certificate verification risk before trusting this server certificate.');
    const current = await readSettingsFromDisk();
    if (current.connections.length + input.databases.length > 32) throw new Error('Database connection limit (32) would be exceeded.');
    const connections = [...current.connections];
    const profileIds: string[] = [];
    let owner: DatabaseConnectionProfile | undefined;
    const newId = (prefix: string) => {
      let id: string;
      do { id = prefix + randomUUID().replace(/-/g, '').slice(0, 24); }
      while (connections.some(row => row.id === id));
      return id;
    };
    for (const selection of input.databases) {
      if (selection.database !== selection.database.trim() || selection.database.length > 128 || /[\x00-\x1f\x7f]/.test(selection.database)) {
        throw new Error('Choose the exact listed database name.');
      }
      const profile = profileSchema.parse({
        id: newId(owner ? 'db-alias-' : 'db-owner-'), name: selection.name, database: selection.database,
        provider: 'sqlserver', accessMode: 'read-only', server: input.server,
        ...(input.port === undefined ? {} : { port: input.port }), ...(input.instanceName === undefined ? {} : { instanceName: input.instanceName }),
        encrypt: input.encrypt, trustServerCertificate: input.trustServerCertificate,
        authentication: input.authentication, ...(owner ? { credentialProfileId: owner.id } : {})
      });
      if (profile.authentication.type !== 'sql') throw new Error('Only SQL login is supported in this import.');
      if (!owner && current.connections.some(row => !row.credentialProfileId && sameRegisteredServerLoginIdentity({
        server: profile.server, port: profile.port, instanceName: profile.instanceName, username: profile.authentication.user
      }, row))) {
        throw new Error('A direct credential owner already exists for this server and login. Select or configure that owner instead.');
      }
      if (connections.some(row => row.name.toLowerCase() === profile.name.toLowerCase())) throw new Error('Database connection name is already in use.');
      if (connections.some(row => row.database.toLowerCase() === profile.database.toLowerCase() && sameDatabaseCredentialScope(row, profile))) {
        throw new Error('Database already configured for this endpoint and login; no profile was created.');
      }
      owner ??= profile;
      connections.push(profile);
      profileIds.push(profile.id);
    }
    if (!owner) throw new Error('Choose a database before saving the login.');
    const settings = settingsSchema.parse({ connections, defaultConnectionId: current.defaultConnectionId ?? owner.id });
    try {
      await storeOwnerCredential(owner);
      await writeSettings(settings);
    } catch {
      // Credentials and metadata are separate local files. A fresh ID is never tied to an
      // existing profile. On failure attempt cleanup even if the credential writer failed mid-write.
      try { await rollbackOwnerCredential(owner.id); }
      catch { throw new Error('Could not save connections and could not clean up the new credential slot. No new profile is available; review secure storage before retrying.'); }
      throw new Error('Could not securely save the selected connections. No new profile was created.');
    }
    return { settings, profileIds };
  });
}

/** Persist confirmed native registration references only; no COS password slot
 * or alias is created. IPC must validate a fresh selected-source database list. */
export function saveRegisteredSsmsProfiles(
  reference: SsmsNativeReference,
  selections: readonly {name:string;database:string}[]
): Promise<{settings:DatabaseSettings;profileIds:string[]}> {
  return enqueue(async ()=>{
    const ref = nativeReferenceSchema.parse(reference);
    if (selections.length < 1 || selections.length > 32) throw new Error('Choose between 1 and 32 database profiles.');
    const current = await readSettingsFromDisk();
    if (current.connections.length + selections.length > 32) throw new Error('Database connection limit (32) would be exceeded.');
    const connections = [...current.connections];
    const profileIds:string[] = [];
    for (const selection of selections) {
      const database = cleanNativeLabel(128).parse(selection.database);
      const name = cleanNativeLabel(120).parse(selection.name);
      const endpoint = {server:ref.server,port:ref.port,instanceName:ref.instanceName,username:ref.username};
      if (connections.some(row => row.name.toLowerCase() === name.toLowerCase())) throw new Error('Database connection name is already in use.');
      if (connections.some(row => {
        if (row.database.toLowerCase() !== database.toLowerCase()) return false;
        if (ref.authentication === 'sql' && sameRegisteredServerLoginIdentity(endpoint,row)) return true;
        if (row.authentication.type !== 'ssms') return false;
        const prior = row.authentication.reference;
        return prior.authentication === ref.authentication && prior.username === ref.username &&
          prior.server.toLowerCase() === ref.server.toLowerCase() && prior.port === ref.port &&
          (prior.instanceName?.toLowerCase() ?? '') === (ref.instanceName?.toLowerCase() ?? '');
      })) throw new Error('Database already configured for this registration and login; no profile was created.');
      let id:string;
      do { id='db-ssms-'+randomUUID().replace(/-/g,'').slice(0,24); } while(connections.some(row=>row.id===id));
      const profile=profileSchema.parse({id,name,provider:'sqlserver',accessMode:'read-only',server:ref.server,database,
        ...(ref.port===undefined?{}:{port:ref.port}),...(ref.instanceName===undefined?{}:{instanceName:ref.instanceName}),
        encrypt:ref.encrypt??true,trustServerCertificate:ref.trustServerCertificate??false,
        authentication:{type:'ssms',user:ref.username??'Windows',reference:ref}});
      connections.push(profile);
      profileIds.push(profile.id);
    }
    const settings=settingsSchema.parse({connections,defaultConnectionId:current.defaultConnectionId??profileIds[0]});
    await writeSettings(settings);
    return {settings,profileIds};
  });
}

export function removeDatabaseProfile(id: string, beforeRemove?: () => Promise<void>): Promise<DatabaseSettings> {
  return enqueue(async () => {
    const current = await readSettingsFromDisk();
    if (!current.connections.some(profile => profile.id === id)) throw new Error('Database connection not found');
    if (current.connections.some(profile => profile.credentialProfileId?.toLowerCase() === id.toLowerCase())) {
      throw new Error('Detach or remove the linked database profiles before removing their credential owner.');
    }
    const connections = current.connections.filter(profile => profile.id !== id);
    const settings: DatabaseSettings = {
      connections,
      ...(current.defaultConnectionId === id
        ? (connections[0] ? { defaultConnectionId: connections[0].id } : {})
        : current.defaultConnectionId ? { defaultConnectionId: current.defaultConnectionId } : {})
    };
    if (beforeRemove) await beforeRemove();
    await writeSettings(settings);
    return settings;
  });
}

export function resetDatabaseStoreForTests(): void {
  settingsPath = '';
  mutationQueue = Promise.resolve();
}
