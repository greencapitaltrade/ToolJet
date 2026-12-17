import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes } from 'crypto';
import { isIP } from 'net';
import type { Request, Response } from 'express';
import * as ipaddr from 'ipaddr.js';
import * as proxyaddr from 'proxy-addr';
import type { App } from '@entities/app.entity';
import type { DataQuery } from '@entities/data_query.entity';
import { APP_TYPES } from '@modules/apps/constants';
import { AppsRepository } from '@modules/apps/repository';
import { OrganizationRepository } from '@modules/organizations/repository';
import { RedisService } from '@modules/redis/service';
import { WORKSPACE_STATUS } from '@modules/users/constants/lifecycle';
import { VersionRepository } from '@modules/versions/repository';
import { PUBLIC_THOR_COOKIE_PREFIX } from './constants';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const opaqueId = /^[A-Za-z0-9_-]{43}$/;
const positiveId = /^[1-9]\d{0,18}$/;
const phoneNumber = /^\d{10}$/;
const serviceCode = /^[a-z][a-z0-9_-]{0,15}$/;
const contextKey = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const contextReference = '{{parameters.publicAppSessionContext}}';
const fullReference = /^\{\{[^{}]+\}\}$/;
const serverReference =
  /^\{\{globals\.server\.publicAppSession\.(userId|phone|orgId|app|context\.[a-zA-Z][a-zA-Z0-9_]{0,31})\}\}$/;
const timeoutMs = 10000;
const challengeSeconds = 300;
const sessionSeconds = 900;
const cookieOptions = { secure: true, httpOnly: true, sameSite: 'lax', path: '/' } as const;
const maxDocumentBytes = 10 * 1024 * 1024;
const maxPacketBytes = 512 * 1024;
const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

interface BridgeConfig {
  appId: string;
  workspaceId: string;
  origin: string;
  thorOrganizationId: string;
  thorServiceCode: string;
  thorOrigin: string;
  heimdallrOrigin: string;
  upstreamOrigin: string;
  queryIds: string[];
  trustProxy?: (address: string) => boolean;
  contextValidation?: { path: string; contextKey: string; field: string; expectedOrganizationId: string };
}

type BridgeConfigInput = Omit<BridgeConfig, 'trustProxy'> & { trustedProxyCidrs?: string[] };
type JsonObject = Record<string, unknown>;
type Context = Record<string, string>;
export type PublicAppActor = { userId: string; phone: string; orgId: string; app: string };
type Challenge = { scope: string; digest: string; phone: string; device: string };
type Session = Challenge & { token: string; actor: PublicAppActor };

function record(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ownValue(object: JsonObject, key: string) {
  return Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function compileTrustedProxies(cidrs: string[] | undefined) {
  if (cidrs === undefined) return undefined;
  if (
    !Array.isArray(cidrs) ||
    cidrs.some((cidr) => {
      const match = typeof cidr === 'string' && /^([^/%]+)\/([1-9]\d*)$/.exec(cidr);
      return !match || !isIP(match[1]);
    })
  ) {
    throw new Error('Expected ingress proxy CIDRs');
  }
  return proxyaddr.compile(cidrs);
}

function clientAddress(config: BridgeConfig, req: Request) {
  const peer = req.socket.remoteAddress;
  if (!peer || !isIP(peer)) throw new ServiceUnavailableException('Client address is unavailable');
  if (!config.trustProxy?.(peer)) return ipaddr.process(peer).toString();

  // A trusted ingress appends the observed peer or overwrites the header. Earlier hops are untrusted.
  const forwarded = req.headers['x-forwarded-for'];
  const client = typeof forwarded === 'string' && forwarded.slice(forwarded.lastIndexOf(',') + 1).trim();
  if (!client || !isIP(client) || client.includes('%')) {
    throw new ServiceUnavailableException('Client address is unavailable');
  }
  return ipaddr.process(client).toString();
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
    const privateService = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+\.svc\.cluster\.local)?$/.test(url.hostname);
    return (
      url.origin === input && (url.protocol === 'https:' || (!browser && url.protocol === 'http:' && privateService))
    );
  } catch {
    return false;
  }
}

function scoped(app: App | undefined, config: BridgeConfig) {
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
      return key.startsWith('context.') ? context[key.slice(8)] : actor[key as keyof PublicAppActor];
    }
    if (value.includes('{{globals.server.')) throw new BadRequestException('Invalid saved REST template');
    return fullReference.test(value) ? ownValue(substitutions, value) : value;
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
        const part = /^\{\{parameters\.[A-Za-z0-9_]+\}\}$/.test(segment) ? ownValue(substitutions, segment) : segment;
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
  let payload = savedValue(template, substitutions, actor, context);
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload);
    } catch {
      throw new BadRequestException('Invalid saved REST body');
    }
  } else if (Array.isArray(payload)) {
    if (payload.some((pair) => !Array.isArray(pair) || typeof pair[0] !== 'string' || pair.length !== 2)) {
      throw new BadRequestException('Invalid saved REST body');
    }
    payload = Object.fromEntries(payload);
  }
  if (!record(payload)) throw new BadRequestException('Invalid saved REST body');
  return payload;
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
export class PublicAppThorSessionService {
  private readonly configs: ReadonlyMap<string, BridgeConfig>;
  private readonly queries: ReadonlyMap<string, BridgeConfig>;

  constructor(
    config: ConfigService,
    private readonly apps: AppsRepository,
    private readonly organizations: OrganizationRepository,
    private readonly redis: RedisService,
    private readonly versions: VersionRepository
  ) {
    const appConfigs = new Map<string, BridgeConfig>();
    const queries = new Map<string, BridgeConfig>();
    const raw = config.get<string>('PUBLIC_APP_THOR_SESSIONS');
    if (raw) {
      try {
        const configs: BridgeConfigInput[] = JSON.parse(raw);
        if (!Array.isArray(configs)) throw new Error();
        for (const { trustedProxyCidrs, ...entry } of configs) {
          if (
            typeof entry?.appId !== 'string' ||
            !uuid.test(entry.appId) ||
            appConfigs.has(entry.appId) ||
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
          if (entry.contextValidation !== undefined) {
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
          }
          const appConfig = { ...entry, trustProxy: compileTrustedProxies(trustedProxyCidrs) };
          appConfigs.set(entry.appId, appConfig);
          for (const id of entry.queryIds) {
            if (typeof id !== 'string' || !uuid.test(id) || queries.has(id)) throw new Error();
            queries.set(id, appConfig);
          }
        }
      } catch {
        throw new Error('Invalid PUBLIC_APP_THOR_SESSIONS configuration');
      }
    }
    this.configs = appConfigs;
    this.queries = queries;
  }

  getConfig(appId: string): BridgeConfig {
    const config = this.configs.get(appId);
    if (!config) throw new NotFoundException();
    return config;
  }

  shouldInspect(queryId: string, app?: App): boolean {
    if (typeof queryId !== 'string') return false;
    const id = queryId.toLowerCase();
    return (
      this.queries.has(id) ||
      this.configs.has(app?.id) ||
      Boolean(
        app?.appVersions?.some((version) =>
          version.dataQueries?.some(
            (query) => query.id === id && query.options?.publicAppSessionContext === contextReference
          )
        )
      )
    );
  }

  queryConfig(app: App | undefined, query: DataQuery): BridgeConfig | undefined {
    const config = this.queries.get(query.id);
    if (!config && query.options?.publicAppSessionContext === contextReference) throw new ForbiddenException();
    if (
      config &&
      (!scoped(app, config) ||
        query.appVersionId !== app?.currentVersionId ||
        query.appVersion?.isPublic !== true ||
        query.kind !== 'restapi' ||
        query.dataSource?.pluginId)
    ) {
      throw new ForbiddenException();
    }
    return config;
  }

  private async published(appId: string): Promise<BridgeConfig> {
    const config = this.getConfig(appId);
    const app = await this.apps.findOneById(appId);
    const workspace = scoped(app, config) && (await this.organizations.getSingleOrganizationWithId(config.workspaceId));
    if (!workspace || workspace.status !== WORKSPACE_STATUS.ACTIVE) throw new NotFoundException();
    const release = await this.versions.findOneBy({ id: app.currentVersionId, appId });
    if (release?.isPublic !== true) throw new NotFoundException();
    return config;
  }

  private sameOrigin(config: BridgeConfig, req: Request, allowMissing = false) {
    if (req.headers.origin === config.origin || (allowMissing && !req.headers.origin)) return;
    throw new ForbiddenException();
  }

  private scope(config: BridgeConfig) {
    return digest(
      JSON.stringify([
        config.appId,
        config.workspaceId,
        config.origin,
        config.thorOrganizationId,
        config.thorServiceCode,
        config.thorOrigin,
        config.heimdallrOrigin,
        config.upstreamOrigin,
        config.contextValidation,
      ])
    );
  }

  private cookie(config: BridgeConfig, stage: 'challenge' | 'session') {
    return `${PUBLIC_THOR_COOKIE_PREFIX}${stage}-${config.appId}`;
  }

  private key(config: BridgeConfig, stage: 'challenge' | 'session', req: Request) {
    const prefix = `${this.cookie(config, stage)}=`;
    const pairs = req.headers.cookie
      ?.split(';')
      .map((pair) => pair.trim())
      .filter((pair) => pair.startsWith(prefix));
    const value = pairs?.length === 1 && pairs[0].slice(prefix.length);
    return value && opaqueId.test(value) ? `tj:thor-public:${stage}:${config.appId}:${digest(value)}` : undefined;
  }

  private async issue(config: BridgeConfig, stage: 'challenge' | 'session', value: Challenge | Session, res: Response) {
    const id = randomBytes(32).toString('base64url');
    const ttl = stage === 'challenge' ? challengeSeconds : sessionSeconds;
    await this.redis
      .getClient()
      .set(`tj:thor-public:${stage}:${config.appId}:${digest(id)}`, JSON.stringify(value), 'EX', ttl);
    res.cookie(this.cookie(config, stage), id, { ...cookieOptions, maxAge: ttl * 1000 });
  }

  private async read<T extends Challenge>(config: BridgeConfig, key?: string): Promise<T | undefined> {
    const raw = key && (await this.redis.getClient().get(key));
    if (!raw) return;
    const value: T = JSON.parse(raw);
    return value.scope === this.scope(config) ? value : undefined;
  }

  private async rate(config: BridgeConfig, key: string, limit: number, seconds: number) {
    const count = await this.redis
      .getClient()
      .eval(
        'local c=redis.call("INCR",KEYS[1]); if c==1 then redis.call("EXPIRE",KEYS[1],ARGV[1]) end; return c',
        1,
        `tj:thor-public:rate:${config.appId}:${digest(key)}`,
        seconds
      );
    if (Number(count) > limit)
      throw new HttpException('Too many phone verification requests', HttpStatus.TOO_MANY_REQUESTS);
  }

  private async request(url: string, init: RequestInit): Promise<globalThis.Response> {
    try {
      return await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new ServiceUnavailableException('Public app identity service is unavailable');
    }
  }

  private async validateContext(config: BridgeConfig, context: Context) {
    const validation = config.contextValidation;
    if (!validation) return;
    const value = ownValue(context, validation.contextKey);
    if (!value) throw new ForbiddenException('Invalid public app context');
    const result = await this.request(`${config.upstreamOrigin}${validation.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ [validation.field]: value }),
    });
    const data = result.ok && (await result.json().catch(() => undefined));
    if (data?.eligible !== true || String(data.organization_id) !== validation.expectedOrganizationId) {
      throw new ForbiddenException('Invalid public app context');
    }
  }

  private async thor(config: BridgeConfig, challenge: Challenge, otp?: string) {
    const response = await this.request(`${config.thorOrigin}/v1/session`, {
      method: otp ? 'PUT' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        organization_id: config.thorOrganizationId,
        service_code: config.thorServiceCode,
        phone: challenge.phone,
        device: challenge.device,
        ...(otp && { otp }),
      }),
    });
    if (!response.ok) {
      if (response.status >= 500) throw new ServiceUnavailableException('Public app identity service is unavailable');
      throw new ForbiddenException('Phone verification failed');
    }
    return response.json().catch(() => {
      throw new BadGatewayException('Invalid phone verification response');
    });
  }

  private async verifiedActor(
    config: BridgeConfig,
    challenge: Challenge,
    token: string,
    userId: string
  ): Promise<PublicAppActor> {
    const response = await this.request(`${config.heimdallrOrigin}/`, {
      headers: { cookie: `authorization=${token}; device=${challenge.device}` },
    });
    const actor = {
      userId: response.headers.get('x-gct-user-id'),
      phone: response.headers.get('x-gct-phone'),
      orgId: response.headers.get('x-gct-org-id'),
      app: response.headers.get('x-gct-app'),
    };
    if (
      !response.ok ||
      response.headers.has('x-gct-token-refreshed') ||
      !positiveId.test(userId) ||
      actor.userId !== userId ||
      actor.phone !== challenge.phone ||
      actor.orgId !== config.thorOrganizationId ||
      actor.app !== config.thorServiceCode
    )
      throw new ForbiddenException('Phone verification failed');
    return { userId, phone: challenge.phone, orgId: config.thorOrganizationId, app: config.thorServiceCode };
  }

  async start(appId: string, req: Request, res: Response, body: unknown) {
    const config = await this.published(appId);
    this.sameOrigin(config, req);
    if (!record(body) || typeof body.phone !== 'string' || !phoneNumber.test(body.phone)) {
      throw new BadRequestException('Enter a 10-digit phone number');
    }
    const context = contextValue(body.context);
    await this.rate(config, `start:ip:${clientAddress(config, req)}`, 12, challengeSeconds);
    await this.rate(config, `start:phone:${body.phone}`, 3, challengeSeconds);
    await this.validateContext(config, context);
    const challenge = {
      scope: this.scope(config),
      digest: digest(JSON.stringify(context)),
      phone: body.phone,
      device: randomBytes(32).toString('base64url'),
    };
    const old = this.key(config, 'challenge', req);
    if (old) await this.redis.getClient().del(old);
    await this.thor(config, challenge);
    await this.issue(config, 'challenge', challenge, res);
    return { authenticated: false };
  }

  async verify(appId: string, req: Request, res: Response, body: unknown) {
    const config = await this.published(appId);
    this.sameOrigin(config, req);
    if (!record(body) || typeof body.otp !== 'string' || !/^\d{6}$/.test(body.otp)) {
      throw new BadRequestException('Enter a six-digit code');
    }
    const key = this.key(config, 'challenge', req);
    const challenge = await this.read<Challenge>(config, key);
    if (!challenge) throw new ForbiddenException('Phone verification expired');
    await this.rate(config, `verify:${challenge.device}`, 5, challengeSeconds);
    const result = await this.thor(config, challenge, body.otp);
    const userId = Number.isSafeInteger(result?.id) || typeof result?.id === 'string' ? String(result.id) : '';
    if (
      !positiveId.test(userId) ||
      typeof result?.token !== 'string' ||
      !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(result.token)
    ) {
      throw new BadGatewayException('Phone verification failed');
    }
    const actor = await this.verifiedActor(config, challenge, result.token, userId);
    if (!(await this.redis.getClient().del(key))) throw new ForbiddenException('Phone verification expired');
    const old = this.key(config, 'session', req);
    if (old) await this.redis.getClient().del(old);
    res.clearCookie(this.cookie(config, 'challenge'), cookieOptions);
    await this.issue(config, 'session', { ...challenge, token: result.token, actor }, res);
    return { authenticated: true };
  }

  async getSession(config: BridgeConfig, req: Request, value: unknown) {
    this.sameOrigin(config, req);
    const context = contextValue(value);
    const session = await this.read<Session>(config, this.key(config, 'session', req));
    if (!session || session.digest !== digest(JSON.stringify(context)))
      throw new ForbiddenException('Verify your phone to continue');
    const actor = await this.verifiedActor(config, session, session.token, session.actor.userId);
    return { actor, context };
  }

  async status(appId: string, req: Request, value?: unknown) {
    const config = await this.published(appId);
    this.sameOrigin(config, req, req.method === 'GET');
    const session = await this.read<Session>(config, this.key(config, 'session', req));
    if (!session || (value !== undefined && session.digest !== digest(JSON.stringify(contextValue(value))))) {
      return { authenticated: false };
    }
    try {
      await this.verifiedActor(config, session, session.token, session.actor.userId);
      return { authenticated: true };
    } catch (error) {
      if (error instanceof ForbiddenException) return { authenticated: false };
      throw error;
    }
  }

  async clear(appId: string, req: Request, res: Response) {
    const config = await this.published(appId);
    this.sameOrigin(config, req);
    for (const stage of ['challenge', 'session'] as const) {
      const key = this.key(config, stage, req);
      if (key) await this.redis.getClient().del(key);
      res.clearCookie(this.cookie(config, stage), cookieOptions);
    }
    return { authenticated: false };
  }

  async run(config: BridgeConfig, query: DataQuery, queryInput: unknown, req: Request, res: Response) {
    const substitutions = record(queryInput) ? queryInput : {};
    const session = await this.getSession(
      config,
      req,
      substitutions[contextReference] ?? substitutions.publicAppSessionContext
    );
    await this.rate(config, `query:${session.actor.userId}`, 100, 60);
    const { actor, context } = session;
    const options = query.options;
    const method = typeof options?.method === 'string' && options.method.toUpperCase();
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
    res.setHeader('Cache-Control', 'no-store');
    const data = response.status === 204 ? null : await response.json().catch(() => null);
    return response.ok
      ? { status: 'ok', data }
      : { status: 'failed', data, message: `Request failed (${response.status})` };
  }
}
