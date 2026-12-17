import { randomUUID } from 'crypto';
import { AllExceptionsFilter } from '@modules/app/filters/all-exceptions-filter';
import { ArgumentsHost, BadRequestException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { sanitizeOAuthRequest, sanitizeOAuthUrl, sanitizeSentryError } from '@otel/sanitize';
import { Logger, PinoLogger } from 'nestjs-pino';

/** @group platform */
describe('AllExceptionsFilter logging', () => {
  const lines: string[] = [];
  const logger = new Logger(new PinoLogger({ pinoHttp: [{}, { write: (line: string) => lines.push(line) }] }), {});
  const filter = new AllExceptionsFilter(logger);
  const transactionId = '123456789012345';

  function report(exception: Error, url: string, headers: Record<string, string>, method = 'GET') {
    const response = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      locals: { tj_transactionId: transactionId },
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ method, url, headers }),
        getResponse: () => response,
      }),
    } as unknown as ArgumentsHost;
    filter.catch(exception, host);
    return response;
  }

  beforeEach(() => {
    lines.length = 0;
  });

  it('logs a rejected OIDC callback without request credentials or exception contents', () => {
    const code = randomUUID();
    const state = randomUUID();
    const cookie = randomUUID();
    const authorization = randomUUID();
    const provider = randomUUID();
    const referer = randomUUID();
    const route = '/tooljet/api/oauth/oidc/callback';
    const url = `${route}?code=${code}&state=${state}`;
    const message = 'OIDC sign-in could not be completed';
    const exception = Object.assign(new UnauthorizedException(message), { providerResponse: provider });
    exception.stack = `Unexpected provider response: ${provider}`;

    const response = report(exception, url, {
      cookie: `tj_oidc_flow=${cookie}`,
      authorization: `Bearer ${authorization}`,
      referer: `https://tooljet.example${route}?error_description=${referer}`,
    });

    expect(response.status).toHaveBeenCalledWith(401);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401, message }));
    expect(lines.length).toBe(1);
    expect(
      [code, state, cookie, authorization, provider, referer].some((sensitive) => lines[0].includes(sensitive))
    ).toBe(false);
    expect(JSON.parse(lines[0])).toMatchObject({ method: 'GET', url: route, statusCode: 401, transactionId });
  });

  it('redacts credentials when an unknown route receives OAuth credentials', () => {
    const route = '/tooljet/api/unknown/callback';
    const code = randomUUID();
    const state = randomUUID();
    const url = `${route}?code=${code}&state=${state}`;
    const response = report(new NotFoundException(`Cannot GET ${url}`), url, {});

    expect(response.status).toHaveBeenCalledWith(404);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(code);
    expect(lines[0]).not.toContain(state);
    expect(JSON.parse(lines[0])).toMatchObject({ method: 'GET', url: route, statusCode: 404, transactionId });
  });

  it('retains method, URL, status, correlation and exception diagnosis for ordinary failures', () => {
    const url = '/api/apps/example?view=summary';
    const cookie = randomUUID();
    const customHeader = randomUUID();
    const referer = randomUUID();
    const response = report(new NotFoundException('Application not found'), url, {
      cookie,
      'x-custom-access': customHeader,
      referer: `https://tooljet.example/api/source/${referer}`,
    });

    expect(response.status).toHaveBeenCalledWith(404);
    expect(lines.length).toBe(1);
    expect(lines[0]).not.toContain(cookie);
    expect(lines[0]).not.toContain(customHeader);
    expect(lines[0]).not.toContain(referer);
    expect(JSON.parse(lines[0])).not.toHaveProperty('headers');
    expect(JSON.parse(lines[0])).toMatchObject({
      method: 'GET',
      url,
      statusCode: 404,
      transactionId,
      msg: expect.stringContaining('Application not found'),
    });
  });

  it.each([
    ['PUT', '/api/public-app-sessions/example/otp'],
    ['POST', '/tooljet/api/data-queries/example/run/'],
  ])('keeps the original exception and malformed body out of logs and Sentry for %s %s', (method, route) => {
    const samples = ['5550000123', '654321', 'test-referral-code', 'synthetic.jwt.content'];
    const body = samples.join(' ');
    const exception = Object.assign(new BadRequestException(`Malformed JSON: ${body}`), { body });
    const headers = { authorization: samples[3], cookie: samples[3] };
    const response = report(exception, route, headers, method);

    expect(response.status).toHaveBeenCalledWith(400);
    expect(lines).toHaveLength(1);
    const log = JSON.parse(lines[0]);
    delete log.time;
    delete log.pid;
    for (const sample of samples) expect(JSON.stringify(log)).not.toContain(sample);
    expect(log).toMatchObject({ method, url: route, statusCode: 400, transactionId });

    expect(
      sanitizeSentryError({
        type: undefined,
        request: { url: `https://tooljet.example${route}?context=${samples[2]}`, data: body, headers },
        exception: { values: [{ value: exception.message }] },
      })
    ).toBeNull();
  });

  it('preserves ordinary Sentry errors and removes submitted LLM key data', () => {
    const ordinary = {
      type: undefined,
      request: { url: 'https://tooljet.example/api/apps', data: { format: 'json' } },
    };
    const llm = {
      type: undefined,
      request: { url: 'https://tooljet.example/api/ai/test-key', data: { key: 'fixture-provider-key' } },
    };
    expect(sanitizeSentryError(ordinary)).toEqual(ordinary);
    expect(sanitizeSentryError(llm)).toEqual({ type: undefined, request: { url: llm.request.url } });
  });
});

/** @group platform */
describe('configured OIDC HTTP telemetry', () => {
  it.each(['/api/oauth/oidc/start', '/tooljet/api/oauth/oidc/callback/'])(
    'strips provider parameters from %s and its referer',
    (path) => {
      const value = randomUUID();
      const url = `${path}?error_description=${value}`;
      const referer = `https://tooljet.example${url}`;
      const request = {
        id: 1,
        method: 'GET',
        url,
        query: { error_description: value },
        headers: { referer, cookie: value, authorization: value },
      };
      const safeRequest = sanitizeOAuthRequest(request);

      expect(JSON.stringify(safeRequest).includes(value)).toBe(false);
      expect(safeRequest).toEqual({ id: 1, method: 'GET', url: path });
      const safeReferer = sanitizeOAuthUrl(referer);
      expect(String(safeReferer).includes(value)).toBe(false);
      expect(safeReferer).toBe(`https://tooljet.example${path}`);
    }
  );
});
