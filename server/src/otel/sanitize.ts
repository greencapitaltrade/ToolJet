import type { ErrorEvent } from '@sentry/nestjs';

const CREDENTIAL_KEYS =
  /^(?:password|current_password|new_password|token|access_token|refresh_token|subject_token|actor_token|id_token|client_secret|code|code_verifier|code_challenge|state|ticket|bootstrap|nonce|clientSecret|csrfToken|secret|api[_-]?(?:key|secret)|x-tooljet-llm-config|x-tooljet-attachment-token|authorization|cookie|tj_oauth_viewer|x-tooljet-delegation|x-tooljet-oauth-csrf)$/i;

/** LLM settings requests can contain manually entered provider credentials, including in invalid inputs. */
export function isLlmKeyRequest(url: unknown): boolean {
  return typeof url === 'string' && /\/ai\/(?:test-key|update-key)\/?(?:[?#]|$)/i.test(url);
}

/** Keep credentials out of trace attributes. */
export function sanitizeTraceObject(value: any): any {
  if (Array.isArray(value)) return value.map(sanitizeTraceObject);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => typeof item !== 'function')
      .map(([key, item]) => [key, CREDENTIAL_KEYS.test(key) ? '[REDACTED]' : sanitizeTraceObject(item)])
  );
}

/** Remove authorization parameters and browser interaction handles from HTTP telemetry. */
export function sanitizeOAuthUrl(value: unknown): unknown {
  if (typeof value !== 'string' || !value) return value;
  try {
    const url = new URL(value, 'http://telemetry.invalid');
    const oauthPath = /\/(?:mcp-oauth|mcp\/consent)(?:\/|$)/.test(url.pathname) || isSensitiveHttpRequest(url.pathname);
    const oauthReturn = /(?:mcp(?:%2f|\/)consent)/i.test(url.search);
    const secretQuery = [...url.searchParams.keys()].some((key) => CREDENTIAL_KEYS.test(key));
    if (!oauthPath && !oauthReturn && !secretQuery) return value;
    const path = url.pathname.replace(/(\/mcp-oauth\/interactions\/)[^/]+/, '$1[REDACTED]');
    return value.startsWith('/') ? path : `${url.origin}${path}`;
  } catch {
    return '[REDACTED URL]';
  }
}

export function isConfiguredOidcRequest(url: unknown): boolean {
  return typeof url === 'string' && /\/api\/oauth\/oidc\/(?:start|callback)\/?$/i.test(url.split(/[?#]/, 1)[0]);
}

export function isPublicAppSessionRequest(url: unknown): boolean {
  return typeof url === 'string' && /\/api\/public-app-sessions(?:\/|$)/i.test(url.split(/[?#]/, 1)[0]);
}

export function isSavedQueryRun(url: unknown): boolean {
  return typeof url === 'string' && /\/api\/data-queries\/[^/]+\/run\/?$/i.test(url.split(/[?#]/, 1)[0]);
}

export function isSensitiveHttpRequest(url: unknown): boolean {
  return isConfiguredOidcRequest(url) || isPublicAppSessionRequest(url) || isSavedQueryRun(url);
}

export function sanitizeSentryError(event: ErrorEvent): ErrorEvent | null {
  if (isSensitiveHttpRequest(event.request?.url)) return null;
  if (event.request && isLlmKeyRequest(event.request.url)) delete event.request.data;
  return event;
}

export function sanitizeOAuthRequest(request: any): any {
  const url = sanitizeOAuthUrl(request.url);
  if (isSensitiveHttpRequest(request.url)) {
    return { id: request.id, method: request.method, url };
  }

  const oauth = typeof request.url === 'string' && request.url.includes('/mcp-oauth/');
  return {
    ...request,
    url,
    ...(request.query ? { query: oauth ? '[REDACTED]' : sanitizeTraceObject(request.query) } : {}),
    ...(request.params && oauth ? { params: '[REDACTED]' } : {}),
    ...(request.body ? { body: isLlmKeyRequest(request.url) ? '[REDACTED]' : sanitizeTraceObject(request.body) } : {}),
    ...(request.headers
      ? { headers: { ...sanitizeTraceObject(request.headers), referer: sanitizeOAuthUrl(request.headers.referer) } }
      : {}),
  };
}
