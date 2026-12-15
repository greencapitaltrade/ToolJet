import * as database from '@helpers/database.helper';
import { SessionUtilService } from '@modules/session/util.service';
import { DataSourcesUtilService } from '@modules/data-sources/util.service';

describe('OIDC subject globals', () => {
  afterEach(() => jest.restoreAllMocks());

  it('uses the bound OIDC subject from the active native session', async () => {
    const manager = {
      findOne: jest.fn().mockResolvedValue({ oidcIdentity: { issuer: 'https://issuer.test', subject: 'thor-42', orgId: '185', workspaceId: 'workspace-1' } }),
    };
    jest.spyOn(database, 'dbTransactionWrap').mockImplementation(async (operation) => operation(manager as never));
    const sessions = Object.create(SessionUtilService.prototype) as SessionUtilService;
    await expect(sessions.verifiedOidcIdentity({ id: 'user-1', sessionId: 'session-1', organizationId: 'workspace-1' } as never))
      .resolves.toEqual({ subject: 'thor-42', orgId: '185' });
  });

  it('does not expose a subject from a password or another workspace session', async () => {
    const manager = { findOne: jest.fn().mockResolvedValue({ oidcIdentity: { issuer: 'https://issuer.test', subject: 'thor-42', orgId: '185', workspaceId: 'workspace-2' } }) };
    jest.spyOn(database, 'dbTransactionWrap').mockImplementation(async (operation) => operation(manager as never));
    const sessions = Object.create(SessionUtilService.prototype) as SessionUtilService;
    await expect(sessions.verifiedOidcIdentity({ id: 'user-1', sessionId: 'session-1', organizationId: 'workspace-1' } as never))
      .resolves.toBeUndefined();
    await expect(sessions.verifiedOidcIdentity({ id: 'user-1', organizationId: 'workspace-1' } as never))
      .resolves.toBeUndefined();
  });

  it('does not resolve template syntax supplied as an OIDC subject', async () => {
    const manager = { findOne: jest.fn().mockResolvedValue({ oidcIdentity: {
      issuer: 'https://issuer.test', subject: '{{secrets.API_KEY}}', orgId: '185', workspaceId: 'workspace-1',
    } }) };
    jest.spyOn(database, 'dbTransactionWrap').mockImplementation(async (operation) => operation(manager as never));
    const sessions = Object.create(SessionUtilService.prototype) as SessionUtilService;
    await expect(sessions.verifiedOidcIdentity({ id: 'user-1', sessionId: 'session-1', organizationId: 'workspace-1' } as never))
      .resolves.toBeUndefined();
  });

  it('resolves the backend global from the session, ignoring a supplied subject', async () => {
    const sources = Object.create(DataSourcesUtilService.prototype) as DataSourcesUtilService;
    const sessions = { verifiedOidcIdentity: jest.fn().mockResolvedValue({ subject: 'thor-42', orgId: '185' }) };
    (sources as never as { sessionUtilService: unknown }).sessionUtilService = sessions;
    await expect(sources.resolveConstants('{{globals.server.currentUser.subject}}', 'workspace-1', 'env-1',
      { id: 'user-1', sessionId: 'session-1', organizationId: 'workspace-1' } as never))
      .resolves.toBe('thor-42');
    await expect(sources.resolveConstants('{{globals.server.currentUser.orgId}}', 'workspace-1', 'env-1',
      { id: 'user-1', sessionId: 'session-1', organizationId: 'workspace-1' } as never))
      .resolves.toBe('185');
    expect(sessions.verifiedOidcIdentity).toHaveBeenCalled();
  });
});
