# Dealer applicant admission

The public dealer viewer signs in through the configured Thor OIDC client. It starts at `POST /api/dealer-onboarding/viewer/start` and completes sign-in at `GET /api/dealer-onboarding/viewer/callback`. ToolJet verifies the signed Destiny referral before requesting enrollment and holds the referral and any nominee token in its server-side viewer session.

`TOOLJET_DEALER_VIEWER` binds a public app, its allowed saved queries, the configured private Destiny source and the Thor actor organization. When the case organization differs, set `referralOrganizationId` to the Destiny organization that owns the referral. The actor continues to sign in under the Thor organization. Configure the private source through `TOOLJET_OIDC_REST_SOURCES` and keep the dealer OIDC client credentials server-side.

ToolJet resolves the authenticated owner or nominee and the pinned case node before submitting a step. Destiny executes KYC, evidence, financial consent, fees, nominee actions, and signing via `POST /v1/channel-partners/intakes/:draft_id/steps/execute`. The browser does not supply a referral, nominee token, actor organization, or receipt proof to that executor. Destiny verifies access to the case and the expected version before acting.

### Camera opener

`TOOLJET_DEALER_CAMERA_VIEWER_URL` is the full HTTPS viewer URL on the canonical `TOOLJET_HOST` origin, including the mount path when configured. Use the page URL without a trailing slash, query string, or fragment. The upload step reads the pinned case requirements and limits camera evidence to the required document type and saved case version.
