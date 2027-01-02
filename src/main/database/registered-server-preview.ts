import type { DatabaseConnectionProfile } from '../../shared/database.js';
import {
  normalizeSsmsServerEndpoint, ssmsServerEndpointKey,
  type RegisteredServerCandidate, type RegisteredServersPreview, type SsmsServerEndpoint
} from './ssms-registered-servers.js';

export type RegisteredServerImportDecision = 'existing-profile' | 'reuse-credential' | 'needs-credential' | 'needs-database' | 'skipped' | 'conflict';
export interface RegisteredServerImportRow extends RegisteredServerCandidate {
  decision: RegisteredServerImportDecision;
  matchingProfileId?: string;
  /** Unique display name proposed for a new COS profile; show in preview before confirmation. */
  suggestedName?: string;
  /** Existing COS identities with a confirmed stored-credential marker, never passwords. */
  credentialProfileIds: string[];
  /** Metadata-only profile candidates, including identities whose stored secret is unknown. */
  identityProfileIds: string[];
}
export interface RegisteredServerImportGroup {
  server: string;
  instanceName?: string;
  port?: number;
  authentication: RegisteredServerCandidate['authentication'];
  username: string | null;
  encrypt?: boolean;
  trustServerCertificate?: boolean;
  entryIds: string[];
  /** Names provided by the registration file, not a verified server inventory. */
  requestedDatabases: string[];
  /** Existing configured COS database names, not a permission proof or auto-selection. */
  configuredDatabases: string[];
}
export interface RegisteredServerImportPreview {
  entries: RegisteredServerImportRow[];
  groups: RegisteredServerImportGroup[];
  warnings: string[];
  sources?: RegisteredServersPreview['sources'];
}

function profileEndpoint(profile: DatabaseConnectionProfile): SsmsServerEndpoint | null {
  const normalized = normalizeSsmsServerEndpoint(profile.server);
  if (!normalized) return null;
  if (normalized.port !== undefined && profile.port !== undefined && normalized.port !== profile.port) return null;
  if (normalized.instanceName && profile.instanceName && normalized.instanceName.toLowerCase() !== profile.instanceName.toLowerCase()) return null;
  const instanceName = normalized.instanceName ?? profile.instanceName;
  const port = normalized.port ?? profile.port;
  if (instanceName && port !== undefined) return null;
  return { server: normalized.server, ...(port === undefined ? {} : { port }), ...(instanceName ? { instanceName } : {}) };
}
function directCredentialOwner(profile: DatabaseConnectionProfile): boolean {
  // A database alias is not a credential store. Only a direct owner may be
  // selected as the reference; never offer alias-of-alias or a chained resolver.
  return profile.authentication.type !== 'ssms' && !('credentialProfileId' in profile && profile.credentialProfileId);
}
function securityConflict(candidate: RegisteredServerCandidate, profile: DatabaseConnectionProfile): boolean {
  return (candidate.encrypt !== undefined && candidate.encrypt !== profile.encrypt) ||
    (candidate.trustServerCertificate !== undefined && candidate.trustServerCertificate !== profile.trustServerCertificate);
}
function candidateKey(candidate: RegisteredServerCandidate) {
  // Never equate aliases/default port to explicit port, and never fold SQL login or database case.
  return JSON.stringify([ssmsServerEndpointKey(candidate), candidate.authentication, candidate.username]);
}
function databaseKey(candidate: RegisteredServerCandidate): string {
  return JSON.stringify([candidateKey(candidate), candidate.database]);
}

/**
 * Build a preview from non-secret profile metadata and an optional pre-existing
 * passwordStored flag map. This neither retrieves credentials nor proves that
 * the SQL login can access a database. A caller must revalidate selected rows,
 * allow-listed database scopes and credential linkage before saving.
 */
export function matchRegisteredServerPreview(
  parsed: RegisteredServersPreview,
  profiles: readonly DatabaseConnectionProfile[],
  passwordStored: Readonly<Record<string, boolean>> = {}
): RegisteredServerImportPreview {
  const endpoints = profiles.map(profile => ({ profile, endpoint: profileEndpoint(profile) }));
  const groups = new Map<string, RegisteredServerImportGroup>();
  const conflictKeys = new Set<string>();
  const securityByTarget = new Map<string, { encrypt?: boolean; trustServerCertificate?: boolean }>();
  const caseSensitiveTargets = new Map<string, Set<string>>();
  const reservedNames = new Set(profiles.map(profile => profile.name.toLowerCase()));
  function reserveName(candidate: RegisteredServerCandidate): string {
    const trimName = (value: string, max: number) => value.trim().slice(0,max).trim() || 'Registered server';
    const base = trimName(candidate.name, 120);
    let name = base;
    if (reservedNames.has(name.toLowerCase()) && candidate.database) {
      const ending = ' · ' + trimName(candidate.database, 60);
      name = trimName(base,120-ending.length) + ending;
    }
    const prefix = name;
    for (let n = 2; reservedNames.has(name.toLowerCase()); n++) {
      const suffix = ' (' + n + ')';
      name = trimName(prefix,120-suffix.length) + suffix;
    }
    reservedNames.add(name.toLowerCase());
    return name;
  }
  for (const candidate of parsed.entries) {
    if (candidate.status !== 'needs-credential' || !candidate.server || !candidate.database || candidate.authentication !== 'sql') continue;
    const key = databaseKey(candidate);
    if (candidate.username) {
      const caseKey = JSON.stringify([candidateKey(candidate),candidate.database.toLowerCase()]);
      const variants = caseSensitiveTargets.get(caseKey) ?? new Set<string>();
      variants.add(candidate.database); caseSensitiveTargets.set(caseKey, variants);
    }
    const prior = securityByTarget.get(key);
    if (prior && ((prior.encrypt !== undefined && candidate.encrypt !== undefined && prior.encrypt !== candidate.encrypt) ||
        (prior.trustServerCertificate !== undefined && candidate.trustServerCertificate !== undefined && prior.trustServerCertificate !== candidate.trustServerCertificate))) {
      conflictKeys.add(key);
    }
    securityByTarget.set(key, {
      encrypt: candidate.encrypt ?? prior?.encrypt,
      trustServerCertificate: candidate.trustServerCertificate ?? prior?.trustServerCertificate
    });
  }

  const targetSeen = new Set<string>();
  const entries = parsed.entries.map((candidate): RegisteredServerImportRow => {
    const warnings = [...candidate.warnings];
    const sameIdentity = candidate.server && candidate.authentication === 'sql' && candidate.username
      ? endpoints.filter(item => item.endpoint && ssmsServerEndpointKey(item.endpoint) === ssmsServerEndpointKey(candidate)
        && item.profile.authentication.type === 'sql' && item.profile.authentication.user === candidate.username).map(item => item.profile)
      : [];
    const identityProfileIds = sameIdentity.map(profile => profile.id);
    const storedIdentities = sameIdentity.filter(profile => directCredentialOwner(profile) && passwordStored[profile.id] === true);
    const credentialProfileIds = storedIdentities.filter(profile => !securityConflict(candidate, profile)).map(profile => profile.id);
    const row = { ...candidate, warnings, identityProfileIds, credentialProfileIds };
    if (candidate.server) {
      // Unknown/missing identities must remain separate, never be grouped for implicit credential reuse.
      const key = candidate.username && candidate.authentication === 'sql'
        ? JSON.stringify([candidateKey(candidate), candidate.encrypt ?? null, candidate.trustServerCertificate ?? null]) : candidate.id;
      let group = groups.get(key);
      if (!group) {
        group = { server:candidate.server, ...(candidate.instanceName ? {instanceName:candidate.instanceName} : {}),
          ...(candidate.port === undefined ? {} : {port:candidate.port}), authentication:candidate.authentication,
          username:candidate.username,
          ...(candidate.encrypt === undefined ? {} : {encrypt:candidate.encrypt}),
          ...(candidate.trustServerCertificate === undefined ? {} : {trustServerCertificate:candidate.trustServerCertificate}), entryIds:[], requestedDatabases:[], configuredDatabases:[] };
        groups.set(key, group);
      }
      group.entryIds.push(candidate.id);
      if (candidate.database && !group.requestedDatabases.includes(candidate.database)) group.requestedDatabases.push(candidate.database);
      for (const profile of sameIdentity) if (!group.configuredDatabases.includes(profile.database)) group.configuredDatabases.push(profile.database);
    }
    if (candidate.status === 'conflict' || conflictKeys.has(databaseKey(candidate))) {
      warnings.push('Conflicting registration security or identity metadata; no automatic import is available.');
      return { ...row, credentialProfileIds:[], decision:'conflict' };
    }
    if (candidate.status !== 'needs-credential' || candidate.authentication !== 'sql') return { ...row, credentialProfileIds:[], decision:'skipped' };
    if (!candidate.database) {
      if (!credentialProfileIds.length) {
        warnings.push('Configure an exact COS SQL credential before requesting the accessible database list.');
        return { ...row, decision:'needs-credential' };
      }
      warnings.push('Choose a compatible stored COS credential to list accessible databases. Listing requires an explicit action; no connection has been opened yet.');
      return { ...row, decision:'needs-database' };
    }
    if (candidate.username) {
      const variants = caseSensitiveTargets.get(JSON.stringify([candidateKey(candidate),candidate.database.toLowerCase()]));
      if ((variants?.size ?? 0) > 1) {
        warnings.push('Two registrations use database names differing only by case. Do not merge; configure explicitly.');
        return { ...row, credentialProfileIds:[], decision:'conflict' };
      }
    }
    if (candidate.username) {
      const key = databaseKey(candidate);
      if (targetSeen.has(key)) {
        warnings.push('Another registration already requests the same endpoint, SQL identity and database.');
        return { ...row, credentialProfileIds:[], decision:'skipped' };
      }
      targetSeen.add(key);
    }
    if (candidate.database.length > 256 || (candidate.username?.length ?? 0) > 256) {
      warnings.push('Database or login exceeds the current COS profile limit.');
      return { ...row, decision:'conflict' };
    }
    const exact = sameIdentity.filter(profile => profile.database === candidate.database);
    if (!exact.length && sameIdentity.some(profile => profile.database.toLowerCase() === candidate.database!.toLowerCase())) {
      warnings.push('Existing database name differs only by case. Do not merge or automatically create an alias.');
      return { ...row, credentialProfileIds:[], decision:'conflict' };
    }
    if (exact.length > 1) {
      warnings.push('Multiple COS profiles match this database and identity; choose an existing profile manually.');
      return { ...row, decision:'conflict' };
    }
    if (exact.length === 1) {
      const profile = exact[0]!;
      if (securityConflict(candidate, profile)) {
        warnings.push('Imported encryption/certificate settings conflict with the existing profile. Existing settings will remain unchanged.');
        return { ...row, decision:'conflict', matchingProfileId:profile.id };
      }
      warnings.push('Existing profile is already configured. Do not create a duplicate or change its access mode.');
      if (passwordStored[profile.id] !== true) warnings.push('Stored credential is not confirmed for this profile.');
      return { ...row, decision:'existing-profile', matchingProfileId:profile.id };
    }
    // Reuse is proposed, not performed. A new database always needs affirmative authorization.
    const compatible = storedIdentities.filter(profile => !securityConflict(candidate,profile));
    if (compatible.length) {
      warnings.push('An exact COS identity has a stored credential. Select it explicitly and authorize this database before import; keep new profile read-only.');
      return { ...row, suggestedName:reserveName(candidate), credentialProfileIds:compatible.map(profile => profile.id), decision:'reuse-credential' };
    }
    if (storedIdentities.length && !credentialProfileIds.length) warnings.push('Existing credential identity has different connection security settings; review manually.');
    return { ...row, suggestedName:reserveName(candidate), decision:'needs-credential' };
  });
  return { entries, groups:[...groups.values()], ...(parsed.sources ? { sources: parsed.sources } : {}), warnings:[...parsed.warnings,
    'Database names are unverified registration metadata. Confirm authorized scope before approving any profile creation.'] };
}


/** Re-match a database explicitly returned by a sender-bound listing. This
 * routine does not authorize a name or open a connection; IPC must prove list
 * membership, owner identity, and freshness before using its result. */
export function matchRegisteredDatabaseSelection(
  candidate: RegisteredServerCandidate,
  database: string,
  profiles: readonly DatabaseConnectionProfile[],
  passwordStored: Readonly<Record<string, boolean>>
): RegisteredServerImportRow {
  if (!database || database.length > 256 || database !== database.trim() || /[\x00-\x1f\x7f]/.test(database)) {
    throw new Error('Invalid selected database name.');
  }
  const suffix = ' · ' + database.slice(0, 60);
  const name = candidate.name.slice(0, 120 - suffix.length).trim() + suffix;
  return matchRegisteredServerPreview({entries:[{...candidate, name, database}],warnings:[]}, profiles, passwordStored).entries[0]!;
}


/** Identity comparison intentionally excludes TLS; a competing security policy
 * must not create a second credential owner for the same SQL login. */
export function sameRegisteredServerLoginIdentity(candidate: SsmsServerEndpoint & { username: string | null }, profile: DatabaseConnectionProfile): boolean {
  const existing = profileEndpoint(profile);
  return !!candidate.username && !!existing && ssmsServerEndpointKey(existing) === ssmsServerEndpointKey(candidate) &&
    (profile.authentication.type === 'sql' && profile.authentication.user === candidate.username ||
      profile.authentication.type === 'ssms' && profile.authentication.reference.authentication === 'sql' && profile.authentication.reference.username === candidate.username);
}

/** Derive a new SQL login only from an already accepted SSMS registration.
 * A missing SQL user may be entered explicitly; a recorded user cannot be
 * replaced. Encryption stays enabled; trusting an unverified certificate requires
 * an explicit per-server choice and acknowledgement, never an automatic fallback.
 * Never pass passwords here; IPC owns ephemeral credentials and sender evidence. */
export interface RegisteredServerLoginSecurity {
  encrypt: boolean;
  trustServerCertificate: boolean;
  acknowledgeRisk: boolean;
}

export function matchRegisteredServerLogin(
  candidate: RegisteredServerCandidate,
  user: string,
  profiles: readonly DatabaseConnectionProfile[],
  passwordStored: Readonly<Record<string, boolean>>,
  security?: RegisteredServerLoginSecurity
): RegisteredServerCandidate {
  const fail = () => new Error('Registration or SQL login is not eligible for new credential setup. Review the registration.');
  if (candidate.status !== 'needs-credential' || candidate.authentication !== 'sql' ||
      !candidate.server || !user || user !== user.trim() || user.length > 256 ||
      /[\x00-\x1f\x7f]/.test(user) || (candidate.username !== null && candidate.username !== user)) throw fail();
  const endpoint = normalizeSsmsServerEndpoint(candidate.server);
  if (!endpoint || endpoint.port !== undefined || endpoint.instanceName ||
      (candidate.port !== undefined && (!Number.isInteger(candidate.port) || candidate.port < 1 || candidate.port > 65535)) ||
      (candidate.instanceName && (candidate.port !== undefined ||
        normalizeSsmsServerEndpoint(candidate.server + '\\' + candidate.instanceName)?.instanceName !== candidate.instanceName))) throw fail();
  if (security && (security.encrypt !== true || typeof security.trustServerCertificate !== 'boolean' ||
      typeof security.acknowledgeRisk !== 'boolean' ||
      (security.trustServerCertificate && !security.acknowledgeRisk))) {
    throw new Error('Choose an encrypted SQL Server connection explicitly; trusting the server certificate requires confirmation.');
  }
  const selected = { ...candidate, username: user, encrypt: true, trustServerCertificate: security?.trustServerCertificate ?? false };
  const matching = profiles.filter(profile => sameRegisteredServerLoginIdentity(selected,profile));
  if (matching.some(profile => directCredentialOwner(profile) && !securityConflict(selected,profile) && passwordStored[profile.id] === true)) {
    throw new Error('A compatible stored COS credential is already configured. Refresh and choose that credential.');
  }
  if (matching.some(profile => securityConflict(selected,profile))) {
    throw new Error('This SQL identity already has a COS profile with different TLS settings. Review the existing configuration.');
  }
  if (matching.length) {
    throw new Error('This SQL identity already has a COS profile. Configure its credential instead of creating a duplicate owner.');
  }
  return selected;
}
