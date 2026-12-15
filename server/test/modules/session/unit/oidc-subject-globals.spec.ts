import * as database from '@helpers/database.helper';
import { SessionUtilService } from '@modules/session/util.service';
import { DataSourcesUtilService } from '@modules/data-sources/util.service';

describe('OIDC subject globals', () => {
  afterEach(() => jest.restoreAllMocks());

  it('uses the bound OIDC subject from the active native session', async () => {
    const claims = { iss: 'https://issuer.test', sub: 'subject-42', jwt_payload: { user_id: 'subject-42', org_id: '42', external_id: 'source-7', referral_code: 'EXTRA7' } };
    const manager = {
      findOne: jest.fn().mockResolvedValue({ oidcIdentity: { issuer: claims.iss, subject: claims.sub, claims, workspaceId: 'workspace-1' } }),
    };
    jest.spyOn(database, 'dbTransactionWrap').mockImplementation(async (operation) => operation(manager as never));
    const sessions = Object.create(SessionUtilService.prototype) as SessionUtilService;
    await expect(sessions.verifiedOidcIdentity({ id: 'user-1', sessionId: 'session-1', organizationId: 'workspace-1' } as never))
      .resolves.toEqual(claims);
  });

  it('does not expose a subject from a password or another workspace session', async () => {
    const manager = { findOne: jest.fn().mockResolvedValue({ oidcIdentity: { issuer: 'https://issuer.test', subject: 'subject-42', claims: { iss: 'https://issuer.test', sub: 'subject-42' }, workspaceId: 'workspace-2' } }) };
    jest.spyOn(database, 'dbTransactionWrap').mockImplementation(async (operation) => operation(manager as never));
    const sessions = Object.create(SessionUtilService.prototype) as SessionUtilService;
    await expect(sessions.verifiedOidcIdentity({ id: 'user-1', sessionId: 'session-1', organizationId: 'workspace-1' } as never))
      .resolves.toBeUndefined();
    await expect(sessions.verifiedOidcIdentity({ id: 'user-1', organizationId: 'workspace-1' } as never))
      .resolves.toBeUndefined();
  });

  it('does not resolve claims with a different bound subject', async () => {
    const manager = { findOne: jest.fn().mockResolvedValue({ oidcIdentity: {
      issuer: 'https://issuer.test', subject: 'subject-42', claims: { iss: 'https://issuer.test', sub: 'different' }, workspaceId: 'workspace-1',
    } }) };
    jest.spyOn(database, 'dbTransactionWrap').mockImplementation(async (operation) => operation(manager as never));
    const sessions = Object.create(SessionUtilService.prototype) as SessionUtilService;
    await expect(sessions.verifiedOidcIdentity({ id: 'user-1', sessionId: 'session-1', organizationId: 'workspace-1' } as never))
      .resolves.toBeUndefined();
  });

  it('resolves backend claims from the session', async () => {
    const sources = Object.create(DataSourcesUtilService.prototype) as DataSourcesUtilService;
    const sessions = { verifiedOidcIdentity: jest.fn().mockResolvedValue({ sub: 'subject-42', jwt_payload: { user_id: 'subject-42', org_id: '42', external_id: 'source-7' } }) };
    (sources as never as { sessionUtilService: unknown }).sessionUtilService = sessions;
    await expect(sources.resolveConstants('{{globals.server.currentUser.oidcClaims.sub}}', 'workspace-1', 'env-1',
      { id: 'user-1', sessionId: 'session-1', organizationId: 'workspace-1' } as never))
      .resolves.toBe('subject-42');
    await expect(sources.resolveConstants('{{globals.server.currentUser.oidcClaims.jwt_payload.org_id}}', 'workspace-1', 'env-1',
      { id: 'user-1', sessionId: 'session-1', organizationId: 'workspace-1' } as never))
      .resolves.toBe('42');
    await expect(sources.resolveConstants('{{globals.server.currentUser.oidcClaims.jwt_payload.external_id}}', 'workspace-1', 'env-1',
      { id: 'user-1', sessionId: 'session-1', organizationId: 'workspace-1' } as never))
      .resolves.toBe('source-7');
    expect(sessions.verifiedOidcIdentity).toHaveBeenCalled();
  });
});
