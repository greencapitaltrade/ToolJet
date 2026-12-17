import { PublicAppThorQueryService } from '@modules/data-queries/public-app-thor-query';
import { ConfigService } from '@nestjs/config';
import { Request, Response as ExpressResponse } from 'express';
import { App } from '@entities/app.entity';
import { DataQueriesController } from '@modules/data-queries/controller';
import { DataQueriesService } from '@modules/data-queries/service';
import { APP_TYPES } from '@modules/apps/constants';
import { sanitizeOAuthRequest, sanitizeSentryError } from '@otel/sanitize';

const appId = 'b39d3812-04ee-4868-8cb7-598e6e2e983a';
const workspaceId = '22c74726-95bf-4582-9d8d-fac88670a31f';
const queryId = 'd3cbaf54-0219-4490-aebb-dc86ae7c0804';
const startId = 'bd88a778-8783-4621-b47d-f42f824497e5';
const verifyId = '51f5a178-8f8e-4474-8788-fe95e62ae2ce';
const origin = 'https://portal.example.org';
const token = 'signed.token.value';
const device = 'a'.repeat(43);
const phone = '9876543210';
const app = {
  id: appId,
  organizationId: workspaceId,
  type: APP_TYPES.FRONT_END,
  isPublic: true,
  currentVersionId: 'released',
};
const config = {
  appId,
  workspaceId,
  origin,
  thorOrganizationId: '123',
  thorServiceCode: 'sample',
  thorOrigin: 'http://thor',
  heimdallrOrigin: 'http://heimdallr',
  upstreamOrigin: 'http://destiny',
  queryIds: [queryId, startId, verifyId],
  contextValidation: {
    path: '/v1/referrals/eligibility',
    contextKey: 'onboarding',
    field: 'referral_token',
    expectedOrganizationId: '185',
  },
};

function claims(overrides = {}, status = 200) {
  return new global.Response(null, {
    status,
    headers: {
      'x-gct-org-id': '123',
      'x-gct-user-id': '41',
      'x-gct-phone': phone,
      'x-gct-phone-verified-at': '2026-12-17T10:00:00.000Z',
      'x-gct-app': 'sample',
      ...overrides,
    },
  });
}

const json = (value: unknown) => new global.Response(JSON.stringify(value));

describe('Stateless public app Thor queries', () => {
  const fetched = jest.spyOn(global, 'fetch');
  const originalEdition = process.env.TOOLJET_EDITION;
  const credentials = {
    '{{parameters.publicAppThorToken}}': token,
    '{{parameters.publicAppThorDevice}}': device,
    '{{parameters.publicAppSessionContext}}': { onboarding: 'invitation' },
  };
  const venue = new ConfigService({ PUBLIC_APP_THOR_QUERIES: JSON.stringify([config]) });

  function viewer(id = queryId, settings = venue) {
    const saved = {
      id,
      appVersionId: 'released',
      appVersion: { appId, isPublic: true },
      kind: 'restapi',
      dataSource: { kind: 'restapi' },
      options: {
        publicAppThor: id === startId ? 'otp-start' : id === verifyId ? 'otp-verify' : 'actor',
        method: 'post',
        url: '/v1/intake/{{parameters.id}}',
        responseCache: { enabled: true },
        headers: [['Authorization', 'saved-header']],
        body: [
          ['actor', '{{globals.server.publicAppSession.userId}}'],
          ['phone', '{{globals.server.publicAppSession.phone}}'],
          ['invitation', '{{globals.server.publicAppSession.context.onboarding}}'],
          ['token', '{{parameters.publicAppThorToken}}'],
        ],
      },
    };
    const req = { headers: { origin, 'x-gct-user-id': 'forged', cookie: 'other=value' } } as unknown as Request;
    const res = { req, setHeader: jest.fn() };
    const ordinaryRun = jest.fn();
    const updateOne = jest.fn();
    const service = new DataQueriesService(
      { getOneById: jest.fn().mockResolvedValue(saved), updateOne } as never,
      { runQuery: ordinaryRun } as never,
      null,
      null,
      null
    );
    Object.assign(service, { publicAppThorQueries: new PublicAppThorQueryService(settings) });
    const controller = new DataQueriesController(service);
    const run = (inputs = credentials) =>
      controller.runQuery(
        undefined,
        app as App,
        id,
        {
          cacheControl: 'refresh',
          options: { url: '//elsewhere.example.org', method: 'delete' },
          resolvedOptions: {
            '{{parameters.id}}': 'safe-id',
            '{{globals.server.publicAppSession.userId}}': '999',
            ...inputs,
          },
        },
        res as unknown as ExpressResponse
      );
    return { saved, req, res, ordinaryRun, updateOne, service, run };
  }

  beforeEach(() => {
    process.env.TOOLJET_EDITION = 'ce';
    fetched.mockReset();
  });
  afterEach(() => {
    if (originalEdition === undefined) delete process.env.TOOLJET_EDITION;
    else process.env.TOOLJET_EDITION = originalEdition;
  });
  afterAll(() => fetched.mockRestore());

  it('verifies each request and sends only verified identity and the saved packet privately', async () => {
    const { run, ordinaryRun, updateOne, res } = viewer();
    fetched.mockResolvedValueOnce(claims()).mockResolvedValueOnce(json({ ok: true }));
    fetched.mockResolvedValueOnce(claims()).mockResolvedValueOnce(json({ ok: true }));
    await expect(run()).resolves.toEqual({ status: 'ok', data: { ok: true } });
    await expect(run()).resolves.toEqual({ status: 'ok', data: { ok: true } });
    expect(fetched.mock.calls.map(([url]) => url)).toEqual([
      'http://heimdallr/',
      'http://destiny/v1/intake/safe-id',
      'http://heimdallr/',
      'http://destiny/v1/intake/safe-id',
    ]);
    expect(fetched.mock.calls[0][1]).toMatchObject({
      headers: { cookie: 'authorization=' + token + '; device=' + device },
      redirect: 'error',
    });
    expect(fetched.mock.calls[1][1]).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-gct-user-id': '41',
        'x-gct-phone': phone,
        'x-gct-org-id': '123',
        'x-gct-thor-app': 'sample',
      },
      body: JSON.stringify({ actor: '41', phone, invitation: 'invitation' }),
    });
    expect(JSON.stringify(fetched.mock.calls[1][1])).not.toContain(token);
    expect(ordinaryRun).not.toHaveBeenCalled();
    expect(updateOne).not.toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  it.each([
    [{ 'x-gct-org-id': '185' }, 200],
    [{ 'x-gct-app': 'other' }, 200],
    [{ 'x-gct-phone': '' }, 200],
    [{ 'x-gct-phone-verified-at': '' }, 200],
    [{ 'x-gct-user-id': 'forged' }, 200],
    [{ 'x-gct-token-refreshed': '1' }, 200],
    [{}, 401],
  ])('denies rejected identity before parsing the saved path', async (headers, status) => {
    const { run, saved, ordinaryRun } = viewer();
    saved.options.url = 'invalid path';
    fetched.mockResolvedValueOnce(claims(headers, status));
    await expect(run()).rejects.toMatchObject({ status: 403 });
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(ordinaryRun).not.toHaveBeenCalled();
  });

  it('fails closed for an unapproved query, wrong release, missing credentials or off-origin browser', async () => {
    await expect(viewer('different-query').run()).rejects.toMatchObject({ status: 403 });
    const outdated = viewer();
    outdated.saved.appVersionId = 'draft';
    await expect(outdated.run()).rejects.toMatchObject({ status: 403 });
    const malformed = viewer();
    await expect(
      malformed.run({ ...credentials, '{{parameters.publicAppThorToken}}': 'bad;cookie' })
    ).rejects.toMatchObject({ status: 403 });
    const offOrigin = viewer();
    offOrigin.req.headers.origin = 'https://elsewhere.example.org';
    await expect(offOrigin.run()).rejects.toMatchObject({ status: 403 });
    expect(fetched).not.toHaveBeenCalled();
  });

  it('checks the Destiny invitation before sending OTP to scoped Thor and returns no Thor response data', async () => {
    const { run } = viewer(startId);
    const input = { ...credentials, '{{parameters.phone}}': phone };
    fetched.mockResolvedValueOnce(json({ eligible: true, organization_id: 123 }));
    await expect(run(input)).rejects.toMatchObject({ status: 403 });
    expect(fetched).toHaveBeenCalledTimes(1);
    fetched.mockClear();
    fetched
      .mockResolvedValueOnce(json({ eligible: true, organization_id: 185 }))
      .mockResolvedValueOnce(json({ id: 41 }));
    await expect(run(input)).resolves.toEqual({ status: 'ok', data: { requested: true } });
    expect(fetched.mock.calls[0]).toEqual([
      'http://destiny/v1/referrals/eligibility',
      expect.objectContaining({
        body: JSON.stringify({ referral_token: 'invitation' }),
      }),
    ]);
    expect(fetched.mock.calls[1]).toEqual([
      'http://thor/v1/session',
      expect.objectContaining({
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-gct-app': 'sample' },
        body: JSON.stringify({ organization_id: '123', service_code: 'sample', phone, device }),
      }),
    ]);
  });

  it('returns only the matching, independently verified Thor token to the browser after OTP', async () => {
    const { run } = viewer(verifyId);
    fetched
      .mockResolvedValueOnce(json({ eligible: true, organization_id: 185 }))
      .mockResolvedValueOnce(json({ id: 41, token, extra: 'private' }))
      .mockResolvedValueOnce(claims());
    const input = { ...credentials, '{{parameters.phone}}': phone, '{{parameters.otp}}': '012345' };
    await expect(run(input)).resolves.toEqual({ status: 'ok', data: { token } });
    expect(fetched.mock.calls[1][1]).toMatchObject({
      method: 'PUT',
      body: JSON.stringify({
        organization_id: '123',
        service_code: 'sample',
        phone,
        device,
        otp: '012345',
      }),
    });
    expect(fetched.mock.calls[2][0]).toBe('http://heimdallr/');
  });

  it('blocks public service origins at startup and redacts native viewer packets', () => {
    expect(() =>
      viewer(
        queryId,
        new ConfigService({
          PUBLIC_APP_THOR_QUERIES: JSON.stringify([{ ...config, upstreamOrigin: 'https://public.example.org' }]),
        })
      )
    ).toThrow('Invalid PUBLIC_APP_THOR_QUERIES configuration');
    const url = '/api/data-queries/' + verifyId + '/run';
    const request = { url, body: { token, otp: '012345' }, headers: { cookie: 'authorization=' + token } };
    expect(JSON.stringify(sanitizeOAuthRequest(request))).not.toMatch(/signed\.token|012345|authorization/);
    expect(sanitizeSentryError({ request } as never)).toBeNull();
  });
});
