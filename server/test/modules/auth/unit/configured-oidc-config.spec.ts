import { getConfiguredOidcSettings } from '@modules/auth/oauth/configured-oidc.config';

/** @group platform */
describe('Configured CE OIDC client', () => {
  const workspaceId = '6b5aa378-072f-4022-977e-0066545ee3c6';
  const environment = {
    TOOLJET_EDITION: 'ce',
    TOOLJET_HOST: 'https://tools.example.test',
    TOOLJET_OIDC_WORKSPACE_ID: workspaceId,
    TOOLJET_OIDC_ISSUER: 'https://accounts.example.test/oidc',
    TOOLJET_OIDC_CLIENT_ID: 'staff',
    TOOLJET_OIDC_CLIENT_SECRET: 'fixture-secret',
  };

  it('requires a public client ID and HTTPS issuer without a ToolJet client secret', () => {
    expect(getConfiguredOidcSettings(environment)).toMatchObject({ clientId: 'staff', workspaceId });
    expect(getConfiguredOidcSettings({ ...environment, TOOLJET_OIDC_CLIENT_SECRET: '' })).toEqual(
      getConfiguredOidcSettings(environment)
    );
    expect(getConfiguredOidcSettings({ ...environment, TOOLJET_OIDC_ISSUER: 'http://accounts.example.test' })).toBeNull();
  });

  it('does not use deployment connector mappings', () => {
    expect(getConfiguredOidcSettings({ ...environment, TOOLJET_OIDC_CONNECTORS: '{' })).toEqual(
      getConfiguredOidcSettings(environment)
    );
  });
});
