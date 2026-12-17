import { Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { generators, Issuer } from 'openid-client';
import { randomUUID } from 'node:crypto';
import { Raw, type EntityManager } from 'typeorm';
import { validate as isUuid } from 'uuid';
import { User } from '@entities/user.entity';
import { OrganizationUser } from '@entities/organization_user.entity';
import { dbTransactionWrap } from '@helpers/database.helper';
import { SessionUtilService } from '@modules/session/util.service';
import { AuthUtilService } from '@modules/auth/util.service';
import { SSOType } from '@entities/sso_config.entity';
import { isValidDomain } from '@helpers/utils.helper';
import { isEmail } from 'class-validator';
import { USER_STATUS, WORKSPACE_USER_STATUS } from '@modules/users/constants/lifecycle';
import {
  CONFIGURED_OIDC_FLOW,
  CONFIGURED_OIDC_FLOW_LIFETIME_MS,
  SSOResponseRepository,
  WORKSPACE_OIDC_FLOW,
} from './repository/sso-response.repository';
import {
  getConfiguredOidcLocation,
  getConfiguredOidcSettings,
  isHttpsUrl,
  type ConfiguredOidcSettings,
} from './configured-oidc.config';
import { resolveWorkspaceOidc, workspaceOidcReturnPath } from './configured-oidc.workspace-settings';

const FLOW_COOKIE = 'tj_oidc_flow';

@Injectable()
export class ConfiguredOidcService {
  constructor(
    private readonly challenges: SSOResponseRepository,
    private readonly sessions: SessionUtilService,
    private readonly auth: AuthUtilService
  ) {}

  async start(response: Response, returnTo: unknown, workspaceId?: string): Promise<string> {
    const settings = await resolveWorkspaceOidc(workspaceId);
    if (!settings) throw new NotFoundException();
    const client = await this.getClient(settings);
    const state = randomUUID();
    const nonce = generators.nonce();
    const connector = settings.revision
      ? { workspaceId: settings.workspaceId, revision: settings.revision }
      : undefined;
    const flow = await this.challenges.createSSOResponse(
      state,
      JSON.stringify({ nonce, returnTo: await workspaceOidcReturnPath(returnTo, settings), connector }),
      connector ? WORKSPACE_OIDC_FLOW : CONFIGURED_OIDC_FLOW
    );

    response.cookie(FLOW_COOKIE, flow.id, {
      ...this.cookieOptions(settings),
      maxAge: CONFIGURED_OIDC_FLOW_LIFETIME_MS,
    });
    return client.authorizationUrl({
      scope: 'openid profile email',
      response_type: 'id_token',
      state,
      nonce,
    });
  }

  async complete(request: Request, response: Response): Promise<string> {
    const location = getConfiguredOidcLocation();
    if (!location) throw new NotFoundException();
    const flowId = request.cookies?.[FLOW_COOKIE];
    response.clearCookie(FLOW_COOKIE, this.cookieOptions(location));
    if (!isUuid(flowId)) throw new UnauthorizedException();

    try {
      const { state, id_token: idToken } = request.body || {};
      if (typeof state !== 'string' || !isUuid(state) || typeof idToken !== 'string') throw new UnauthorizedException();
      const flow = await this.challenges.consumeConfiguredOidc(flowId, state);
      if (!flow) throw new UnauthorizedException();
      const settings = await resolveWorkspaceOidc(flow.connector?.workspaceId);
      if (!settings || settings.revision !== flow.connector?.revision) throw new UnauthorizedException();
      const client = await this.getClient(settings);
      const token = await client.callback(settings.redirectUri, { id_token: idToken, state }, {
        state,
        nonce: flow.nonce,
        response_type: 'id_token',
      });
      const claims = token.claims();
      if (claims.iss !== settings.issuer || typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255) {
        throw new UnauthorizedException();
      }

      const verifiedEmail = claims.email_verified === true && typeof claims.email === 'string'
        ? claims.email.trim().toLowerCase()
        : undefined;
      const email = verifiedEmail && isEmail(verifiedEmail) ? verifiedEmail : undefined;
      const returnTo = await workspaceOidcReturnPath(flow.returnTo, settings);
      const active = await resolveWorkspaceOidc(settings.workspaceId);
      if (!active || active.revision !== settings.revision) {
        throw new UnauthorizedException();
      }
      const returnUrl = new URL(returnTo, settings.origin);
      const invitation = new RegExp(`^${settings.subpath}/organization-invitations/([0-9a-f-]{36})$`, 'i')
        .exec(returnUrl.pathname);
      await this.establishSession(
        response, settings.workspaceId, { issuer: claims.iss, sub: claims.sub, claims }, email,
        invitation && returnUrl.searchParams.get('oid')?.toLowerCase() === settings.workspaceId
          ? invitation[1] : undefined
      );
      return returnTo;
    } catch {
      // Provider errors may contain token details.
      throw new UnauthorizedException('OIDC sign-in could not be completed');
    }
  }

  async establishSession(response: Response, workspaceId: string, identity: { issuer: string; sub: string; claims: Record<string, unknown> }, email?: string, invitationToken?: string) {
    await dbTransactionWrap(async (manager: EntityManager) => {
      const workspace = await this.sessions.findOrganization(workspaceId, manager);
      const bindings = await manager.query<{ user_id: string }[]>(
        'SELECT user_id FROM configured_oidc_identities WHERE issuer = $1 AND subject = $2',
        [identity.issuer, identity.sub]
      );
      const boundUserId = bindings[0]?.user_id;
      if (!boundUserId && !email) throw new UnauthorizedException();

      let user = await manager.findOne(User, {
        where: {
          ...(boundUserId ? { id: boundUserId } : { email: Raw((column) => `LOWER(${column}) = :email`, { email }) }),
          status: USER_STATUS.ACTIVE,
          organizationUsers: { organizationId: workspaceId, status: WORKSPACE_USER_STATUS.ACTIVE },
        },
      });
      if (!user && !boundUserId && email && invitationToken) {
        const invited = await manager.findOne(OrganizationUser, {
          where: { organizationId: workspaceId, invitationToken, status: WORKSPACE_USER_STATUS.INVITED },
          relations: ['user'],
        });
        const invitedUser = invited?.user;
        if (
          !invitedUser || invitedUser.email.toLowerCase() !== email ||
          ![USER_STATUS.INVITED, USER_STATUS.VERIFIED, USER_STATUS.ACTIVE].includes(invitedUser.status as USER_STATUS) ||
          (invited.invitationTokenExpiry && invited.invitationTokenExpiry <= new Date())
        ) throw new UnauthorizedException();
        if (invitedUser.status !== USER_STATUS.ACTIVE) {
          await manager.update(User, invitedUser.id, { status: USER_STATUS.ACTIVE, invitationToken: null });
          invitedUser.status = USER_STATUS.ACTIVE;
          invitedUser.invitationToken = null;
        }
        await this.sessions.generateInviteSignupPayload(response, invitedUser, 'sso', manager);
        return;
      }
      if (!user && !boundUserId && email && workspace.enableSignUp) {
        if (identity.issuer !== getConfiguredOidcSettings()?.issuer) throw new UnauthorizedException();
        if (!isValidDomain(email, workspace.domain?.toLowerCase())) throw new UnauthorizedException();
        const globalUser = await manager.findOne(User, {
          where: { email: Raw((column) => `LOWER(${column}) = :email`, { email }) },
        });
        // A second workspace must not rewrite or reactivate a pre-existing account.
        if (globalUser) throw new UnauthorizedException();
        const firstName = typeof identity.claims.given_name === 'string' && identity.claims.given_name.trim()
          ? identity.claims.given_name.trim()
          : email.split('@')[0];
        const lastName = typeof identity.claims.family_name === 'string' ? identity.claims.family_name.trim() : '';
        await this.auth.createNewSsoWorkspaceUser({ firstName, lastName, email, sso: SSOType.OPENID }, workspace, manager);
        user = await manager.findOne(User, {
          where: {
            email,
            status: USER_STATUS.ACTIVE,
            organizationUsers: { organizationId: workspaceId, status: WORKSPACE_USER_STATUS.ACTIVE },
          },
        });
      }
      if (!user) throw new UnauthorizedException();

      if (!boundUserId) {
        await manager.query(
          'INSERT INTO configured_oidc_identities (issuer, subject, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [identity.issuer, identity.sub, user.id]
        );
        const [binding] = await manager.query<{ user_id: string }[]>(
          'SELECT user_id FROM configured_oidc_identities WHERE issuer = $1 AND subject = $2',
          [identity.issuer, identity.sub]
        );
        if (binding?.user_id !== user.id) throw new UnauthorizedException();
      }

      await this.sessions.generateLoginResultPayload(response, user, workspace, true, false, undefined, manager, undefined, {
        configuredOidcIdentity: { issuer: identity.issuer, subject: identity.sub, claims: identity.claims, workspaceId },
      });
    });
  }

  private async getClient(settings: ConfiguredOidcSettings) {
    const provider = await Issuer.discover(settings.issuer).catch(() => {
      throw new UnauthorizedException('OIDC provider is unavailable');
    });
    if (
      provider.issuer !== settings.issuer ||
      ![provider.authorization_endpoint, provider.token_endpoint, provider.jwks_uri].every(isHttpsUrl)
    ) {
      throw new UnauthorizedException('OIDC provider metadata does not match the configured issuer');
    }
    return new provider.Client({
      client_id: settings.clientId,
      token_endpoint_auth_method: 'none',
      id_token_signed_response_alg: 'RS256',
      redirect_uris: [settings.redirectUri],
      response_types: ['id_token'],
    });
  }

  private cookieOptions(settings: Pick<ConfiguredOidcSettings, 'subpath'>) {
    return {
      httpOnly: true,
      secure: true,
      sameSite: 'lax' as const,
      path: `${settings.subpath}/api/oauth/oidc/callback`,
    };
  }
}
