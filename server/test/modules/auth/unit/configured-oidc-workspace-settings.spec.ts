import * as database from '@helpers/database.helper';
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

  it('rejects a disabled or stale binding and scopes saved app returns to the resolved workspace', async () => {
    connection.query
      .mockResolvedValueOnce([stored('legacy', false)])
      .mockResolvedValueOnce([stored('previous-client', true)])
      .mockResolvedValueOnce([stored('legacy', true)])
      .mockResolvedValueOnce([{ found: false }])
      .mockResolvedValueOnce([{ found: true }]);
    await expect(resolveWorkspaceOidc(managedWorkspace)).resolves.toBeNull();
    await expect(resolveWorkspaceOidc(managedWorkspace)).resolves.toBeNull();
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

  it('restores the legacy configuration with a single write to that workspace', async () => {
    connection.query.mockResolvedValueOnce([stored('legacy', false)]).mockResolvedValue([]);
    await expect(resolveWorkspaceOidc()).resolves.toBeNull();
    await expect(setWorkspaceOidc(legacyWorkspace, WorkspaceOidcMode.DEFAULT)).resolves.toMatchObject({
      enabled: true,
      usingDeploymentDefault: true,
    });
    expect(connection.query).toHaveBeenNthCalledWith(
      2,
      'DELETE FROM configured_oidc_workspace_settings WHERE workspace_id = $1',
      [legacyWorkspace]
    );
  });

  it('honors an explicit legacy disable if the managed registration is absent', async () => {
    connection.query.mockResolvedValue([stored('legacy', false)]);
    await expect(resolveWorkspaceOidc()).resolves.toBeNull();
  });

  it('enables the existing server OIDC client from another workspace login without connector env config', async () => {
    connection.query.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([stored('legacy', true)]);

    await expect(describeWorkspaceOidc(managedWorkspace)).resolves.toMatchObject({
      workspaceId: managedWorkspace,
      clientId: 'legacy',
      enabled: false,
      canEdit: true,
    });
    await expect(setWorkspaceOidc(managedWorkspace, WorkspaceOidcMode.ENABLED)).resolves.toMatchObject({
      workspaceId: managedWorkspace,
      enabled: true,
    });
    expect(connection.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('INSERT INTO configured_oidc_workspace_settings'),
      [managedWorkspace, issuer, 'legacy', true, expect.any(String)]
    );
  });
});
