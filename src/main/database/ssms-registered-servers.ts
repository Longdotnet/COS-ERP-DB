// Read-only SSMS Registered Servers import. No password recovery or network use.
import { open, readdir, lstat, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import path from 'node:path';
import { SaxesParser, type SaxesTagNS } from 'saxes';

const REG = 'http://schemas.microsoft.com/sqlserver/RegisteredServers/2007/08';
const SMLIF = 'http://schemas.serviceml.org/smlif/2007/02';
const SML = 'http://schemas.serviceml.org/sml/2007/02';
const SFC = 'http://schemas.microsoft.com/sqlserver/sfc/serialization/2007/08';
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_RECORDS = 2_000;
const MAX_NODES = 120_000;
const MAX_DEPTH = 64;
const MAX_CONNECTION_TEXT = 32_768;
const MAX_FIELD = 1_024;
const MAX_LOCAL_FILES = 40;

export type RegisteredServerAuthentication = 'windows' | 'sql' | 'unsupported' | 'unknown';
export type RegisteredServerStatus = 'needs-credential' | 'unsupported' | 'missing-server' | 'duplicate' | 'conflict';

export interface RegisteredServerCandidate {
  id: string;
  name: string;
  groupPath: string[];
  server: string;
  instanceName?: string;
  port?: number;
  database: string | null;
  authentication: RegisteredServerAuthentication;
  username: string | null;
  encrypt?: boolean;
  trustServerCertificate?: boolean;
  status: RegisteredServerStatus;
  warnings: string[];
  /** Internal origin, populated only by automatic local-source discovery. Never renderer input. */
  nativeSource?: {sourceRelativePath:string;sourceSha256:string};
  /** Metadata intent only; the native broker must verify usable registration auth. */
  nativeCredentialHint?: 'saved'|'windows'|'missing'|'unknown';
}
export interface RegisteredServerSource {
  /** Relative version-specific SSMS metadata file, never an absolute local path. */
  name: string;
  modifiedAt: string;
}
export interface RegisteredServersPreview {
  sources?: RegisteredServerSource[];
  entries: RegisteredServerCandidate[];
  warnings: string[];
}
export interface SsmsRegisteredServerFile {
  path: string;
  name: string;
  sizeBytes: number;
  modifiedAt: string;
}

type RawRecord = {
  kind: 'group' | 'server';
  alias: string;
  parent: string;
  ancestor?: RawRecord;
  fields: Map<string, string>;
  conflict: boolean;
  connection: ConnectionMetadata;
};
export type SsmsServerEndpoint = { server: string; instanceName?: string; port?: number };
type ConnectionMetadata = {
  source?: string;
  database?: string;
  username?: string;
  authentication?: string;
  integrated?: boolean;
  encrypt?: boolean;
  trustServerCertificate?: boolean;
  ignoredSecret: boolean;
  conflict: boolean;
  unsupported: boolean;
};
type Frame = {
  uri: string;
  local: string;
  record?: RawRecord;
  property?: string;
  capture?: 'alias' | 'parent' | 'property';
  text?: string;
};

function fail(message: string): never {
  // Never include raw XML, connection strings, path contents or parser exceptions.
  throw new Error(message);
}
function clean(value: string | undefined, max = MAX_FIELD): string {
  if (!value) return '';
  const trimmed = value.trim();
  if (trimmed.length > max || /[\x00-\x1f\x7f]/.test(trimmed)) return '';
  return trimmed;
}
function decode(input: Uint8Array | string): string {
  if (typeof input === 'string') {
    if (Buffer.byteLength(input, 'utf8') > MAX_FILE_BYTES) fail('Registered Servers file is too large.');
    return input.replace(/^\uFEFF/, '');
  }
  if (input.byteLength > MAX_FILE_BYTES) fail('Registered Servers file is too large.');
  try {
    if ((input[0] === 0xff && input[1] === 0xfe) || (input[0] === 0x3c && input[1] === 0)) {
      return new TextDecoder('utf-16le', { fatal: true }).decode(input);
    }
    if ((input[0] === 0xfe && input[1] === 0xff) || (input[0] === 0 && input[1] === 0x3c)) {
      return new TextDecoder('utf-16be', { fatal: true }).decode(input);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(input);
  } catch {
    return fail('Registered Servers file uses an unsupported encoding.');
  }
}
function bool(value: string): boolean | undefined {
  if (/^(true|yes|1|sspi)$/i.test(value)) return true;
  if (/^(false|no|0)$/i.test(value)) return false;
  return undefined;
}

/** Allowlisted connection string keys only; secret values are skipped, never collected. */
function parseConnectionMetadata(source: string): ConnectionMetadata {
  const result: ConnectionMetadata = { ignoredSecret: false, conflict: false, unsupported: false };
  const seen = new Map<string, string>();
  const keys: Record<string, string> = {
    server: 'source', 'data source': 'source', address: 'source', addr: 'source', 'network address': 'source',
    database: 'database', 'initial catalog': 'database',
    uid: 'username', 'user id': 'username', 'user': 'username',
    'integrated security': 'integrated', trusted_connection: 'integrated', 'trusted connection': 'integrated',
    authentication: 'authentication', encrypt: 'encrypt', trustservercertificate: 'trustServerCertificate',
    'trust server certificate': 'trustServerCertificate'
  };
  let i = 0;
  while (i < source.length) {
    while (i < source.length && /[;\s]/.test(source[i]!)) i++;
    if (i >= source.length) break;
    const keyStart = i;
    while (i < source.length && source[i] !== '=' && source[i] !== ';') i++;
    if (source[i] !== '=') { result.conflict = true; break; }
    const rawKey = source.slice(keyStart, i).trim().toLowerCase();
    i++;
    while (i < source.length && /\s/.test(source[i]!)) i++;
    const key = Object.prototype.hasOwnProperty.call(keys, rawKey) ? keys[rawKey] : undefined;
    if (/^(password|pwd|access token|accesstoken|token|client secret|clientsecret)$/i.test(rawKey)) result.ignoredSecret = true;
    if (/^(access token|accesstoken|token|client secret|clientsecret)$/i.test(rawKey)) result.unsupported = true;
    // Unsupported connection settings must not silently be translated to a different endpoint.
    if (['attachdbfilename', 'attach db filename', 'failover partner', 'network library', 'network', 'user instance', 'hostnameincertificate', 'host name in certificate', 'servercertificate', 'server certificate'].includes(rawKey)) result.unsupported = true;
    let value = '';
    const quote = source[i];
    if (quote === '"' || quote === "'") {
      let closed = false;
      i++;
      while (i < source.length) {
        const char = source[i++]!;
        if (char === quote) {
          if (source[i] === quote) { i++; if (key) value += quote; }
          else { closed = true; break; }
        } else if (key) value += char;
      }
      if (!closed) { result.conflict = true; break; }
      while (i < source.length && /\s/.test(source[i]!)) i++;
      if (i < source.length && source[i] !== ';') { result.conflict = true; break; }
    } else {
      const start = i;
      while (i < source.length && source[i] !== ';') i++;
      if (key) value = source.slice(start, i).trim();
    }
    if (source[i] === ';') i++;
    if (!key) continue;
    if (value.length > MAX_FIELD || /[\x00-\x1f\x7f]/.test(value)) { result.conflict = true; continue; }
    // Never permit repeated conflicting aliases to decide the authentication or endpoint.
    if (seen.has(key) && seen.get(key) !== value) result.conflict = true;
    else seen.set(key, value);
  }
  for (const [key, value] of seen) {
    if (key === 'source' || key === 'database' || key === 'username' || key === 'authentication') result[key] = clean(value);
    else if (key === 'integrated' || key === 'encrypt' || key === 'trustServerCertificate') {
      const b = key === 'encrypt' && /^mandatory$/i.test(value) ? true
        : key === 'encrypt' && /^optional$/i.test(value) ? false : bool(value);
      if (b === undefined) result.unsupported = true;
      else result[key] = b;
    }
  }
  return result;
}

export function normalizeSsmsServerEndpoint(value: string): SsmsServerEndpoint | null {
  let input = clean(value, 256);
  if (!input) return null;
  if (/^tcp:/i.test(input)) input = input.slice(4);
  // No network protocols, connection string separators, file paths or pipe names.
  if (!input || /[;=/?#@\s]/.test(input)) return null;
  let port: number | undefined;
  const comma = input.lastIndexOf(',');
  if (comma !== -1) {
    const suffix = input.slice(comma + 1);
    if (!/^\d{1,5}$/.test(suffix)) return null;
    port = Number(suffix);
    if (port < 1 || port > 65535) return null;
    input = input.slice(0, comma);
  }
  let instanceName: string | undefined;
  const slash = input.indexOf('\\');
  if (slash !== -1) {
    instanceName = input.slice(slash + 1);
    if (!/^[\w$-]{1,128}$/.test(instanceName) || port !== undefined) return null;
    input = input.slice(0, slash);
  }
  if (input.startsWith('[') && input.endsWith(']')) input = input.slice(1, -1);
  const local = /^(?:\.|\(local\)|localhost)$/i.test(input);
  if (!local && !isIP(input) && !/^(?=.{1,253}$)[a-z0-9_][a-z0-9_.-]*$/i.test(input)) return null;
  return { server: input, ...(instanceName ? { instanceName } : {}), ...(port === undefined ? {} : { port }) };
}
export function ssmsServerEndpointKey(value: SsmsServerEndpoint): string {
  return JSON.stringify([value.server.toLowerCase(), value.instanceName?.toLowerCase() ?? null, value.port ?? null]);
}

function auth(record: RawRecord, meta: ConnectionMetadata): RegisteredServerAuthentication {
  // SMO's numeric AuthenticationType is only meaningful when the connection
  // string doesn't establish the mechanism. Do not translate undocumented enums.
  const fallback = (!meta.authentication && meta.integrated === undefined && !meta.username) ? record.fields.get('AuthenticationType') : undefined;
  const explicit = clean(meta.authentication || fallback).toLowerCase().replace(/[\s_-]+/g, '');
  if (explicit && !['sqlpassword', 'sqlserverauthentication', 'sqlauthentication', 'sqlserver', 'windowsauthentication', 'windows', 'integrated'].includes(explicit)) {
    // Do not guess undocumented enum values or Entra/OAuth methods.
    return 'unsupported';
  }
  const sqlExplicit = ['sqlpassword','sqlserverauthentication','sqlauthentication','sqlserver'].includes(explicit);
  const winExplicit = ['windowsauthentication','windows','integrated'].includes(explicit);
  if ((meta.integrated === true && (sqlExplicit || meta.username)) || (meta.integrated === false && winExplicit)) return 'unknown';
  if (meta.integrated === true || winExplicit) return 'windows';
  if (meta.integrated === false || sqlExplicit || meta.username) return 'sql';
  return 'unknown';
}

function setField(record: RawRecord, property: string, value: string): void {
  if (property === 'ConnectionStringWithEncryptedPassword' || property === 'ConnectionString') {
    const next = parseConnectionMetadata(value);
    if (record.fields.has('connection-marker')) record.conflict = true;
    else { record.fields.set('connection-marker', '1'); record.connection = next; }
    return;
  }
  const safe = clean(value);
  if (!safe && value.trim()) { record.conflict = true; return; }
  if (record.fields.has(property) && record.fields.get(property) !== safe) record.conflict = true;
  else record.fields.set(property, safe);
}

const scalarProperties = new Set(['Name','ServerName','ServerType','ConnectionStringWithEncryptedPassword','ConnectionString','AuthenticationType','CredentialPersistenceType','UserName','Login','DatabaseName','InitialCatalog']);
function readRecords(xml: string): RawRecord[] {
  if (!xml.trim()) fail('Registered Servers file is empty.');
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) fail('DOCTYPE and XML entities are not supported.');
  const parser = new SaxesParser({ xmlns: true });
  const stack: Frame[] = [], records: RawRecord[] = [];
  let nodes = 0, currentAlias = '', rootSeen = false, supportedVersion = true;
  let currentDocumentDepth = -1;
  const append = (value: string) => {
    const frame = stack.at(-1);
    if (!frame?.capture) return;
    const max = frame.property?.startsWith('ConnectionString') ? MAX_CONNECTION_TEXT : MAX_FIELD;
    if ((frame.text?.length ?? 0) + value.length > max) fail('Registered Servers field exceeds the safe limit.');
    frame.text = (frame.text ?? '') + value;
  };
  parser.on('doctype', () => fail('DOCTYPE and XML entities are not supported.'));
  parser.on('error', () => fail('Invalid Registered Servers XML.'));
  parser.on('opentag', (tag: SaxesTagNS) => {
    const parent = stack.at(-1);
    if (++nodes > MAX_NODES || stack.length >= MAX_DEPTH) fail('Registered Servers XML structure exceeds the safe limit.');
    const frame: Frame = { uri: tag.uri, local: tag.local };
    if (!rootSeen) {
      rootSeen = true;
      const hasModel = tag.uri === SMLIF && tag.local === 'model';
      if (!hasModel && !(tag.uri === REG && (tag.local === 'RegisteredServersStore' || tag.local === 'ServerGroup' || tag.local === 'RegisteredServer'))) fail('Unrecognized Registered Servers XML format.');
    }
    if (tag.uri === SFC && tag.local === 'version') {
      const attr = Object.values(tag.attributes).find(a => a.local === 'DomainVersion');
      if (attr && attr.value !== '1') supportedVersion = false;
    }
    if (tag.uri === SMLIF && tag.local === 'document') {
      currentAlias = ''; currentDocumentDepth = stack.length;
    }
    if (tag.uri === SMLIF && tag.local === 'alias' && parent?.uri === SMLIF && parent.local === 'aliases') {
      frame.capture = 'alias';
    } else if (tag.uri === REG && (tag.local === 'RegisteredServer' || tag.local === 'ServerGroup')) {
      if (records.length >= MAX_RECORDS) fail('Registered Servers file has too many groups or entries.');
      const ancestor = [...stack].reverse().find(item => item.record)?.record;
      frame.record = { kind: tag.local === 'ServerGroup' ? 'group' : 'server', alias: currentAlias, parent: '', ...(ancestor ? { ancestor } : {}), fields: new Map(), conflict: false, connection: { ignoredSecret: false, conflict: false, unsupported: false } };
      records.push(frame.record);
    } else if (tag.uri === REG && parent?.uri === REG && parent.record && scalarProperties.has(tag.local)) {
      frame.capture = 'property'; frame.property = tag.local;
    } else if (tag.uri === SML && tag.local === 'Uri' && parent?.uri === SFC && parent.local === 'Reference' && stack.at(-2)?.uri === REG && stack.at(-2)?.local === 'Parent') {
      frame.capture = 'parent';
    }
    if (parent?.capture && frame.capture !== 'parent') fail('Invalid nested Registered Servers property.');
    stack.push(frame);
  });
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    const frame = stack.pop()!;
    const owner = [...stack].reverse().find(item => item.record)?.record;
    if (frame.capture === 'alias') currentAlias = clean(frame.text);
    else if (frame.capture === 'parent' && owner) {
      const value = clean(frame.text);
      if (owner.parent && owner.parent !== value) owner.conflict = true;
      else owner.parent = value;
    } else if (frame.capture === 'property' && owner && frame.property) setField(owner, frame.property, frame.text ?? '');
    // No XML property values are retained outside allowlisted metadata.
    if (frame.uri === SMLIF && frame.local === 'document' && currentDocumentDepth === stack.length) { currentAlias = ''; currentDocumentDepth = -1; }
  });
  try {
    for (let offset = 0; offset < xml.length; offset += 64 * 1024) parser.write(xml.slice(offset, offset + 64 * 1024));
    parser.close();
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (/^(DOCTYPE|Registered Servers|Unrecognized|Invalid nested|Invalid Registered Servers)/.test(message)) throw error;
    fail('Invalid Registered Servers XML.');
  }
  if (!rootSeen || !supportedVersion) fail('Unsupported Registered Servers format version.');
  return records;
}

function groupPath(record: RawRecord, aliases: Map<string, RawRecord>, duplicateAliases: Set<string>): { groups: string[]; unsupported: boolean; unresolved: boolean; incomplete: boolean } {
  const groups: string[] = [], visited = new Set<RawRecord>();
  let current = record;
  let unsupported = false, unresolved = false, incomplete = false;
  for (let count = 0; count < MAX_DEPTH; count++) {
    if (visited.has(current)) { unresolved = true; break; }
    visited.add(current);
    if (current.conflict || (current.alias && duplicateAliases.has(current.alias))) unresolved = true;
    const type = current.fields.get('ServerType');
    if (type && type.toLowerCase() !== 'databaseengine') unsupported = true;
    const name = current.fields.get('Name');
    if (current.kind === 'group' && name) {
      if (/^(CentralManagementServerGroup|AnalysisServicesServerGroup|IntegrationServicesServerGroup|ReportingServicesServerGroup|SqlServerCompactEditionServerGroup)$/i.test(name)) unsupported = true;
      // Preserve actual group names; built-in root is still a useful import context.
      groups.unshift(name);
    }
    if (current.parent && duplicateAliases.has(current.parent)) { unresolved = true; break; }
    const next = current.parent ? aliases.get(current.parent) : current.ancestor;
    if (!next) {
      if (current.parent && current.parent !== '/RegisteredServersStore') {
        // An export of a single server or subtree may omit its ancestors.
        // Preserve only group components of the SMO reference, not arbitrary text.
        incomplete = true;
        const parts = current.parent.split('/');
        const parents: string[] = [];
        for (let i = 0; i + 1 < parts.length; i++) if (parts[i] === 'ServerGroup' && clean(parts[i + 1])) {
          const group = clean(parts[++i]);
          if (/^(CentralManagementServerGroup|AnalysisServicesServerGroup|IntegrationServicesServerGroup|ReportingServicesServerGroup|SqlServerCompactEditionServerGroup)$/i.test(group)) unsupported = true;
          parents.push(group);
        }
        groups.unshift(...parents);
      }
      break;
    }
    current = next;
    if (count === MAX_DEPTH - 1) unresolved = true;
  }
  return { groups, unsupported, unresolved, incomplete };
}

/**
 * Parse only server registration metadata from a deliberate local export/selection.
 * This does not authorize any endpoint/database and never opens a SQL connection.
 */
export function parseSsmsRegisteredServers(input: Uint8Array | string): RegisteredServersPreview {
  const records = readRecords(decode(input));
  const aliases = new Map<string, RawRecord>(), duplicateAliases = new Set<string>();
  for (const record of records) if (record.alias) {
    if (aliases.has(record.alias)) duplicateAliases.add(record.alias);
    else aliases.set(record.alias, record);
  }
  const warnings: string[] = [], entries: RegisteredServerCandidate[] = [], seen = new Set<string>();
  for (const record of records.filter(record => record.kind === 'server')) {
    const meta = record.connection;
    const tree = groupPath(record, aliases, duplicateAliases);
    const name = clean(record.fields.get('Name')) || 'Registered server #' + (entries.length + 1);
    const declared = clean(record.fields.get('ServerName'), 256);
    const source = meta.source || declared;
    const parsed = normalizeSsmsServerEndpoint(source), declaredEndpoint = declared ? normalizeSsmsServerEndpoint(declared) : parsed;
    const fieldDatabase = clean(record.fields.get('InitialCatalog') || record.fields.get('DatabaseName'));
    const fieldUsername = clean(record.fields.get('UserName') || record.fields.get('Login'));
    const database = meta.database || fieldDatabase || null;
    const username = meta.username || fieldUsername || null;
    if (!meta.username && fieldUsername) meta.username = fieldUsername;
    const authentication = auth(record, meta);
    const itemWarnings: string[] = [];
    let status: RegisteredServerStatus = 'needs-credential';
    if (tree.unresolved) itemWarnings.push('Group hierarchy is ambiguous.');
    if (tree.incomplete) itemWarnings.push('Some parent groups were not included in the selected export.');
    if (meta.ignoredSecret) itemWarnings.push('Saved SSMS password/token was ignored. It is never imported.');
    if (!database) itemWarnings.push('No database specified; select an explicitly authorized database before import.');
    if (record.conflict || meta.conflict || tree.unresolved || (database && fieldDatabase && database !== fieldDatabase) ||
        (username && fieldUsername && username !== fieldUsername) ||
        (parsed && declaredEndpoint && ssmsServerEndpointKey(parsed) !== ssmsServerEndpointKey(declaredEndpoint)) ||
        (declared && !declaredEndpoint)) {
      status = 'conflict'; itemWarnings.push('Conflicting or ambiguous registration metadata; review manually.');
    } else if (!parsed) {
      status = 'missing-server'; itemWarnings.push('Server endpoint is missing or not supported.');
    } else if (tree.unsupported || meta.unsupported || authentication === 'unsupported' || authentication === 'unknown' || authentication === 'windows') {
      status = 'unsupported';
      itemWarnings.push(authentication === 'windows'
        ? 'Direct COS connections do not support Windows integrated authentication; a native local SSMS registration may be used when available.'
        : 'Registration type or authentication is unsupported or unknown.');
    } else {
      if (!username) itemWarnings.push('SQL login was not exported. Enter the identity using COS connection settings.');
      else itemWarnings.push('Use the exact saved local SSMS registration when available, or an existing compatible COS credential or explicit login.');
      const key = JSON.stringify([ssmsServerEndpointKey(parsed), authentication, username, database, meta.encrypt ?? null, meta.trustServerCertificate ?? null]);
      if (seen.has(key)) { status = 'duplicate'; itemWarnings.push('Duplicate endpoint, identity and database; keep one entry.'); }
      else seen.add(key);
    }
    const nativeEligible = !!parsed && !tree.unsupported && !tree.unresolved && !tree.incomplete && !meta.unsupported &&
      tree.groups[0] === 'DatabaseEngineServerGroup' && (status === 'needs-credential' || (status === 'unsupported' && authentication === 'windows'));
    const persistence = record.fields.get('CredentialPersistenceType')?.toLowerCase();
    const nativeCredentialHint = nativeEligible ? (authentication === 'windows' ? 'windows' :
      persistence === '2' || persistence === 'persistloginnameandpassword' ? 'saved' :
      persistence === '0' || persistence === '1' || persistence === 'none' || persistence === 'persistloginname' ? 'missing' : 'unknown') : undefined;
    entries.push({
      id: 'ssms-row-' + (entries.length + 1), name, groupPath: tree.groups,
      server: parsed?.server ?? '', ...(parsed?.instanceName ? { instanceName: parsed.instanceName } : {}),
      ...(parsed?.port === undefined ? {} : { port: parsed.port }), database, authentication,
      username: authentication === 'sql' ? username : null,
      ...(meta.encrypt === undefined ? {} : { encrypt: meta.encrypt }),
      ...(meta.trustServerCertificate === undefined ? {} : { trustServerCertificate: meta.trustServerCertificate }),
      status, warnings: itemWarnings, ...(nativeCredentialHint ? {nativeCredentialHint} : {})
    });
  }
  if (!entries.length) warnings.push('No registered server entries were found.');
  warnings.push('Preview only. Server/database permissions have not been verified; no connection or import was performed.');
  return { entries, warnings };
}

/** Local explicit file selection only. Never read recursively or follow a symlink. */
export async function readSsmsRegisteredServerFile(filePath: string, localSourceRelativePath?:string): Promise<RegisteredServersPreview> {
  if (!path.isAbsolute(filePath) || /^[\\/]{2}/.test(filePath) || !/\.(?:regsrvr|xml)$/i.test(filePath)) fail('Select a local Registered Servers file (.regsrvr or RegSrvr.xml).');
  if (/\.xml$/i.test(filePath) && !/^RegSrvr(?:[1-9][0-9]{0,2})?\.xml$/i.test(path.basename(filePath))) fail('Only RegSrvr.xml or a versioned RegSrvr registration file is supported.');
  const info = await lstat(filePath);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_FILE_BYTES) fail('Registered Servers file is unsafe or too large.');
  const file = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) fail('Registered Servers file is unsafe or too large.');
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const result = await file.read(buffer, offset, buffer.length - offset, null);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    if (offset > MAX_FILE_BYTES) fail('Registered Servers file is too large.');
    try {
      const bytes=buffer.subarray(0,offset);
      const preview=parseSsmsRegisteredServers(bytes);
      if (localSourceRelativePath) {
        const nativeSource={sourceRelativePath:localSourceRelativePath,sourceSha256:createHash('sha256').update(bytes).digest('hex')};
        for (const row of preview.entries) if(row.nativeCredentialHint) row.nativeSource=nativeSource;
      } else for(const row of preview.entries) delete row.nativeCredentialHint;
      return preview;
    }
    finally { buffer.fill(0); }
  } finally { await file.close(); }
}

/** Discover file metadata on the current Windows PC only, without reading registration contents. */
export async function discoverSsmsRegisteredServerFiles(appDataDir: string): Promise<SsmsRegisteredServerFile[]> {
  if (process.platform !== 'win32' || !path.isAbsolute(appDataDir) || /^[\\/]{2}/.test(appDataDir)) return [];
  const roots = [
    { base: path.join(appDataDir, 'Microsoft', 'SQL Server Management Studio'), suffix: ['RegSrvr.xml'] },
    { base: path.join(appDataDir, 'Microsoft', 'Microsoft SQL Server'), suffix: ['Tools','Shell','RegSrvr.xml'] }
  ];
  const result: SsmsRegisteredServerFile[] = [];
  for (const { base, suffix } of roots) {
    try {
      const rootInfo = await lstat(base);
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) continue;
      const canonicalBase = await realpath(base);
      const children = await readdir(base, { withFileTypes: true });
      // Microsoft's SMO uses direct RegSrvr.xml / RegSrvr17.xml files.
      // A newer store supersedes older migration copies in this same directory.
      if (suffix.length === 1) {
        const direct = children.filter(entry => /^RegSrvr(?:[1-9][0-9]{0,2})?\.xml$/i.test(entry.name))
          .sort((a,b) => Number(b.name.match(/\d+/)?.[0] ?? 0) - Number(a.name.match(/\d+/)?.[0] ?? 0));
        if (direct.length) {
          const candidate = path.join(base, direct[0]!.name);
          try {
            const info = await lstat(candidate);
            const canonicalPath = await realpath(candidate);
            const relative = path.relative(canonicalBase, canonicalPath);
            if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
                !info.isFile() || info.isSymbolicLink() || info.size > MAX_FILE_BYTES) return [];
            return [{ path: candidate, name: path.basename(candidate), sizeBytes: info.size, modifiedAt: info.mtime.toISOString() }];
          } catch { return []; }
        }
      }
      const dirs = children.filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && /^\d{1,3}(?:\.\d{1,3}){0,2}$/.test(entry.name)).slice(0, MAX_LOCAL_FILES);
      for (const dir of dirs) {
        if (result.length >= MAX_LOCAL_FILES) break;
        const candidate = path.join(base, dir.name, ...suffix);
        try {
          const info = await lstat(candidate);
          const canonicalPath = await realpath(candidate);
          const relative = path.relative(canonicalBase, canonicalPath);
          if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
          if (info.isFile() && !info.isSymbolicLink() && info.size <= MAX_FILE_BYTES) result.push({ path: candidate, name: path.basename(candidate), sizeBytes: info.size, modifiedAt: info.mtime.toISOString() });
        } catch { /* an SSMS version may not have registrations */ }
      }
    } catch { /* SSMS may be absent */ }
  }
  return result.sort((a,b) => b.modifiedAt.localeCompare(a.modifiedAt));
}


/** Merge only identical named registrations; block changed definitions rather than
 * selecting an arbitrary SSMS version. Preserve distinct groups and aliases. */
export function mergeLocalSsmsPreviews(input: readonly { source: RegisteredServerSource; preview: RegisteredServersPreview }[]): RegisteredServersPreview {
  const sources = input.map(item => item.source);
  const warnings = new Set<string>();
  const entries: RegisteredServerCandidate[] = [];
  const names = new Map<string, Map<string, RegisteredServerCandidate>>();
  let count = 0;
  for (const { preview } of input) {
    if ((count += preview.entries.length) > MAX_RECORDS) {
      return { entries: [], sources, warnings: ['Too many local registrations; choose a specific SSMS export manually.'] };
    }
    preview.warnings.forEach(warning => warnings.add(warning));
    for (const row of preview.entries) {
      const registration = JSON.stringify([row.groupPath.map(group => group.toLowerCase()), row.name.toLowerCase()]);
      const identity = JSON.stringify([ssmsServerEndpointKey(row), row.authentication, row.username, row.database,
        row.encrypt ?? null, row.trustServerCertificate ?? null,
        row.status === 'duplicate' ? 'needs-credential' : row.status]);
      const alternatives = names.get(registration) ?? new Map<string, RegisteredServerCandidate>();
      names.set(registration, alternatives);
      const identical = alternatives.get(identity);
      if (identical) {
        identical.warnings = [...new Set([...identical.warnings, ...row.warnings])];
        // Matching visible metadata does not prove identical saved credentials in multiple stores.
        delete identical.nativeSource;
        delete identical.nativeCredentialHint;
        continue;
      }
      const candidate = { ...row, id: 'ssms-row-' + (entries.length + 1), warnings: [...row.warnings] };
      alternatives.set(identity, candidate);
      entries.push(candidate);
    }
  }
  for (const alternatives of names.values()) if (alternatives.size > 1) {
    warnings.add('Different versions contain conflicting definitions of a named registration. Review these rows manually.');
    for (const row of alternatives.values()) {
      row.status = 'conflict';
      delete row.nativeSource;
      delete row.nativeCredentialHint;
      row.warnings.push('Conflicting local registration definitions; choose a specific SSMS export manually.');
    }
  }
  return { entries, sources, warnings: [...warnings] };
}

/** One-click discovery + metadata preview; never connect, import, or decrypt SSMS passwords. */
export async function readLocalSsmsRegisteredServers(appDataDir: string): Promise<RegisteredServersPreview> {
  const files = await discoverSsmsRegisteredServerFiles(appDataDir);
  if (!files.length) return { entries: [], sources: [], warnings: [
    'No supported local SSMS Registered Servers file found. Choose an exported file manually.'
  ] };
  const sources = files.map(file => ({ name: path.relative(appDataDir, file.path), modifiedAt: file.modifiedAt }));
  // Bound the aggregate work too; never silently truncate a version or registration list.
  if (files.length >= MAX_LOCAL_FILES || files.reduce((sum, file) => sum + file.sizeBytes, 0) > 16 * 1024 * 1024) {
    return { entries: [], sources, warnings: ['Too many local SSMS files; choose a specific SSMS export manually.'] };
  }
  const previews: { source: RegisteredServerSource; preview: RegisteredServersPreview }[] = [];
  for (let index = 0; index < files.length; index++) {
    try {
      const file = files[index]!;
      // Recheck the discovered file still resolves within the local app data directory.
      const relative = path.relative(await realpath(appDataDir), await realpath(file.path));
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
        throw new Error('Unsafe registration path.');
      }
      previews.push({ source: sources[index]!, preview: await readSsmsRegisteredServerFile(file.path,sources[index]!.name) });
    } catch {
      // Avoid a misleading partial list if another installed version could conflict.
      return { entries: [], sources, warnings: [
        'A local SSMS registration file is invalid or inaccessible. Choose a specific SSMS export manually.'
      ] };
    }
  }
  return mergeLocalSsmsPreviews(previews);
}
