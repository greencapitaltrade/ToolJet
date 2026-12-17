import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getTooljetEdition } from '@helpers/utils.helper';
import { TOOLJET_EDITIONS } from '@modules/app/constants';
import type { Request, Response } from 'express';
import type { App } from '@entities/app.entity';
import type { DataQuery } from '@entities/data_query.entity';
import { APP_TYPES } from '@modules/apps/constants';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const positiveId = /^[1-9]\d{0,18}$/;
const phoneNumber = /^\d{10}$/;
const serviceCode = /^[a-z][a-z0-9_-]{0,15}$/;
const deviceId = /^[A-Za-z0-9_-]{43}$/;
const jwt = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const contextKey = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const contextReference = '{{parameters.publicAppSessionContext}}';
const tokenReference = '{{parameters.publicAppThorToken}}';
const deviceReference = '{{parameters.publicAppThorDevice}}';
const otpReference = '{{parameters.otp}}';
const parameterReference = /^\{\{parameters\.[A-Za-z0-9_]+\}\}$/;
const serverReference =
  /^\{\{globals\.server\.publicAppSession\.(userId|phone|orgId|app|context\.[a-zA-Z][a-zA-Z0-9_]{0,31})\}\}$/;
const timeoutMs = 10000;
const maxDocumentBytes = 10 * 1024 * 1024;
const maxPacketBytes = 512 * 1024;
const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

interface QueryConfig {
  appId: string;
  workspaceId: string;
  origin: string;
  thorOrganizationId: string;
  thorServiceCode: string;
  thorOrigin: string;
  heimdallrOrigin: string;
  upstreamOrigin: string;
  queryIds: string[];
  contextValidation: { path: string; contextKey: string; field: string; expectedOrganizationId: string };
}

type JsonObject = Record<string, unknown>;
type Context = Record<string, string>;
type PublicAppActor = { userId: string; phone: string; orgId: string; app: string };

function validToken(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 8192 && jwt.test(value);
}

function record(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ownValue(object: JsonObject, key: string) {
  return Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;
}

function contextValue(value: unknown): Context {
  if (!record(value)) throw new BadRequestException('Missing public app context');
  const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
  if (
    entries.length === 0 ||
    entries.length > 4 ||
    entries.some(
      ([key, val]) => !contextKey.test(key) || typeof val !== 'string' || val.length < 1 || val.length > 4096
    )
  )
    throw new BadRequestException('Invalid public app context');
  return Object.fromEntries(entries) as Context;
}

function validOrigin(input: unknown, browser = false): boolean {
  if (typeof input !== 'string') return false;
  try {
    const url = new URL(input);
    const protocol = url.protocol === 'https:' || (!browser && url.protocol === 'http:');
    const internalService = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+\.svc(?:\.cluster\.local)?)?$/.test(url.hostname);
    return url.origin === input && protocol && (browser || internalService);
  } catch {
    return false;
  }
}

function scoped(app: App | undefined, config: QueryConfig) {
  return (
    app?.id === config.appId &&
    app.organizationId === config.workspaceId &&
    app.type === APP_TYPES.FRONT_END &&
    app.isPublic === true &&
    Boolean(app.currentVersionId)
  );
}

function savedValue(value: unknown, substitutions: JsonObject, actor: PublicAppActor, context: Context): unknown {
  if (typeof value === 'string') {
    const match = serverReference.exec(value);
    if (match) {
      const key = match[1];
      return key.startsWith('context.') ? ownValue(context, key.slice(8)) : actor[key as keyof PublicAppActor];
    }
    if (value.includes('{{globals.server.')) throw new BadRequestException('Invalid saved REST template');
    return parameterReference.test(value) ? ownValue(substitutions, value) : value;
  }
  if (Array.isArray(value)) return value.map((item) => savedValue(item, substitutions, actor, context));
  if (record(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, savedValue(item, substitutions, actor, context)])
    );
  return value;
}

export function publicSessionPath(pattern: unknown, substitutions: JsonObject): string {
  if (typeof pattern !== 'string' || !pattern.startsWith('/') || pattern.length > 1024) {
    throw new BadRequestException('Invalid saved REST path');
  }
  return [
    '',
    ...pattern
      .slice(1)
      .split('/')
      .map((segment) => {
        const part = parameterReference.test(segment) ? ownValue(substitutions, segment) : segment;
        if ((typeof part !== 'string' && typeof part !== 'number') || !/^[A-Za-z0-9_-]{1,128}$/.test(String(part))) {
          throw new BadRequestException('Invalid saved REST path');
        }
        return part;
      }),
  ].join('/');
}

export function publicSessionBody(
  template: unknown,
  substitutions: JsonObject,
  actor: PublicAppActor,
  context: Context
): JsonObject {
  let body = template;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      throw new BadRequestException('Invalid saved REST body');
    }
  } else if (Array.isArray(body)) {
    if (body.some((pair) => !Array.isArray(pair) || typeof pair[0] !== 'string' || pair.length !== 2)) {
      throw new BadRequestException('Invalid saved REST body');
    }
    body = Object.fromEntries(body);
  }
  if (!record(body)) throw new BadRequestException('Invalid saved REST body');
  return Object.fromEntries(
    Object.entries(body).map(([key, value]) => [key, savedValue(value, substitutions, actor, context)])
  );
}

function boundedJson(payload: unknown) {
  const json = JSON.stringify(payload);
  if (Buffer.byteLength(json) > maxPacketBytes) throw new BadRequestException('Saved REST body is too large');
  return json;
}

export function publicSessionMultipart(payload: JsonObject) {
  const form = new FormData();
  let documentBytes = 0;
  let fieldBytes = 0;
  for (const [field, value] of Object.entries(payload)) {
    if (value == null) continue;
    if (record(value) && Object.prototype.hasOwnProperty.call(value, 'base64Data')) {
      const { name, type, base64Data } = value;
      if (
        typeof name !== 'string' ||
        name.length === 0 ||
        name.length > 255 ||
        /[\r\n\0]/.test(name) ||
        typeof type !== 'string' ||
        !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(type) ||
        typeof base64Data !== 'string' ||
        base64Data.length > Math.ceil(maxDocumentBytes / 3) * 4 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(base64Data) ||
        base64Data.length % 4 !== 0
      ) {
        throw new BadRequestException('Invalid saved REST file');
      }
      const bytes = Buffer.from(base64Data, 'base64');
      documentBytes += bytes.length;
      if (documentBytes > maxDocumentBytes) throw new BadRequestException('Saved REST file is too large');
      form.append(field, new Blob([Uint8Array.from(bytes)], { type }), name);
    } else {
      const text = typeof value === 'string' ? value : boundedJson(value);
      fieldBytes += Buffer.byteLength(text);
      if (fieldBytes > maxPacketBytes) throw new BadRequestException('Saved REST body is too large');
      form.append(field, text);
    }
  }
  return form;
}

@Injectable()
export class PublicAppThorQueryService {
  private readonly queries = new Map<string, QueryConfig>();

  constructor(config: ConfigService) {
    const raw = config.get<string>('PUBLIC_APP_THOR_QUERIES');
    if (!raw) return;

    try {
      const entries: QueryConfig[] = JSON.parse(raw);
      if (!Array.isArray(entries)) throw new Error();
      for (const entry of entries) {
        if (
          typeof entry?.appId !== 'string' ||
          !uuid.test(entry.appId) ||
          typeof entry.workspaceId !== 'string' ||
          !uuid.test(entry.workspaceId) ||
          typeof entry.thorOrganizationId !== 'string' ||
          !positiveId.test(entry.thorOrganizationId) ||
          typeof entry.thorServiceCode !== 'string' ||
          !serviceCode.test(entry.thorServiceCode) ||
          !validOrigin(entry.origin, true) ||
          ![entry.thorOrigin, entry.heimdallrOrigin, entry.upstreamOrigin].every((url) => validOrigin(url)) ||
          !Array.isArray(entry.queryIds) ||
          entry.queryIds.length === 0
        )
          throw new Error();

        const validation = entry.contextValidation;
        if (
          typeof validation?.contextKey !== 'string' ||
          !contextKey.test(validation.contextKey) ||
          typeof validation.field !== 'string' ||
          !contextKey.test(validation.field) ||
          typeof validation.expectedOrganizationId !== 'string' ||
          !positiveId.test(validation.expectedOrganizationId)
        )
          throw new Error();
        publicSessionPath(validation.path, {});

        for (const id of entry.queryIds) {
          if (typeof id !== 'string' || !uuid.test(id) || this.queries.has(id)) throw new Error();
          this.queries.set(id, entry);
        }
      }
    } catch {
      throw new Error('Invalid PUBLIC_APP_THOR_QUERIES configuration');
    }
  }

  queryConfig(app: App | undefined, query: DataQuery): QueryConfig | undefined {
    const config = this.queries.get(query?.id);
    const mode = query?.options?.publicAppThor;
    if (!config && mode === undefined && query?.options?.publicAppSessionContext !== contextReference) return;

    if (
      !config ||
      (mode !== 'actor' && mode !== 'otp-start' && mode !== 'otp-verify') ||
      getTooljetEdition() !== TOOLJET_EDITIONS.CE ||
      !scoped(app, config) ||
      query.appVersionId !== app.currentVersionId ||
      query.appVersion?.appId !== app.id ||
      query.appVersion?.isPublic !== true ||
      query.kind !== 'restapi' ||
      query.dataSource?.kind !== 'restapi' ||
      query.dataSource.pluginId
    )
      throw new ForbiddenException();
    return config;
  }

  private async request(url: string, init: RequestInit): Promise<globalThis.Response> {
    try {
      return await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new ServiceUnavailableException('Public app service is unavailable');
    }
  }

  private async validateContext(config: QueryConfig, context: Context) {
    const validation = config.contextValidation;
    const value = ownValue(context, validation.contextKey);
    if (!value) throw new ForbiddenException('Invalid public app invitation');
    const result = await this.request(`${config.upstreamOrigin}${validation.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ [validation.field]: value }),
    });
    const data = await result.json().catch(() => undefined);
    if (!result.ok || data?.eligible !== true || String(data.organization_id) !== validation.expectedOrganizationId) {
      throw new ForbiddenException('Invalid public app invitation');
    }
  }

  private async verifiedActor(config: QueryConfig, token: string, device: string): Promise<PublicAppActor> {
    const response = await this.request(`${config.heimdallrOrigin}/`, {
      headers: { cookie: `authorization=${token}; device=${device}` },
    });
    const userId = response.headers.get('x-gct-user-id');
    const phone = response.headers.get('x-gct-phone');
    const phoneVerifiedAt = response.headers.get('x-gct-phone-verified-at');
    const orgId = response.headers.get('x-gct-org-id');
    const app = response.headers.get('x-gct-app');
    await response.body?.cancel().catch(() => undefined);
    if (
      !response.ok ||
      response.headers.has('x-gct-token-refreshed') ||
      !userId ||
      !positiveId.test(userId) ||
      !phone ||
      !phoneNumber.test(phone) ||
      !phoneVerifiedAt ||
      !Number.isFinite(Date.parse(phoneVerifiedAt)) ||
      orgId !== config.thorOrganizationId ||
      app !== config.thorServiceCode
    )
      throw new ForbiddenException('Phone verification failed');
    return { userId, phone, orgId, app };
  }

  private async otp(config: QueryConfig, substitutions: JsonObject, device: string, verify: boolean) {
    const phone = ownValue(substitutions, '{{parameters.phone}}');
    const otp = ownValue(substitutions, otpReference);
    if (
      typeof phone !== 'string' ||
      !phoneNumber.test(phone) ||
      (verify && (typeof otp !== 'string' || !/^\d{6}$/.test(otp)))
    ) {
      throw new BadRequestException('Invalid phone verification request');
    }

    await this.validateContext(config, contextValue(ownValue(substitutions, contextReference)));
    const response = await this.request(`${config.thorOrigin}/v1/session`, {
      method: verify ? 'PUT' : 'POST',
      headers: { 'content-type': 'application/json', 'x-gct-app': config.thorServiceCode },
      body: JSON.stringify({
        organization_id: config.thorOrganizationId,
        service_code: config.thorServiceCode,
        phone,
        device,
        ...(verify && { otp }),
      }),
    });
    if (!response.ok || !verify) {
      await response.body?.cancel().catch(() => undefined);
      return response.ok
        ? { status: 'ok', data: { requested: true } }
        : { status: 'failed', data: null, message: `Request failed (${response.status})` };
    }

    const result = await response.json().catch(() => undefined);
    if (!validToken(result?.token)) throw new BadGatewayException('Invalid phone verification response');
    const actor = await this.verifiedActor(config, result.token, device);
    if (actor.phone !== phone || actor.userId !== String(result.id))
      throw new ForbiddenException('Phone verification failed');
    return { status: 'ok', data: { token: result.token } };
  }

  async run(config: QueryConfig, query: DataQuery, queryInput: unknown, req: Request, res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers.origin !== config.origin) throw new ForbiddenException();

    const substitutions = record(queryInput) ? { ...queryInput } : {};
    const device = ownValue(substitutions, deviceReference);
    if (typeof device !== 'string' || !deviceId.test(device)) throw new ForbiddenException('Phone verification failed');

    const options = query.options;
    if (options.publicAppThor !== 'actor') {
      return this.otp(config, substitutions, device, options.publicAppThor === 'otp-verify');
    }

    const token = ownValue(substitutions, tokenReference);
    if (!validToken(token)) throw new ForbiddenException('Phone verification failed');
    const actor = await this.verifiedActor(config, token, device);
    const context = contextValue(ownValue(substitutions, contextReference));

    // Authentication inputs never participate in the saved REST template.
    delete substitutions[tokenReference];
    delete substitutions[deviceReference];
    delete substitutions[otpReference];
    delete substitutions[contextReference];
    const method = typeof options.method === 'string' && options.method.toUpperCase();
    if (!method || !methods.has(method)) throw new BadRequestException('Invalid saved REST method');
    const path = publicSessionPath(options.url, substitutions);
    const payload =
      method === 'GET'
        ? undefined
        : publicSessionBody(
            options.body_toggle ? options.raw_body : (options.body ?? []),
            substitutions,
            actor,
            context
          );
    const multipart =
      Array.isArray(options.headers) &&
      options.headers.some(
        (header: unknown) =>
          Array.isArray(header) &&
          typeof header[0] === 'string' &&
          header[0].toLowerCase() === 'content-type' &&
          header[1] === 'multipart/form-data'
      );
    const headers = {
      'x-gct-org-id': actor.orgId,
      'x-gct-user-id': actor.userId,
      'x-gct-phone': actor.phone,
      'x-gct-thor-app': actor.app,
      ...(!multipart && { 'content-type': 'application/json' }),
    };
    const response = await this.request(`${config.upstreamOrigin}${path}`, {
      method,
      headers,
      body: payload && (multipart ? publicSessionMultipart(payload) : boundedJson(payload)),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 'failed', data: null, message: `Request failed (${response.status})` };
    }
    const data = response.status === 204 ? null : await response.json().catch(() => null);
    return { status: 'ok', data };
  }
}
