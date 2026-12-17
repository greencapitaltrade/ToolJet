import * as database from '@helpers/database.helper';
import { UnauthorizedException } from '@nestjs/common';
import { Issuer } from 'openid-client';
import { ConfiguredOidcService } from '@modules/auth/oauth/configured-oidc.service';
import { getConfiguredOidcSettings, oidcReturnPath } from '@modules/auth/oauth/configured-oidc.config';
import { SSOResponseRepository } from '@modules/auth/oauth/repository/sso-response.repository';
import { AuthUtilService } from '@modules/auth/util.service';
import { User } from '@entities/user.entity';

/** @group platform */
describe('Configured CE OIDC', () => {
  const issuer = 'https://accounts.example.test/oidc';
  const workspaceId = '6b5aa378-072f-4022-977e-0066545ee3c6';
  const flowId = '2ccaf13e-563c-4985-a373-30b888e5dfb2';
  const state = '3bca5c4c-c2ab-4187-86e9-8ac41d2e745e';
  const environment = {
    TOOLJET_EDITION: 'ce',
    TOOLJET_HOST: 'https://tools.example.test',
    TOOLJET_OIDC_ISSUER: issuer,
    TOOLJET_OIDC_CLIENT_ID: 'test-client',
    TOOLJET_OIDC_CLIENT_SECRET: 'test-only',
    TOOLJET_OIDC_WORKSPACE_ID: workspaceId,
  };

  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, ...environment });
    jest.spyOn(database, 'getDBConnection').mockReturnValue({ query: jest.fn().mockResolvedValue([]) } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('enables CE only with a full, pinned HTTPS configuration', () => {
    expect(getConfiguredOidcSettings({ ...environment, TOOLJET_EDITION: 'ee' })).toBeNull();
    expect(getConfiguredOidcSettings({ ...environment, TOOLJET_OIDC_CLIENT_SECRET: '' })).toEqual(
      getConfiguredOidcSettings(environment)
    );
    expect(
      getConfiguredOidcSettings({ ...environment, TOOLJET_OIDC_ISSUER: 'http://accounts.example.test' })
    ).toBeNull();
    expect(getConfiguredOidcSettings(environment)).toMatchObject({
      issuer,
      workspaceId,
      redirectUri: 'https://tools.example.test/sso/thor',
    });
  });

  it('keeps the app viewer return on the configured instance', () => {
    const settings = getConfiguredOidcSettings(environment);
    expect(oidcReturnPath('/applications/portfolio/overview?view=pending', settings)).toBe(
      '/applications/portfolio/overview?view=pending'
    );
    expect(oidcReturnPath('//outside.example/applications/portfolio', settings)).toBe('/');
    expect(oidcReturnPath('/applications/../../api/oauth/oidc/start', settings)).toBe('/');
    expect(oidcReturnPath('/applications/\\outside.example', settings)).toBe('/');
  });

  it('keeps a workspace invitation return only for a valid invitation path', () => {
    const settings = getConfiguredOidcSettings(environment);
    const invite = '11111111-1111-4111-8111-111111111111';
    expect(oidcReturnPath(`/organization-invitations/${invite}?oid=${workspaceId}`, settings)).toBe(
      `/organization-invitations/${invite}?oid=${workspaceId}`
    );
    expect(oidcReturnPath(`/organization-invitations/${invite}?oid=${workspaceId}&redirectTo=%2Fapplications%2Fdealer`, settings))
      .toBe(`/organization-invitations/${invite}?oid=${workspaceId}&redirectTo=%2Fapplications%2Fdealer`);
    expect(oidcReturnPath(`/organization-invitations/${invite}?oid=${workspaceId}&redirectTo=https%3A%2F%2Fevil.test`, settings))
      .toBe('/');
    expect(oidcReturnPath(`/tooljet/organization-invitations/${invite}?oid=${workspaceId}`,
      { ...settings, subpath: '/tooljet' })).toBe(`/tooljet/organization-invitations/${invite}?oid=${workspaceId}`);
    expect(oidcReturnPath(`/organization-invitations/${invite}?oid=other`, settings)).toBe('/');
  });

  const prepareService = () => {
    const client = {
      authorizationUrl: jest.fn().mockReturnValue('https://accounts.example.test/authorize'),
      callbackParams: jest.fn().mockReturnValue({ id_token: 'provider-token', state }),
      callback: jest.fn().mockResolvedValue({
        claims: () => ({
          sub: '123',
          org_id: '42',
          iss: issuer,
          email: 'unverified@example.test',
          email_verified: false,
          role: 'admin',
        }),
      }),
      issuer: { issuer },
    };
    const request = { cookies: { tj_oidc_flow: flowId }, body: { id_token: 'provider-token', state } };
    const response = { cookie: jest.fn(), clearCookie: jest.fn() };
    const consume = jest.fn().mockResolvedValue({
      nonce: 'provider-nonce',
      codeVerifier: 'private-verifier',
      returnTo: '/applications/portfolio',
    });
    const challenges = {
      createSSOResponse: jest.fn().mockResolvedValue({ id: flowId }),
      consumeConfiguredOidc: consume,
    };
    const discover = jest.spyOn(Issuer, 'discover').mockResolvedValue({
      issuer,
      authorization_endpoint: 'https://accounts.example.test/authorize',
      token_endpoint: 'https://accounts.example.test/token',
      jwks_uri: 'https://accounts.example.test/keys',
      Client: jest.fn().mockImplementation(() => client),
    } as unknown as Issuer);
    const service = new ConfiguredOidcService(
      challenges as unknown as ConstructorParameters<typeof ConfiguredOidcService>[0],
      null,
      null
    );
    const establishSession = jest.spyOn(service, 'establishSession').mockResolvedValue(undefined);
    return { service, client, challenges, response, request, consume, discover, establishSession };
  };

  it('sets a browser-bound cookie and requests only a nonce-bound ID token', async () => {
    const { service, client, challenges, response } = prepareService();

    await expect(service.start(response as never, '/applications/portfolio')).resolves.toBe(
      'https://accounts.example.test/authorize'
    );

    expect(response.cookie).toHaveBeenCalledWith(
      'tj_oidc_flow',
      flowId,
      expect.objectContaining({ httpOnly: true, secure: true, sameSite: 'lax' })
    );
    expect(client.authorizationUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        response_type: 'id_token',
        state: expect.any(String),
        nonce: expect.any(String),
      })
    );
    expect(challenges.createSSOResponse).toHaveBeenCalledTimes(1);
  });

  it('consumes browser state once and uses the verified issuer and subject for sign-in', async () => {
    const { service, client, request, response, consume, establishSession } = prepareService();

    await expect(service.complete(request as never, response as never)).resolves.toBe('/applications/portfolio');

    expect(consume).toHaveBeenCalledWith(flowId, state);
    expect(client.callback).toHaveBeenCalledWith(
      'https://tools.example.test/sso/thor',
      { id_token: 'provider-token', state },
      expect.objectContaining({ state, nonce: 'provider-nonce', response_type: 'id_token' })
    );
    expect(establishSession).toHaveBeenCalledWith(
      response,
      workspaceId,
      { issuer, sub: '123', claims: expect.objectContaining({ iss: issuer, sub: '123', org_id: '42' }) },
      undefined
    );

    consume.mockResolvedValueOnce(null);
    await expect(service.complete(request as never, response as never)).rejects.toThrow(UnauthorizedException);
    expect(client.callback).toHaveBeenCalledTimes(1);
  });

  it('keeps subject-bound sign-in possible when the provider sends an unusable email', async () => {
    const { service, client, request, response, establishSession } = prepareService();
    client.callback.mockResolvedValueOnce({
      claims: () => ({ iss: issuer, sub: '123', email: 'invalid', email_verified: true }),
    });

    await service.complete(request as never, response as never);

    expect(establishSession).toHaveBeenCalledWith(
      response,
      workspaceId,
      expect.objectContaining({ sub: '123' }),
      undefined
    );
  });

  it('accepts a token without an optional organization ID', async () => {
    const { service, client, request, response, establishSession } = prepareService();
    client.callback.mockResolvedValue({ claims: () => ({ iss: issuer, sub: '123' }) });
    await expect(service.complete(request as never, response as never)).resolves.toBe('/applications/portfolio');
    expect(establishSession).toHaveBeenCalled();
  });

  it('keeps legacy callback records readable across replica replacement', async () => {
    const startingPod = prepareService();
    await startingPod.service.start(startingPod.response as never, '/applications/portfolio#overview');
    const [startedState, savedFlow, kind] = startingPod.challenges.createSSOResponse.mock.calls[0];
    expect(kind).toBe('configured_oidc');
    expect(JSON.parse(savedFlow)).not.toHaveProperty('connector');

    const callbackPod = prepareService();
    callbackPod.consume.mockResolvedValueOnce(JSON.parse(savedFlow));
    callbackPod.request.body.state = startedState;
    await expect(
      callbackPod.service.complete(callbackPod.request as never, callbackPod.response as never)
    ).resolves.toBe('/applications/portfolio#overview');
  });

  it('routes another workspace callback through its enabled login and rejects it after withdrawal', async () => {
    const otherWorkspace = '94db67ea-e2e7-47ba-9d92-95cab041e726';
    const revision = '0be608e4-c342-4d44-8e70-52e863aaa964';
    const registration = { issuer, client_id: environment.TOOLJET_OIDC_CLIENT_ID, enabled: true, revision };
    const query = jest.fn().mockImplementation(async (sql: string) => {
      return sql.includes('SELECT EXISTS') ? [{ found: true }] : [registration];
    });
    jest.spyOn(database, 'getDBConnection').mockReturnValue({ query } as never);
    const startingPod = prepareService();
    await startingPod.service.start(startingPod.response as never, '/applications/managed', otherWorkspace);
    const [startedState, savedFlow, kind] = startingPod.challenges.createSSOResponse.mock.calls[0];
    expect(kind).toBe('configured_oidc_workspace');
    expect(JSON.parse(savedFlow)).toMatchObject({ connector: { workspaceId: otherWorkspace, revision } });

    const callbackPod = prepareService();
    callbackPod.consume.mockResolvedValue(JSON.parse(savedFlow));
    callbackPod.request.body.state = startedState;
    await expect(
      callbackPod.service.complete(callbackPod.request as never, callbackPod.response as never)
    ).resolves.toBe('/applications/managed');
    expect(callbackPod.establishSession).toHaveBeenCalledWith(
      callbackPod.response,
      otherWorkspace,
      { issuer, sub: '123', claims: expect.objectContaining({ iss: issuer, sub: '123', org_id: '42' }) },
      undefined
    );
    registration.enabled = false;
    await expect(
      callbackPod.service.complete(callbackPod.request as never, callbackPod.response as never)
    ).rejects.toThrow(UnauthorizedException);
    expect(callbackPod.client.callback).toHaveBeenCalledTimes(1);
  });

  it('rejects absent browser state and the wrong discovered issuer before any token exchange', async () => {
    const { service, client, response, consume, discover } = prepareService();

    await expect(service.complete({ cookies: {} } as never, response as never)).rejects.toThrow(UnauthorizedException);
    expect(consume).not.toHaveBeenCalled();

    discover.mockResolvedValueOnce({ issuer: 'https://outside.example' } as unknown as Issuer);
    await expect(service.start(response as never, '/')).rejects.toThrow(UnauthorizedException);
    expect(client.callback).not.toHaveBeenCalled();
  });

  it('consumes only a live row matching the browser cookie and provider state with one DELETE', async () => {
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const statement = {
      delete: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      returning: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ raw: [] }),
    };
    const repository = Object.create(SSOResponseRepository.prototype) as SSOResponseRepository;
    jest.spyOn(repository, 'createQueryBuilder').mockReturnValue(statement as never);

    await expect(repository.consumeConfiguredOidc(flowId, state)).resolves.toBeNull();
    expect(statement.where).toHaveBeenCalledWith({
      id: flowId,
      configId: state,
      sso: expect.objectContaining({ type: 'in', value: ['configured_oidc', 'configured_oidc_workspace'] }),
      createdAt: expect.objectContaining({ type: 'moreThan', value: new Date(now - 5 * 60 * 1000) }),
    });
    expect(statement.returning).toHaveBeenCalledWith(['response', 'sso']);
    expect(statement.execute).toHaveBeenCalledTimes(1);
  });

  const prepareAccount = (mappedUserId?: string, enableSignUp = false) => {
    const workspace = { id: workspaceId, enableSignUp };
    const user = { id: 'tooljet-user' };
    const manager = {
      query: jest.fn().mockResolvedValueOnce(mappedUserId ? [{ user_id: mappedUserId }] : []),
      findOne: jest.fn().mockResolvedValue(user),
      update: jest.fn(),
    };
    jest.spyOn(database, 'dbTransactionWrap').mockImplementation(async (operation) => operation(manager));
    const sessions = {
      findOrganization: jest.fn().mockResolvedValue(workspace),
      generateLoginResultPayload: jest.fn(),
      generateInviteSignupPayload: jest.fn(),
    };
    const auth = { createNewSsoWorkspaceUser: jest.fn().mockResolvedValue(user) };
    const service = new ConfiguredOidcService(null, sessions as never, auth as never);
    return { workspace, user, manager, sessions, auth, service };
  };

  it('starts only the existing invite acceptance flow for a verified matching invited user', async () => {
    const { service, manager, sessions } = prepareAccount();
    const token = '11111111-1111-4111-8111-111111111111';
    const invitedUser = { id: 'invited-user', email: 'invite@example.test', status: 'invited', invitationToken: 'account-token' };
    manager.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce({
      user: invitedUser, invitationTokenExpiry: new Date(Date.now() + 60000),
    });

    await service.establishSession(null, workspaceId, { issuer, sub: 'new', claims: {} }, invitedUser.email, token);

    expect(manager.update).toHaveBeenCalledWith(User, invitedUser.id, {
      status: 'active', invitationToken: null,
    });
    expect(sessions.generateInviteSignupPayload).toHaveBeenCalledWith(null, invitedUser, 'sso', manager);
    expect(sessions.generateLoginResultPayload).not.toHaveBeenCalled();
  });

  it('rejects an invitation for another verified email', async () => {
    const { service, manager, sessions } = prepareAccount();
    manager.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce({
      user: { id: 'invited-user', email: 'other@example.test', status: 'invited' },
      invitationTokenExpiry: new Date(Date.now() + 60000),
    });
    await expect(service.establishSession(null, workspaceId, { issuer, sub: 'new', claims: {} },
      'invite@example.test', '11111111-1111-4111-8111-111111111111')).rejects.toThrow(UnauthorizedException);
    expect(manager.update).not.toHaveBeenCalled();
    expect(sessions.generateInviteSignupPayload).not.toHaveBeenCalled();
  });

  it('adds a verified new OIDC user only when workspace signup is enabled', async () => {
    const { service, user, manager, sessions, auth } = prepareAccount(undefined, true);
    manager.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(user);
    manager.query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ user_id: user.id }]);
    const identity = { issuer, sub: 'new-subject', claims: { iss: issuer, sub: 'new-subject', given_name: 'New' } };

    await service.establishSession(null, workspaceId, identity, 'new@example.test');

    expect(auth.createNewSsoWorkspaceUser).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'new@example.test', firstName: 'New' }),
      expect.objectContaining({ id: workspaceId }),
      manager
    );
    expect(sessions.generateLoginResultPayload).toHaveBeenCalledTimes(1);
  });

  it('does not rewrite a global account when OIDC signup targets another workspace', async () => {
    const { service, manager, auth, sessions } = prepareAccount(undefined, true);
    manager.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'another-workspace-user' });

    await expect(service.establishSession(null, workspaceId, { issuer, sub: 'new', claims: {} }, 'user@example.test'))
      .rejects.toThrow(UnauthorizedException);

    expect(auth.createNewSsoWorkspaceUser).not.toHaveBeenCalled();
    expect(sessions.generateLoginResultPayload).not.toHaveBeenCalled();
  });

  it('does not provision a user from a workspace-controlled issuer', async () => {
    const { service, manager, auth } = prepareAccount(undefined, true);
    manager.findOne.mockResolvedValueOnce(null);

    await expect(service.establishSession(
      null, workspaceId, { issuer: 'https://other.example.test', sub: 'new', claims: {} }, 'new@example.test'
    )).rejects.toThrow(UnauthorizedException);

    expect(auth.createNewSsoWorkspaceUser).not.toHaveBeenCalled();
  });

  it('applies the workspace domain policy without case sensitivity', async () => {
    const { service, workspace, manager, auth } = prepareAccount(undefined, true);
    Object.assign(workspace, { domain: 'EXAMPLE.TEST' });
    manager.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'new-user' });
    manager.query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ user_id: 'new-user' }]);

    await service.establishSession(
      null, workspaceId, { issuer, sub: 'new', claims: {} }, 'new@example.test'
    );

    expect(auth.createNewSsoWorkspaceUser).toHaveBeenCalledTimes(1);
  });

  it('rejects a new OIDC user outside the workspace domain', async () => {
    const { service, workspace, manager, auth } = prepareAccount(undefined, true);
    Object.assign(workspace, { domain: 'EXAMPLE.TEST' });
    manager.findOne.mockResolvedValueOnce(null);

    await expect(service.establishSession(
      null, workspaceId, { issuer, sub: 'new', claims: {} }, 'new@outside.test'
    )).rejects.toThrow(UnauthorizedException);

    expect(auth.createNewSsoWorkspaceUser).not.toHaveBeenCalled();
  });

  it('does not add a new OIDC user when workspace signup is disabled', async () => {
    const { service, manager, sessions, auth } = prepareAccount();
    manager.findOne.mockResolvedValueOnce(null);

    await expect(service.establishSession(null, workspaceId, { issuer, sub: 'new', claims: {} }, 'new@example.test'))
      .rejects.toThrow(UnauthorizedException);

    expect(auth.createNewSsoWorkspaceUser).not.toHaveBeenCalled();
    expect(sessions.generateLoginResultPayload).not.toHaveBeenCalled();
  });

  it('provisions a new SSO user with an insert and end-user workspace membership', async () => {
    const auth = Object.create(AuthUtilService.prototype) as AuthUtilService;
    const save = jest.fn().mockResolvedValue({ id: 'new-user' });
    const manager = { create: jest.fn((_entity, fields) => fields), save };
    const createOne = jest.fn();
    const attachUserGroup = jest.fn();
    Object.assign(auth, {
      checkUserBanned: jest.fn(),
      organizationUsersRepository: { createOne },
      organizationUsersUtilService: { attachUserGroup },
    });

    await auth.createNewSsoWorkspaceUser(
      { firstName: 'New', lastName: 'User', email: 'new@example.test', sso: 'openid' as never },
      { id: workspaceId },
      manager as never
    );

    expect(save).toHaveBeenCalledWith(User, expect.objectContaining({
      email: 'new@example.test',
      role: 'end-user',
      defaultOrganizationId: workspaceId,
    }));
    expect(createOne).toHaveBeenCalledWith(
      { id: 'new-user' }, expect.objectContaining({ id: workspaceId }), false, manager, 'signup'
    );
    expect(attachUserGroup).toHaveBeenCalledWith(['end-user'], workspaceId, 'new-user', false, manager);
  });

  it('uses an existing issuer/subject binding even if the provider email changes', async () => {
    const { service, workspace, user, manager, sessions } = prepareAccount('tooljet-user');
    const identity = { issuer, sub: '123', claims: { iss: issuer, sub: '123', org_id: '42', external_id: 'source-7' } };

    await service.establishSession(null, workspaceId, identity, 'changed@example.test');

    expect(manager.findOne).toHaveBeenCalledWith(expect.any(Function), {
      where: {
        id: 'tooljet-user',
        status: 'active',
        organizationUsers: { organizationId: workspaceId, status: 'active' },
      },
    });
    expect(sessions.generateLoginResultPayload).toHaveBeenCalledWith(null, user, workspace, true, false, undefined, manager, undefined, {
      configuredOidcIdentity: { issuer: identity.issuer, subject: identity.sub, claims: identity.claims, workspaceId },
    });
  });

  it('rejects a new subject colliding with an existing account binding without starting a session', async () => {
    const { service, manager, sessions } = prepareAccount();
    manager.query.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await expect(
      service.establishSession(
        null,
        workspaceId,
        { issuer, sub: 'another-subject', claims: { iss: issuer, sub: 'another-subject' } },
        'user@example.test'
      )
    ).rejects.toThrow(UnauthorizedException);

    expect(sessions.generateLoginResultPayload).not.toHaveBeenCalled();
  });
});
