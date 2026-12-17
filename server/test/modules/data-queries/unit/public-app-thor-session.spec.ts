import {
  PublicAppThorSessionService,
  publicSessionBody,
  publicSessionMultipart,
  publicSessionPath,
} from '@modules/data-queries/public-app-thor-session';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { APP_TYPES } from '@modules/apps/constants';
import { WORKSPACE_STATUS } from '@modules/users/constants/lifecycle';
import { sanitizeOAuthRequest } from '@otel/sanitize';

const appId = 'b39d3812-04ee-4868-8cb7-598e6e2e983a';
const workspaceId = '22c74726-95bf-4582-9d8d-fac88670a31f';
const queryId = 'd3cbaf54-0219-4490-aebb-dc86ae7c0804';
const origin = 'https://portal.example.org';
const app = {
  id: appId,
  organizationId: workspaceId,
  type: APP_TYPES.FRONT_END,
  isPublic: true,
  currentVersionId: 'released',
};
const context = { onboarding: 'opaque-invitation' };
const actor = { userId: '41', phone: '9876543210', orgId: '123', app: 'sample' };

function request(cookie = '', requestOrigin = origin, remoteAddress = '192.0.2.1'): Request {
  return { headers: { origin: requestOrigin, cookie }, socket: { remoteAddress } } as Request;
}

describe('Public app Thor sessions', () => {
  const records = new Map<string, string>();
  const rates = new Map<string, number>();
  const redis = {
    set: jest.fn(async (key, value) => {
      records.set(key, value);
      return 'OK';
    }),
    get: jest.fn(async (key) => records.get(key)),
    del: jest.fn(async (key) => Number(records.delete(key))),
    eval: jest.fn(async (_script: string, _count: number, key: string) => {
      const count = (rates.get(key) ?? 0) + 1;
      rates.set(key, count);
      return count;
    }),
  };
  const apps = { findOneById: jest.fn() };
  const organizations = { getSingleOrganizationWithId: jest.fn() };
  const versions = { findOneBy: jest.fn() };
  const res = { cookie: jest.fn(), setHeader: jest.fn(), clearCookie: jest.fn() };
  const fetchSpy = jest.spyOn(global, 'fetch');
  const claims = (orgId = actor.orgId) =>
    new global.Response(null, {
      headers: {
        'x-gct-org-id': orgId,
        'x-gct-user-id': actor.userId,
        'x-gct-phone': actor.phone,
        'x-gct-app': actor.app,
      },
    });

  function service(
    contextValidation?: { path: string; contextKey: string; field: string; expectedOrganizationId: string },
    trustedProxyCidrs?: string[]
  ) {
    return new PublicAppThorSessionService(
      new ConfigService({
        PUBLIC_APP_THOR_SESSIONS: JSON.stringify([
          {
            appId,
            workspaceId,
            origin,
            thorOrganizationId: '123',
            thorServiceCode: 'sample',
            thorOrigin: 'https://thor.example.org',
            heimdallrOrigin: 'https://auth.example.org',
            upstreamOrigin: 'https://api.example.org',
            queryIds: [queryId],
            contextValidation,
            trustedProxyCidrs,
          },
        ]),
      }),
      apps as never,
      organizations as never,
      { getClient: () => redis } as never,
      versions as never
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    records.clear();
    rates.clear();
    fetchSpy.mockReset();
    apps.findOneById.mockResolvedValue(app);
    versions.findOneBy.mockResolvedValue({ isPublic: true });
    organizations.getSingleOrganizationWithId.mockResolvedValue({ status: WORKSPACE_STATUS.ACTIVE });
  });

  afterAll(() => fetchSpy.mockRestore());

  function browserCookie(index: number): string {
    const [name, value] = res.cookie.mock.calls[index];
    return `${name}=${value}`;
  }

  async function verified(organization = actor.orgId) {
    const bridge = service();
    fetchSpy.mockResolvedValueOnce(ResponseJson({ id: 41 }));
    await bridge.start(appId, request(), res as never, { phone: actor.phone, context });
    fetchSpy.mockResolvedValueOnce(ResponseJson({ id: 41, token: 'signed.token.contents' }));
    fetchSpy.mockResolvedValueOnce(claims(organization));
    const result = bridge.verify(appId, request(browserCookie(0)), res as never, { otp: '123456' });
    return { bridge, result };
  }

  it('gives each client behind an authorized ingress its own quota and ignores spoofed earlier hops', async () => {
    const bridge = service(undefined, ['192.0.2.1/32']);
    const ingress = request('', origin, '::ffff:192.0.2.1');
    fetchSpy.mockImplementation(async () => ResponseJson({ id: 41 }));

    for (let attempt = 0; attempt < 12; attempt++) {
      ingress.headers['x-forwarded-for'] = `203.0.113.${attempt + 1}, 198.51.100.4`;
      await bridge.start(appId, ingress, res as never, { phone: String(5550000100 + attempt), context });
    }
    ingress.headers['x-forwarded-for'] = '203.0.113.200, 198.51.100.4';
    await expect(bridge.start(appId, ingress, res as never, { phone: '5550000150', context })).rejects.toMatchObject({
      status: 429,
    });

    ingress.headers['x-forwarded-for'] = '203.0.113.200, 198.51.100.5';
    await expect(bridge.start(appId, ingress, res as never, { phone: '5550000150', context })).resolves.toEqual({
      authenticated: false,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(13);
  });

  it('ignores forwarded addresses from a direct caller and denies missing or invalid addresses from trusted peers', async () => {
    const bridge = service(undefined, ['192.0.2.2/32']);
    const direct = request();
    fetchSpy.mockImplementation(async () => ResponseJson({ id: 41 }));

    direct.headers['x-forwarded-for'] = '198.51.100.4';
    await bridge.start(appId, direct, res as never, { phone: actor.phone, context });
    direct.headers['x-forwarded-for'] = '198.51.100.5';
    await bridge.start(appId, direct, res as never, { phone: actor.phone, context });
    expect(redis.eval.mock.calls[0][2]).toBe(redis.eval.mock.calls[2][2]);

    const ingress = request('', origin, '192.0.2.2');
    await expect(bridge.start(appId, ingress, res as never, { phone: actor.phone, context })).rejects.toMatchObject({
      status: 503,
    });
    ingress.headers['x-forwarded-for'] = '198.51.100.4, invalid';
    await expect(bridge.start(appId, ingress, res as never, { phone: actor.phone, context })).rejects.toMatchObject({
      status: 503,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it.each(['0.0.0.0/0', '::/0', 'loopback', '192.0.2.1/33', '192.0.2.1/not-a-prefix'])(
    'refuses to start with an invalid or unrestricted proxy network %s',
    (cidr) => {
      expect(() => service(undefined, [cidr])).toThrow('Invalid PUBLIC_APP_THOR_SESSIONS configuration');
    }
  );

  it('provides an opaque host-only cookie after verification and authorizes only the pinned context', async () => {
    const { bridge, result } = await verified();
    await expect(result).resolves.toEqual({ authenticated: true });
    expect(res.cookie.mock.calls[1][1]).not.toContain('signed.token');
    expect(res.cookie.mock.calls[1][2]).toMatchObject({ secure: true, httpOnly: true, sameSite: 'lax', path: '/' });
    const config = bridge.getConfig(appId);
    const browser = request(browserCookie(1));
    await expect(bridge.getSession(config, browser, { onboarding: 'other-invitation' })).rejects.toThrow();
    fetchSpy.mockResolvedValueOnce(claims());
    await expect(bridge.getSession(config, browser, context)).resolves.toMatchObject({ actor });
    await expect(bridge.getSession(config, request(''), context)).rejects.toThrow();
  });

  it('runs only the saved method and path and sends no client-selected identity or credentials', async () => {
    const { bridge, result } = await verified();
    await result;
    fetchSpy.mockResolvedValueOnce(claims());
    fetchSpy.mockResolvedValueOnce(ResponseJson({ accepted: true }));
    const config = bridge.getConfig(appId);
    const browser = request(browserCookie(1));
    browser.headers['x-gct-user-id'] = '999';
    browser.headers.authorization = 'attacker-value';
    const query = {
      options: {
        method: 'post',
        url: '/v1/cases/{{parameters.id}}',
        headers: [['Authorization', '{{parameters.secret}}']],
        body: [
          ['owner', '{{globals.server.publicAppSession.userId}}'],
          ['optional', '{{parameters.missing}}'],
        ],
      },
    };
    const input = {
      '{{parameters.publicAppSessionContext}}': context,
      '{{parameters.id}}': 'case-42',
      '{{parameters.secret}}': 'secret-value',
      '{{globals.server.publicAppSession.userId}}': '999',
      url: '//elsewhere.example.org',
      method: 'DELETE',
    };
    await expect(bridge.run(config, query as never, input, browser, res as never)).resolves.toEqual({
      status: 'ok',
      data: { accepted: true },
    });
    const [url, outgoing] = fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1];
    expect(url).toBe('https://api.example.org/v1/cases/case-42');
    expect(outgoing).toMatchObject({ method: 'POST', redirect: 'error', body: '{"owner":"41"}' });
    expect(outgoing.headers).toEqual({
      'content-type': 'application/json',
      'x-gct-org-id': '123',
      'x-gct-user-id': '41',
      'x-gct-phone': '9876543210',
      'x-gct-thor-app': 'sample',
    });
  });

  it('rejects claims from a different Thor organization even when OTP succeeds', async () => {
    const { result } = await verified('124');
    await expect(result).rejects.toThrow();
    expect(res.cookie).toHaveBeenCalledTimes(1);
  });

  it('checks context eligibility without actor headers and blocks an ineligible OTP request', async () => {
    const bridge = service({
      path: '/v1/scope',
      contextKey: 'onboarding',
      field: 'invitation',
      expectedOrganizationId: '456',
    });
    fetchSpy.mockResolvedValueOnce(ResponseJson({ eligible: true, organization_id: '999' }));
    const browser = request();
    browser.headers['x-gct-user-id'] = '999';
    await expect(bridge.start(appId, browser, res as never, { phone: actor.phone, context })).rejects.toThrow();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://api.example.org/v1/scope');
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
    expect(init.body).toBe('{"invitation":"opaque-invitation"}');
    expect(res.cookie).not.toHaveBeenCalled();
    fetchSpy.mockResolvedValueOnce(ResponseJson({ eligible: true, organization_id: '456' }));
    fetchSpy.mockResolvedValueOnce(ResponseJson({ id: 41 }));
    await expect(bridge.start(appId, browser, res as never, { phone: actor.phone, context })).resolves.toEqual({
      authenticated: false,
    });
    const [thorUrl, thorRequest] = fetchSpy.mock.calls[2];
    expect(thorUrl).toBe('https://thor.example.org/v1/session');
    expect(JSON.parse(thorRequest.body as string).organization_id).toBe('123');
  });

  it('rejects cross-origin requests and unpublished apps before calling Thor', async () => {
    const bridge = service();
    await expect(
      bridge.start(appId, request('', 'https://elsewhere.example.org'), res as never, { phone: actor.phone, context })
    ).rejects.toThrow();
    apps.findOneById.mockResolvedValue({ ...app, currentVersionId: null });
    await expect(bridge.start(appId, request(), res as never, { phone: actor.phone, context })).rejects.toThrow();
    apps.findOneById.mockResolvedValue(app);
    versions.findOneBy.mockResolvedValue({ isPublic: false });
    await expect(bridge.start(appId, request(), res as never, { phone: actor.phone, context })).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails closed for a marked query that has not been added to the allowlist', () => {
    const bridge = service();
    const options = { publicAppSessionContext: '{{parameters.publicAppSessionContext}}' };
    const query = {
      id: 'incoming',
      appVersionId: 'released',
      appVersion: { isPublic: true },
      kind: 'restapi',
      options,
    };
    expect(bridge.shouldInspect(query.id, app as never)).toBe(true);
    expect(() => bridge.queryConfig(app as never, query as never)).toThrow();
    const copiedApp = { ...app, id: 'other-app', appVersions: [{ dataQueries: [query] }] };
    expect(bridge.shouldInspect(query.id, copiedApp as never)).toBe(true);
    expect(() => bridge.queryConfig(copiedApp as never, query as never)).toThrow();
  });

  it('matches only the configured query on the current public release', () => {
    const bridge = service();
    expect(
      bridge.queryConfig(
        app as never,
        { id: queryId, appVersionId: 'released', appVersion: { isPublic: true }, kind: 'restapi' } as never
      )
    ).toBeTruthy();
    expect(
      bridge.queryConfig(
        app as never,
        { id: 'other', appVersionId: 'released', appVersion: { isPublic: true }, kind: 'restapi' } as never
      )
    ).toBeUndefined();
    for (const wrong of [
      { ...app, isPublic: false },
      { ...app, currentVersionId: 'draft' },
      { ...app, organizationId: 'wrong' },
    ]) {
      expect(() =>
        bridge.queryConfig(
          wrong as never,
          { id: queryId, appVersionId: 'released', appVersion: { isPublic: true }, kind: 'restapi' } as never
        )
      ).toThrow();
    }
  });
});

function ResponseJson(body: object) {
  return new global.Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
}

describe('protected saved REST templates', () => {
  it('allows only safe per-segment substitutions against a fixed saved relative URL', () => {
    expect(publicSessionPath('/v1/cases/{{parameters.id}}', { '{{parameters.id}}': 'case-42' })).toBe(
      '/v1/cases/case-42'
    );
    for (const injected of ['//another.example', '..', 'case?limit=0', 'a%2fb']) {
      expect(() => publicSessionPath('/v1/cases/{{parameters.id}}', { '{{parameters.id}}': injected })).toThrow();
    }
    expect(() => publicSessionPath('{{parameters.url}}', { '{{parameters.url}}': 'https://example.org' })).toThrow();
  });

  it('resolves reserved actor and referral values from the verified session', () => {
    const template = [
      [
        'input',
        {
          owner: '{{globals.server.publicAppSession.userId}}',
          referral_token: '{{globals.server.publicAppSession.context.onboarding}}',
        },
      ],
    ];
    const substitutions = {
      '{{globals.server.publicAppSession.userId}}': '666',
      '{{globals.server.publicAppSession.context.onboarding}}': 'swapped',
    };
    expect(publicSessionBody(template, substitutions, actor, context)).toEqual({
      input: { owner: '41', referral_token: context.onboarding },
    });
  });
});

describe('public session privacy and document payloads', () => {
  it('preserves structured multipart fields and enforces the 10 MiB decoded total', async () => {
    const file = { name: 'evidence.txt', type: 'text/plain', base64Data: 'ZG9jdW1lbnQ=' };
    const form = publicSessionMultipart({ file, data: { token: 'bound' } });
    expect(form.get('data')).toBe('{"token":"bound"}');
    expect(await (form.get('file') as File).text()).toBe('document');

    const limit = 10 * 1024 * 1024;
    const limitFile = { ...file, base64Data: Buffer.alloc(limit).toString('base64') };
    const multipart = publicSessionMultipart({ file: limitFile, data: { token: 'bound' } });
    const received = await new global.Response(multipart).formData();
    expect(received.get('file')).toMatchObject({ name: file.name, type: file.type, size: limit });
    expect(received.get('data')).toBe('{"token":"bound"}');
    expect(() => publicSessionMultipart({ file: limitFile, extra: file })).toThrow('Saved REST file is too large');
    expect(() =>
      publicSessionMultipart({ file: { ...file, base64Data: Buffer.alloc(limit + 1).toString('base64') } })
    ).toThrow();
  });

  it('omits OTP, invitation, and cookie data from the request trace', () => {
    const url = `/api/public-app-sessions/${appId}/otp`;
    expect(
      sanitizeOAuthRequest({ url, method: 'PUT', body: { otp: '123456', context }, headers: { cookie: 'params' } })
    ).toEqual({ id: undefined, url, method: 'PUT' });
  });
});
