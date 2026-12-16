# login-configs module

Owns login configuration discovery and workspace or instance administration. The public
workspace response contains only the supported login choices.

## Invariants

- Workspace Settings reads and writes use the authenticated workspace context and the
  existing workspace administrator ability. A request body cannot select another workspace.
- The CE OIDC control stores the issuer and public client ID for the authenticated workspace
  through `PATCH /login-configs/organization/managed-oidc`. No client secret is used.
- The public response reports whether OIDC is active. The shared callback resolves the actual
  registration from its persisted challenge. See `server/docs/configured-oidc.md`.
