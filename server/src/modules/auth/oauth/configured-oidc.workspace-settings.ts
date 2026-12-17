import { BadRequestException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { validate as isUuid } from 'uuid';
import { getDBConnection } from '@helpers/database.helper';
import {
  type ConfiguredOidcSettings,
  getConfiguredOidcLocation,
  getConfiguredOidcSettings,
  isHttpsUrl,
  oidcReturnPath,
} from './configured-oidc.config';

type SavedRegistration = { issuer: string; client_id: string; enabled: boolean; revision: string };
export type ActiveOidcRegistration = ConfiguredOidcSettings & { revision?: string };
export enum WorkspaceOidcMode {
  DEFAULT = 'deployment_default',
  ENABLED = 'enabled',
  DISABLED = 'disabled',
}

export async function ensureWorkspaceOidcStorage(): Promise<void> {
  await getDBConnection().query('SELECT 1 FROM configured_oidc_workspace_settings LIMIT 0');
}

async function getSavedRegistration(workspaceId: string): Promise<SavedRegistration | undefined> {
  const [saved] = await getDBConnection().query<SavedRegistration[]>(
    'SELECT issuer, client_id, enabled, revision FROM configured_oidc_workspace_settings WHERE workspace_id = $1',
    [workspaceId]
  );
  return saved;
}

function registrationFor(workspaceId: string, saved?: SavedRegistration): ConfiguredOidcSettings | null {
  const location = getConfiguredOidcLocation();
  if (!location) return null;
  if (saved) return { ...location, workspaceId, issuer: saved.issuer, clientId: saved.client_id };
  const configured = getConfiguredOidcSettings();
  return configured?.workspaceId === workspaceId ? configured : null;
}

export async function resolveWorkspaceOidc(
  workspaceId = getConfiguredOidcSettings()?.workspaceId
): Promise<ActiveOidcRegistration | null> {
  if (!workspaceId || !isUuid(workspaceId)) return null;
  workspaceId = workspaceId.toLowerCase();
  const saved = await getSavedRegistration(workspaceId);
  if (saved && !saved.enabled) return null;
  const registration = registrationFor(workspaceId, saved);
  return registration ? { ...registration, ...(saved ? { revision: saved.revision } : {}) } : null;
}

export async function describeWorkspaceOidc(workspaceId: string) {
  const saved = await getSavedRegistration(workspaceId);
  const registration = registrationFor(workspaceId, saved);
  const location = getConfiguredOidcLocation();
  if (!location) return null;
  const legacy = getConfiguredOidcSettings()?.workspaceId === workspaceId;
  return {
    workspaceId,
    issuer: registration?.issuer || '',
    clientId: registration?.clientId || '',
    redirectUri: location.redirectUri,
    enabled: saved ? saved.enabled : legacy,
    usingDeploymentDefault: !saved,
    canEdit: true,
  };
}

export async function setWorkspaceOidc(workspaceId: string, mode: WorkspaceOidcMode, issuer?: string, clientId?: string) {
  const saved = await getSavedRegistration(workspaceId);
  const registration = registrationFor(workspaceId, saved);
  if (!getConfiguredOidcLocation()) throw new NotFoundException();

  const manager = getDBConnection();
  if (mode === WorkspaceOidcMode.DEFAULT) {
    await manager.query('DELETE FROM configured_oidc_workspace_settings WHERE workspace_id = $1', [workspaceId]);
  } else {
    issuer = issuer ?? registration?.issuer;
    clientId = clientId ?? registration?.clientId;
    if (!isHttpsUrl(issuer) || new URL(issuer).search || !clientId || clientId.length > 255) {
      throw new BadRequestException('Valid OIDC issuer and client ID are required');
    }
    await manager.query(
      `INSERT INTO configured_oidc_workspace_settings (workspace_id, issuer, client_id, enabled, revision)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (workspace_id) DO UPDATE
       SET issuer = EXCLUDED.issuer, client_id = EXCLUDED.client_id, enabled = EXCLUDED.enabled, revision = EXCLUDED.revision
       WHERE (configured_oidc_workspace_settings.issuer, configured_oidc_workspace_settings.client_id,
              configured_oidc_workspace_settings.enabled) IS DISTINCT FROM
             (EXCLUDED.issuer, EXCLUDED.client_id, EXCLUDED.enabled)`,
      [workspaceId, issuer, clientId, mode === WorkspaceOidcMode.ENABLED, randomUUID()]
    );
  }
  return describeWorkspaceOidc(workspaceId);
}

export async function workspaceOidcReturnPath(value: unknown, registration: ActiveOidcRegistration) {
  const path = oidcReturnPath(value, registration);
  const fallback = `${registration.subpath}/`;
  const url = new URL(path, registration.origin);
  const invite = new RegExp(`^${registration.subpath}/organization-invitations/([0-9a-f-]{36})$`, 'i').exec(url.pathname);
  if (invite) {
    if (url.searchParams.get('oid')?.toLowerCase() !== registration.workspaceId) return fallback;
    const [row] = await getDBConnection().query<{ found: boolean }[]>(
      `SELECT EXISTS (SELECT 1 FROM organization_users WHERE organization_id = $1 AND invitation_token = $2
        AND status = 'invited' AND (invitation_token_expiry IS NULL OR invitation_token_expiry > now())) AS found`,
      [registration.workspaceId, invite[1]]
    );
    return row?.found ? path : fallback;
  }
  if (!registration.revision || path === fallback) return path;

  const pathname = new URL(path, registration.origin).pathname;
  const identifier = pathname.slice(`${registration.subpath}/applications/`.length).split('/')[0];
  const [app] = await getDBConnection().query<{ found: boolean }[]>(
    `SELECT EXISTS (SELECT 1 FROM apps WHERE organization_id = $1 AND (slug = $2 OR id::text = $2)) AS found`,
    [registration.workspaceId, identifier]
  );
  return app?.found ? path : fallback;
}
