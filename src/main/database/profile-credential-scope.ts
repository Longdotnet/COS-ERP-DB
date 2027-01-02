import type { DatabaseConnectionProfile } from '../../shared/database.js';

/** Conservative matching: no DNS/network resolution and no inferred default port or login type. */
export function sameDatabaseCredentialScope(a: DatabaseConnectionProfile, b: DatabaseConnectionProfile): boolean {
  if (a.authentication.type === 'ssms' || b.authentication.type === 'ssms') return false;
  return a.server.trim().toLowerCase() === b.server.trim().toLowerCase()
    && a.port === b.port
    && (a.instanceName?.trim().toLowerCase() ?? '') === (b.instanceName?.trim().toLowerCase() ?? '')
    && a.authentication.type === b.authentication.type
    && a.authentication.user.trim() === b.authentication.user.trim()
    && (a.authentication.type !== 'ntlm' || (b.authentication.type === 'ntlm' && a.authentication.domain.trim().toLowerCase() === b.authentication.domain.trim().toLowerCase()))
    && a.encrypt === b.encrypt && a.trustServerCertificate === b.trustServerCertificate;
}

export function credentialOwner(profile: DatabaseConnectionProfile, profiles: readonly DatabaseConnectionProfile[]): DatabaseConnectionProfile | null {
  if (profile.authentication.type === 'ssms') return null;
  if (!profile.credentialProfileId) return profile;
  const owner = profiles.find(item => item.id.toLowerCase() === profile.credentialProfileId!.toLowerCase());
  return owner && owner.id.toLowerCase() !== profile.id.toLowerCase() && !owner.credentialProfileId
    && profile.accessMode === 'read-only' && sameDatabaseCredentialScope(profile, owner) ? owner : null;
}
