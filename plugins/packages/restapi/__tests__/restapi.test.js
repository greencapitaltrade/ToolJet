'use strict';

const { HTTPError } = require('got');
const RestapiQueryService = require('../lib').default;

describe('REST API error metadata', () => {
  it('redacts request cookies and response cookies in every error field', () => {
    const requestHeaders = { Cookie: 'session=secret', Accept: 'application/json' };
    const responseHeaders = { 'Set-Cookie': 'session=secret', 'Content-Type': 'application/json' };
    const error = Object.assign(Object.create(HTTPError.prototype), {
      message: 'Response code 401',
      request: {
        requestUrl: 'https://example.test/path',
        options: { url: new URL('https://example.test/path'), headers: requestHeaders },
      },
      response: { statusCode: 401, body: '{}', headers: responseHeaders },
    });
    const service = new RestapiQueryService();

    let thrown;
    try {
      service.handleError(error, {});
    } catch (caught) {
      thrown = caught;
    }

    expect(thrown.metadata.request.requestHeaders).toEqual({ Cookie: '[REDACTED]', Accept: 'application/json' });
    expect(thrown.metadata.response.headers).toEqual({ 'Set-Cookie': '[REDACTED]', 'Content-Type': 'application/json' });
    expect(thrown.data.requestObject.requestHeaders).toEqual(thrown.metadata.request.requestHeaders);
    expect(thrown.data.responseObject.headers).toEqual(thrown.metadata.response.headers);
    expect(thrown.data.responseHeaders).toEqual(thrown.metadata.response.headers);
    expect(requestHeaders.Cookie).toBe('session=secret');
  });
});
