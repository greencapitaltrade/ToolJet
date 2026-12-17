# Thor verification for public saved queries

Set `PUBLIC_APP_THOR_QUERIES` to a JSON array for public CE apps. Each entry contains the app and
workspace UUIDs (`appId`, `workspaceId`), the exact public ToolJet HTTPS `origin`, `queryIds`,
`thorOrganizationId` (a positive decimal string), `thorServiceCode`, `thorOrigin`, `heimdallrOrigin`
and `upstreamOrigin`. Use private service origins with the trusted workload network path. These
origins accept bare service hostnames or Kubernetes service DNS names. The service derives its target
from configuration and saved options. It ignores the client's submitted REST options.

Configure `contextValidation` with a literal relative `path`, `contextKey`, `field` and independently
verified `expectedOrganizationId` (a positive decimal string). OTP saved queries validate the encrypted
invitation with the upstream before calling Thor. The eligibility endpoint accepts the single field and
returns `{ "eligible": true, "organization_id": ... }`. Thor scopes OTP and account identity. The
owning service independently validates the invitation and enforces ownership on authenticated calls.

The public browser calls the native viewer endpoint `POST /api/data-queries/<saved ID>/run`. It
can omit ToolJet credentials. The saved query option `publicAppThor` controls the operation.

- `otp-start` takes `phone`, `publicAppThorDevice` and `publicAppSessionContext` and returns
  `data.requested`. The client generates a fresh 32-byte base64url device ID for each challenge.
- `otp-verify` accepts the same fields and a six-digit `otp`. After confirming the issued JWT and
  device against Heimdallr it returns `data.token` to the browser. The browser holds that token in
  memory and clears it when the applicant restarts verification.
- `actor` takes the token as `publicAppThorToken`, the same device ID and the invitation context.
  ToolJet sends the token and device to Heimdallr on every run. Heimdallr's verified user, phone,
  organization and app are the only actor headers sent to the internal destination. Requests with a
  refreshed or invalid token are rejected. ToolJet does not store these credentials or use the query
  response cache. It returns `Cache-Control: no-store`.

Send each parameter in `resolvedOptions` under its full reference, for example
`"{{parameters.publicAppThorDevice}}"`. Saved body values may use parameter references or
`{{globals.server.publicAppSession.userId}}`, `phone`, `orgId`, `app` and `context.<field>` under
the same prefix. Token, device, OTP and the reserved context packet are excluded from substitution.
Dynamic path segments must resolve to letters, digits, underscores or hyphens. Document queries
support `multipart/form-data` with a 10 MiB decoded document limit and a 512 KiB metadata limit.
Configure the request path to allow the encoded overhead. Redirects are disabled.

Approve all saved IDs and paths before releasing. During cutover, list incoming and outgoing
approved IDs if both releases use this protocol, then remove outgoing IDs once the incoming release
is active. Only the active public release can run an opted-in query. Opted-in queries without an
allowlisted ID and legacy session-marked queries fail closed. Verify a staging release with synthetic
data before updating a live public app.
