# Phone verification for public apps

An instance operator can enable Thor phone verification for a public front-end app by setting
`PUBLIC_APP_THOR_SESSIONS` to a JSON array. Each entry contains `appId`, `workspaceId`, `origin` (the
public ToolJet origin), `thorOrganizationId` (a decimal string), `thorServiceCode`, `thorOrigin`,
`heimdallrOrigin`, `upstreamOrigin`, and `queryIds` (the UUIDs of the approved saved REST queries in
that app's published release). Service origins are fixed instance settings. Use an authenticated
private network path for an upstream that trusts identity headers. Limit access to this path to
trusted workloads. Add the outgoing and incoming query IDs to the allowlist before switching the
published release, then remove the outgoing IDs. Only the active public release can run protected
queries. A marked query without an allowlisted ID fails closed. Validate draft changes by releasing
them in an isolated staging app. Updating only the query IDs preserves existing sessions.

On the app's origin, `POST /api/public-app-sessions/:appId/otp` accepts a ten-digit `phone` and a
`context` object. The app can use context to bind an invitation or return flow to the session. Supply
one to four short field names and string values. To check context eligibility before sending an OTP,
configure `contextValidation` with a fixed relative `path`, a `contextKey` to read, and a `field` to send.
The bridge posts that single field to the configured upstream without actor headers. It requires an
`eligible: true` result and a matching `organization_id` from `contextValidation.expectedOrganizationId`.
Set that field to the upstream organization ID independently of the Thor registration. The owning service validates the invitation
as part of any operation that uses it.

For apps served through an ingress, set `trustedProxyCidrs` in the app entry to the dedicated
networks of immediate ingress peers. The ingress must overwrite `X-Forwarded-For` with the verified
client address or append that address as its final value. Restrict access to the trusted peers and
verify that distinct clients arrive with distinct final values before enabling the app. Direct
connections use the socket address. A trusted proxy request with a missing or invalid address is
rejected before contacting Thor. The limit is 12 starts per client and three per phone in five minutes.

Send the six-digit `otp` as a string to `PUT` on the same route. The endpoint returns
`{ "authenticated": true }` and issues a host-only, Secure, HttpOnly cookie. Phone verification
leaves ToolJet workspace membership and roles unchanged. In Redis a challenge lasts five minutes
and a verified session lasts 15 minutes. Heimdallr validates the server-held Thor token at
verification and again before every protected query. `GET /api/public-app-sessions/:appId` reports
session status. `POST` to its `/status` subpath accepts `{ "context": {...} }` to check whether the
current session covers that context. `DELETE` on the main path revokes this browser's session and
pending challenge.

The viewer runs an approved query through its usual endpoint. Declare a query parameter named
`publicAppSessionContext` and reference `{{parameters.publicAppSessionContext}}` in a saved option so
ToolJet includes that parameter in the run request. The same context must match the stored digest.

Use a saved relative path, a literal HTTP method and a structured REST body. Dynamic path segments
must be complete `{{parameters.*}}` references and resolve to letters, digits, underscores or hyphens.
Structured body values can reference a complete query parameter. Use the following server-only
references in saved body fields to bind verified identity and context. Missing optional values are
omitted from JSON objects.

- `{{globals.server.publicAppSession.userId}}`
- `{{globals.server.publicAppSession.phone}}`
- `{{globals.server.publicAppSession.orgId}}`
- `{{globals.server.publicAppSession.app}}`
- `{{globals.server.publicAppSession.context.<field>}}`

Use the saved `multipart/form-data` content type for document queries. The bridge accepts ToolJet's
base64 file objects with a 10 MiB total decoded document limit and a 512 KiB limit for other fields.
A 10 MiB file requires 13,981,016 bytes of base64 before the JSON envelope. Size the ToolJet ingress
and JSON parser for the encoded request and the upstream route for the decoded multipart request
including its framing. Standard queries accept JSON bodies up to 512 KiB. The bridge sets outbound
actor headers itself and disallows
redirects. It returns the upstream JSON status and body through ToolJet's query result shape. The
app's saved query must use a server-only context reference for any field that needs to remain bound
to the verified session. Upstream authorization and workflow checks apply to every call.
