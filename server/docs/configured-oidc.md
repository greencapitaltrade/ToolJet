# Configured OpenID Connect in Community Edition

The existing default registration uses these deployment settings:

- `TOOLJET_OIDC_ISSUER` is the provider's declared issuer URL.
- `TOOLJET_OIDC_CLIENT_ID` is the existing workspace's public client ID. ToolJet does not use a client secret for this flow.
- `TOOLJET_OIDC_WORKSPACE_ID` is the ToolJet workspace UUID.
- `TOOLJET_HOST` is the public HTTPS origin. Set `SUB_PATH` for a subpath deployment.

Register the callback at `<ToolJet origin>/sso/thor`. For a subpath deployment at `/tools/`, the callback is `<ToolJet origin>/tools/sso/thor`. The provider must support OIDC `id_token` response type and RS256 ID tokens. The sign-in button is available on the configured workspace login and app sign-in screens. An app can start the same flow through `GET /api/oauth/oidc/start?returnTo=/applications/<app-slug>`.

## Workspace Login

A workspace administrator enters the provider issuer and public client ID in **Workspace Settings → Workspace Login → OpenID Connect**. A workspace without an enabled selection keeps its existing login methods. The browser receives the ID token and posts it to ToolJet; ToolJet validates it against the provider's public keys, the one-time state and nonce, then checks active membership in that workspace. If workspace signup is enabled, the deployment's trusted default issuer may create a new end-user account from a verified email that matches the workspace domain policy. Existing instance accounts still need an active membership; signup never links or updates them.

### Rolling upgrade

1. Apply the additive workspace settings migration before starting the new image. Keep the legacy variables during migration and binary rollback.
2. After every ToolJet replica has the new image, enable the additional workspace in Workspace Login. Exercise start and callback on separate replicas.
3. **Restore deployment default** clears the workspace selection. The original workspace resumes using its default registration; another workspace returns to its existing login methods. Pending challenges for a disabled workspace are rejected.

The web server serves its own frontend build. Before mixing images, unpack the completed frontend from each exact image and prepare asset overlays with:

```sh
node scripts/prepare-rollout-assets.mjs baseline-build candidate-build new-output
```

Apply `new-output/baseline` to the rollback image and `new-output/candidate` to the forward image. Each overlay adds only the other image's content-hashed assets and preserves the image's own HTML. The command rejects missing entrypoint assets, conflicting hashes, and changed unversioned assets. Different gzip streams may share a path only if both decode to the same underlying immutable file. Retain the generated manifest alongside the rollout evidence. Verify that forced cross-pod frontend loads and already-open tabs work during promotion and rollback before promoting the images.

## Workspace members and sessions

Use existing active ToolJet accounts and workspace memberships. On first sign-in, a verified provider email must match an active workspace member. ToolJet then binds the account to the issuer and subject. For a member without a verified provider email, an operator can instead verify that user's issuer subject and pre-bind the existing ToolJet user by adding a row to `configured_oidc_identities` (`issuer`, `subject`, `user_id`). Subsequent sign-ins resolve this binding. Changing the provider email leaves the identity binding intact.

The current browser session exposes the verified ID token claims as `globals.currentUser.oidcClaims`. Backend data-source queries can use individual claims such as `{{globals.server.currentUser.oidcClaims.sub}}` and nested claims such as `{{globals.server.currentUser.oidcClaims.profile.organization_id}}`. ToolJet resolves these from the active session, ignoring values supplied by the browser. Sign in again after an upgrade to populate claims in a new session. A password or PAT session has no OIDC claims. Queries must explicitly reference the variables; ToolJet does not add them to outbound requests automatically. Only claims actually present in the provider's ID token are available.

For a REST data source, put the required claim expressions in that data source's header values. Keep each header name and claim path aligned with the receiving service's contract.
