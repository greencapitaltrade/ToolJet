import * as database from '@helpers/database.helper';
import { getConfiguredOidcSettings } from '@modules/auth/oauth/configured-oidc.config';
import {
  describeWorkspaceOidc,
  resolveWorkspaceOidc,
  setWorkspaceOidc,
  WorkspaceOidcMode,
  workspaceOidcReturnPath,
} from '@modules/auth/oauth/configured-oidc.workspace-settings';

/** @group platform */
describe('Workspace Login managed OIDC settings', () => {
  const legacyWorkspace = '6b5aa378-072f-4022-977e-0066545ee3c6';
  const managedWorkspace = '94db67ea-e2e7-47ba-9d92-95cab041e726';
  const unknownWorkspace = '3bca5c4c-c2ab-4187-86e9-8ac41d2e745e';
  const issuer = 'https://accounts.example.test/oidc';
  const revision = '4b4f1d37-aa80-4edb-a4f3-783764dfa381';
  const connection = { query: jest.fn() };
  const stored = (client_id: string, enabled: boolean) => ({ issuer, client_id, enabled, revision });

  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      TOOLJET_EDITION: 'ce',
      TOOLJET_HOST: 'https://tools.example.test',
      TOOLJET_OIDC_WORKSPACE_ID: legacyWorkspace,
      TOOLJET_OIDC_ISSUER: issuer,
      TOOLJET_OIDC_CLIENT_ID: 'legacy',
      TOOLJET_OIDC_CLIENT_SECRET: 'fixture-only',
    });
    connection.query.mockReset();
    jest.spyOn(database, 'getDBConnection').mockReturnValue(connection as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('keeps the legacy default and other workspaces off until explicitly enabled', async () => {
    connection.query.mockResolvedValue([]);
    await expect(resolveWorkspaceOidc()).resolves.toMatchObject({ workspaceId: legacyWorkspace, clientId: 'legacy' });
    await expect(resolveWorkspaceOidc(managedWorkspace)).resolves.toBeNull();
    await expect(resolveWorkspaceOidc(unknownWorkspace)).resolves.toBeNull();
    expect(connection.query).toHaveBeenCalledTimes(3);
  });

  it('rejects a disabled binding and scopes saved app returns to the resolved workspace', async () => {
    connection.query
      .mockResolvedValueOnce([stored('legacy', false)])
      .mockResolvedValueOnce([stored('previous-client', true)])
      .mockResolvedValueOnce([stored('legacy', true)])
      .mockResolvedValueOnce([{ found: false }])
      .mockResolvedValueOnce([{ found: true }]);
    await expect(resolveWorkspaceOidc(managedWorkspace)).resolves.toBeNull();
    await expect(resolveWorkspaceOidc(managedWorkspace)).resolves.toMatchObject({ clientId: 'previous-client' });
    const active = await resolveWorkspaceOidc(managedWorkspace);
    expect(active).toMatchObject({ workspaceId: managedWorkspace, clientId: 'legacy', revision });
    await expect(workspaceOidcReturnPath('/applications/unrelated', active)).resolves.toBe('/');
    await expect(workspaceOidcReturnPath('/applications/managed-app?tab=2#overview', active)).resolves.toBe(
      '/applications/managed-app?tab=2#overview'
    );
    expect(connection.query).toHaveBeenLastCalledWith(expect.stringContaining('organization_id = $1'), [
      managedWorkspace,
      'managed-app',
    ]);
  });

  it('returns public registration metadata without the secret', async () => {
    connection.query.mockResolvedValue([]);
    const result = await describeWorkspaceOidc(managedWorkspace);
    expect(result).toMatchObject({ enabled: false, usingDeploymentDefault: true, canEdit: true });
    expect(result).not.toHaveProperty('clientSecret');
    expect(connection.query).toHaveBeenCalledTimes(1);
  });

  it('keeps an invitation return only for the configured workspace and live token', async () => {
    const token = '11111111-1111-4111-8111-111111111111';
    const path = `/organization-invitations/${token}?oid=${managedWorkspace}`;
    const registration = { ...getConfiguredOidcSettings(process.env)!, workspaceId: managedWorkspace, revision };
    connection.query.mockResolvedValueOnce([{ found: true }]).mockResolvedValueOnce([{ found: false }]);
    await expect(workspaceOidcReturnPath(path, registration)).resolves.toBe(path);
    await expect(workspaceOidcReturnPath(path, registration)).resolves.toBe('/');
    await expect(workspaceOidcReturnPath(`/organization-invitations/${token}?oid=${legacyWorkspace}`, registration))
      .resolves.toBe('/');
    const subpathRegistration = { ...registration, subpath: '/tooljet' };
    connection.query.mockResolvedValueOnce([{ found: true }]);
    await expect(workspaceOidcReturnPath(`/tooljet/organization-invitations/${token}?oid=${managedWorkspace}`,
      subpathRegistration)).resolves.toBe(`/tooljet/organization-invitations/${token}?oid=${managedWorkspace}`);
  });

  it('restores the legacy configuration with a single write to that workspace', async () => {
    connection.query.mockResolvedValueOnce([stored('legacy', false)]).mockResolvedValue([]);
    await expect(resolveWorkspaceOidc()).resolves.toBeNull();
    await expect(setWorkspaceOidc(legacyWorkspace, WorkspaceOidcMode.DEFAULT)).resolves.toMatchObject({
      enabled: true,
      usingDeploymentDefault: true,
    });
    expect(connection.query).toHaveBeenNthCalledWith(
      3,
      'DELETE FROM configured_oidc_workspace_settings WHERE workspace_id = $1',
      [legacyWorkspace]
    );
  });

  it('honors an explicit legacy disable if the managed registration is absent', async () => {
    connection.query.mockResolvedValue([stored('legacy', false)]);
    await expect(resolveWorkspaceOidc()).resolves.toBeNull();
  });

  it('saves the public client ID in Workspace Login without connector env config', async () => {
    connection.query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([stored('vn-browser-client', true)]);

    await expect(describeWorkspaceOidc(managedWorkspace)).resolves.toMatchObject({
      workspaceId: managedWorkspace,
      clientId: '',
      enabled: false,
      canEdit: true,
    });
    await expect(setWorkspaceOidc(managedWorkspace, WorkspaceOidcMode.ENABLED, issuer, 'vn-browser-client')).resolves.toMatchObject({
      workspaceId: managedWorkspace,
      enabled: true,
    });
    expect(connection.query).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('INSERT INTO configured_oidc_workspace_settings'),
      [managedWorkspace, issuer, 'vn-browser-client', true, expect.any(String)]
    );
  });

  it('uses an issuer and public client ID saved in Workspace Login without a deployment client secret', async () => {
    connection.query.mockResolvedValue([stored('vn-browser-client', true)]);
    await expect(resolveWorkspaceOidc(managedWorkspace)).resolves.toMatchObject({
      workspaceId: managedWorkspace,
      issuer,
      clientId: 'vn-browser-client',
      revision,
    });
  });
});
