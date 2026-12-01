import { createHmac } from 'node:crypto';
import type { ApplicantSessionScope } from '../applicant-session/store';

export const DEALER_VIEWER_ENV = 'TOOLJET_DEALER_VIEWER';
export const DEALER_VIEWER_COOKIE = '__Host-tj-dealer-viewer';
type Binding = { sourceId: string; appId: string; appVersionId: string; currentVersionId: string; queryId: string; isPublic: boolean; origin?: string; site?: string; cookie?: string };
type Config = ApplicantSessionScope & { sourceId: string; appId: string; queryIds: string[]; participantClaimQueryId?: string; referralOrganizationId?: string; ownerKycStepsEnabled?: boolean; financialAaStepsEnabled?: boolean; captureFeeStepsEnabled?: boolean; nomineeStepsEnabled?: boolean };
type Actor = { userId?: unknown; organizationId?: unknown; email?: unknown; emailVerified?: unknown; referral?: unknown; personToken?: unknown };

export function dealerViewerConfig(raw?: string, secret?: string): Config | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    const origin = new URL(value.origin);
    if (!secret || secret.length < 32 || origin.protocol !== 'https:' || origin.origin !== value.origin ||
      typeof value.organizationId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value.organizationId) || typeof value.sourceId !== 'string' || !value.sourceId || typeof value.appId !== 'string' || !value.appId ||
      !Array.isArray(value.queryIds) || !value.queryIds.length || !value.queryIds.every((id: unknown) => typeof id === 'string' && id)) throw new Error();
    if (value.participantClaimQueryId !== undefined && (typeof value.participantClaimQueryId !== 'string' || !value.queryIds.includes(value.participantClaimQueryId))) throw new Error();
    const { referralOrganizationId, ownerKycStepsEnabled, financialAaStepsEnabled, captureFeeStepsEnabled, nomineeStepsEnabled } = value;
    if (referralOrganizationId !== undefined && (typeof referralOrganizationId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(referralOrganizationId) ||
      (referralOrganizationId.length === 19 && referralOrganizationId > '9223372036854775807'))) throw new Error();
    if (ownerKycStepsEnabled !== undefined && typeof ownerKycStepsEnabled !== 'boolean') throw new Error();
    if (financialAaStepsEnabled !== undefined && typeof financialAaStepsEnabled !== 'boolean') throw new Error();
    if (captureFeeStepsEnabled !== undefined && typeof captureFeeStepsEnabled !== 'boolean') throw new Error();
    if (nomineeStepsEnabled !== undefined && typeof nomineeStepsEnabled !== 'boolean') throw new Error();
    const sessionScope = referralOrganizationId && referralOrganizationId !== value.organizationId
      ? 'tooljet-dealer-viewer-referral-session-v1\0' + JSON.stringify([value.sourceId, referralOrganizationId])
      : 'tooljet-dealer-viewer-session-v1\0' + value.sourceId;
    const lspSecret = createHmac('sha256', secret).update(sessionScope).digest('hex');
    return { origin: value.origin, organizationId: value.organizationId, lspSecret, sourceId: value.sourceId, appId: value.appId, queryIds: value.queryIds, participantClaimQueryId: value.participantClaimQueryId,
      ...(referralOrganizationId && { referralOrganizationId }),
      ...(ownerKycStepsEnabled && { ownerKycStepsEnabled }),
      ...(financialAaStepsEnabled && { financialAaStepsEnabled }),
      ...(captureFeeStepsEnabled && { captureFeeStepsEnabled }),
      ...(nomineeStepsEnabled && { nomineeStepsEnabled }) };
  } catch { throw new Error('Invalid dealer viewer configuration'); }
}

/** Caller supplies the persisted query and app, never browser-supplied binding IDs. */
export async function dealerViewerActor(raw: string, secret: string, binding: Binding, load: (scope: ApplicantSessionScope, id: string) => Promise<Actor | null>) {
  const config = dealerViewerConfig(raw, secret);
  if (!config || binding.sourceId !== config.sourceId || binding.appId !== config.appId || !binding.isPublic ||
    !binding.currentVersionId || binding.appVersionId !== binding.currentVersionId || !config.queryIds.includes(binding.queryId) ||
    binding.origin !== config.origin || (binding.site !== undefined && binding.site !== 'same-origin') ||
    !binding.cookie || !/^[A-Za-z0-9_-]{43}$/.test(binding.cookie)) throw new Error('Dealer viewer unavailable');
  const actor = await load(config, binding.cookie);
  if (!actor || typeof actor.userId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(actor.userId) || (actor.userId.length === 19 && actor.userId > '9223372036854775807') ||
    actor.organizationId !== config.organizationId || actor.emailVerified !== true || typeof actor.email !== 'string' ||
    actor.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(actor.email) ||
    typeof actor.referral !== 'string' || !/^[A-Za-z0-9_-]{39,1021}$/.test(actor.referral)) throw new Error('Dealer viewer unavailable');
  if (actor.personToken !== undefined && (typeof actor.personToken !== 'string' || !/^[A-Za-z0-9_-]{39,1021}$/.test(actor.personToken))) throw new Error('Dealer viewer unavailable');
  if (actor.personToken === undefined && binding.queryId === config.participantClaimQueryId) throw new Error('Dealer viewer unavailable');
  return { userId: actor.userId, organizationId: actor.organizationId, referral: actor.referral, email: actor.email, ...(typeof actor.personToken === 'string' ? { personToken: actor.personToken, participantClaim: binding.queryId === config.participantClaimQueryId } : {}) };
}


type NativeOptions = { method?: string; url?: string; body_toggle?: unknown; body?: unknown; raw_body?: unknown; json_body?: unknown; url_params?: unknown; url_parameters?: unknown; headers?: [string, unknown][] };
const referralRoutes = new Set(['/v1/channel-partners/intakes/lookup', '/v1/channel-partners/intakes']);
const forbiddenInput = new Set(['referraltoken', 'parentid', 'userid', 'organizationid', 'orgid', 'actor', 'actorid', 'emailverified', 'personid', 'token']);
const dealerIntakePath = '/v1/channel-partners/intakes/';
const savedDealerIntake = dealerIntakePath + '{{parameters.draftId}}/';
const financialPath = '/v1/channel-partners/financial-data';
const savedFinancialFollow = financialPath + '/{{parameters.requestId}}';
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const savedOwnerKycPrefix = savedDealerIntake + 'people/{{parameters.personId}}/kyc/';
const ownerKycOperations = new Set(['start', 'sync', 'selfie']);
const savedStepPaths = {
  sign: savedDealerIntake + 'agreement/own-sign',
  dossier: savedDealerIntake + 'referral-dossier',
  completion: savedDealerIntake + 'referral-completion',
};

const serverStepKinds = new Set(['AA', 'FEE', 'CONSENT']);
const savedNomineeIssue = savedDealerIntake + 'person-consent-handoffs';
const savedNomineeClaim = '/v1/channel-partners/named-person-consent-handoffs/claim';
const nomineeReceiptPath = '/v1/channel-partners/person-consents/';
const savedNomineeReceipt = nomineeReceiptPath + '{{parameters.consentId}}';
const savedNomineeSelfie = savedNomineeReceipt + '/selfie';
function stepData(field: unknown): Record<string, unknown> | undefined {
  let input = field;
  if (typeof field === 'string') {
    try { input = JSON.parse(field); } catch { return; }
  }
  if (input && typeof input === 'object' && Object.getPrototypeOf(input) === Object.prototype)
    return input as Record<string, unknown>;
}
function callerStepProof(payload: Record<string, unknown>) {
  if (payload.kind === 'FILE') {
    const data = stepData(payload.data);
    return data?.operation === 'upload' && Object.prototype.hasOwnProperty.call(data, 'referral_token');
  }
  if ((payload.type === 'DOCUMENTS' && payload.kind === 'KYC') ||
      (payload.type === 'AGREEMENT' && payload.kind === 'DIGIO')) {
    const data = stepData(payload.data);
    return data && ['token', 'receipt_id'].some(key => Object.prototype.hasOwnProperty.call(data, key));
  }
  return false;
}

function checkBrowserStep(options: NativeOptions, source: NativeOptions) {
  if (options.method !== 'post' || !/^\/v1\/channel-partners\/intakes\/[^/]+\/steps\/execute$/i.test(options.url ?? '')) return;
  const invalid = () => new Error('Invalid dealer financial step');
  if (options.body_toggle) {
    let payload = options.raw_body || options.json_body;
    if (payload === undefined || payload === null || payload === '') return;
    if (typeof payload === 'string') {
      try { payload = JSON.parse(payload); } catch { throw invalid(); }
    }
    if (!payload || typeof payload !== 'object' || Object.getPrototypeOf(payload) !== Object.prototype) throw invalid();
    const step = payload as Record<string, unknown>;
    if ((typeof step.kind === 'string' && serverStepKinds.has(step.kind)) || callerStepProof(step)) throw invalid();
    return;
  }
  const bodies = [options.body, source.body];
  for (const body of bodies) {
    if (body === undefined || body === null) continue;
    if (!Array.isArray(body) || body.some(row => !Array.isArray(row) || typeof row[0] !== 'string' ||
        (row[0] === 'kind' && (typeof row[1] !== 'string' || serverStepKinds.has(row[1]))))) throw invalid();
  }
  const effective = Object.fromEntries(bodies.flatMap(body => Array.isArray(body) ? body : []));
  if (callerStepProof(effective)) throw invalid();
}

/** Apply only to the fixed saved native intake operations, after template resolution. */
export function bindDealerReferral<T extends NativeOptions>(saved: NativeOptions, parsed: T, actor: { referral: string; userId: string; email: string; personToken?: string; participantClaim?: boolean }, source: NativeOptions = {}): T {
  checkBrowserStep(parsed, source);
  const financialStart = saved.method === 'post' && saved.url === financialPath;
  const financialFollow = (saved.method === 'get' && /^\/v1\/channel-partners\/financial-data\/[^/]+$/.test(parsed.url ?? '')) ||
    (saved.method === 'post' && /^\/v1\/channel-partners\/financial-data\/[^/]+\/(sync|data)$/.test(parsed.url ?? ''));
  if (!actor.personToken && (financialStart || financialFollow)) {
    const rows = (value: unknown) => Array.isArray(value) ? value : [];
    if ([...rows(source.url_params), ...rows(source.url_parameters)].some((row) => Array.isArray(row) && row[0] === 'draft_id')) throw new Error('Invalid financial scope');
    if (financialFollow) {
      const scopes = rows(parsed.url_params).filter((row) => Array.isArray(row) && row[0] === 'draft_id');
      if (scopes.length !== 1 || !uuid(scopes[0][1])) throw new Error('Invalid financial scope');
      return parsed;
    }
    if (parsed.body_toggle !== true || saved.body_toggle !== true || !Array.isArray(parsed.body) || parsed.body.length || !Array.isArray(saved.body) || saved.body.length || parsed.json_body !== undefined || saved.json_body !== undefined || typeof parsed.raw_body !== 'string') throw new Error('Invalid financial scope');
    let packet: any;
    try { packet = JSON.parse(parsed.raw_body)?.input; } catch { throw new Error('Invalid financial scope'); }
    if (!packet || typeof packet !== 'object' || Array.isArray(packet) || !uuid(packet.draft_id) || !Number.isSafeInteger(packet.version) || packet.version < 1 || !['bank', 'gst'].includes(packet.purpose) || typeof packet.mobile !== 'string' || !packet.mobile.trim() || typeof packet.request_id !== 'string' || !packet.request_id.trim()) throw new Error('Invalid financial scope');
    return parsed;
  }
  const claim = saved.method === 'post' && saved.url === savedNomineeClaim;
  const issue = saved.method === 'post' && saved.url === savedNomineeIssue;
  const selfie = saved.method === 'post' && saved.url === savedNomineeSelfie;
  const ownerKyc = saved.method === 'post' && saved.url?.startsWith(savedOwnerKycPrefix) &&
    ownerKycOperations.has(saved.url.slice(savedOwnerKycPrefix.length));
  const ownerPacket = ownerKyc && saved.raw_body === '{{parameters.requestBody}}';
  const directorKyc = ownerKyc && saved.raw_body === '{"input":{}}' && !saved.url?.endsWith('/selfie');
  const sign = saved.method === 'post' && saved.url === savedStepPaths.sign;
  const dossier = saved.method === 'post' && saved.url === savedStepPaths.dossier;
  const completion = saved.method === 'post' && saved.url === savedStepPaths.completion;
  const participantRoutes = new Set([
    `get ${savedNomineeReceipt}`,
    'post /v1/channel-partners/intakes/{{parameters.draftId}}/people/{{parameters.personId}}/kyc/start',
    'post /v1/channel-partners/intakes/{{parameters.draftId}}/people/{{parameters.personId}}/kyc/sync',
  ]);
  if (actor.personToken) {
    if (ownerKyc && !directorKyc) throw new Error('Invalid dealer participant query');
    if (directorKyc && (parsed.raw_body !== '{"input":{}}' || saved.body_toggle !== true || parsed.body_toggle !== true || !Array.isArray(saved.body) || saved.body.length || !Array.isArray(parsed.body) || parsed.body.length || saved.json_body !== undefined || parsed.json_body !== undefined)) throw new Error('Invalid dealer participant body');
    if (claim !== (actor.participantClaim === true) || (!claim && !selfie && !sign && !participantRoutes.has(`${saved.method} ${saved.url}`))) throw new Error('Invalid dealer participant query');
    if (!claim && !selfie && !sign) return parsed;
  } else if (claim || selfie || participantRoutes.has(`${saved.method} ${saved.url}`) && !ownerPacket || (ownerKyc && !ownerPacket)) throw new Error('Invalid dealer participant query');
  if (!claim && !issue && !selfie && !sign && !completion && !dossier && !ownerPacket && (saved.method !== 'post' || !referralRoutes.has(saved.url ?? ''))) return parsed;
  const validTransport = (options: NativeOptions) => options.body_toggle === true &&
    Array.isArray(options.body) && options.body.length === 0 && options.json_body === undefined;
  if (!validTransport(saved) || !validTransport(parsed) || typeof parsed.raw_body !== 'string') throw new Error('Invalid dealer intake body');
  let value: unknown;
  try { value = JSON.parse(parsed.raw_body); } catch { throw new Error('Invalid dealer intake body'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1 ||
    !Object.prototype.hasOwnProperty.call(value, 'input')) throw new Error('Invalid dealer intake body');
  const input = (value as { input: unknown }).input;
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some((key) => forbiddenInput.has(key.toLowerCase().replace(/[_-]/g, '')))) throw new Error('Invalid dealer intake body');
  if (claim) {
    if (Object.keys(input).length !== 0) throw new Error('Invalid dealer participant body');
    return { ...parsed, raw_body: JSON.stringify({ input: { referral_token: actor.referral, token: actor.personToken } }) };
  }
  const validJpeg = (value: unknown) => {
    if (typeof value !== 'string' || !value.startsWith('data:image/jpeg;base64,')) return false;
    const encoded = value.slice(23);
    if (encoded.length > 128 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
    const bytes = Buffer.from(encoded, 'base64');
    return (
      bytes.length >= 5 &&
      bytes.toString('base64') === encoded &&
      bytes[0] === 255 &&
      bytes[1] === 216 &&
      bytes[2] === 255 &&
      bytes[bytes.length - 2] === 255 &&
      bytes[bytes.length - 1] === 217
    );
  };
  if (ownerPacket) {
    const packet = input as Record<string, unknown>;
    const isSelfie = saved.url?.endsWith('/selfie');
    if (!Number.isSafeInteger(packet.version) || (packet.version as number) < 1 || Object.keys(packet).length !== (isSelfie ? 2 : 1)) throw new Error('Invalid owner KYC body');
    if (isSelfie) {
      if (!validJpeg(packet.selfie)) throw new Error('Invalid owner KYC body');
    }
    return { ...parsed, raw_body: JSON.stringify({ input: { ...packet, referral_token: actor.referral } }) };
  }
  if (dossier) {
    const packet = input as Record<string, unknown>;
    const status = packet.action === 'STATUS';
    const fields = packet.fields;
    const noAuthority = (value: unknown): boolean => {
      if (!value || typeof value !== 'object') return true;
      if (Array.isArray(value)) return value.every(noAuthority);
      return Object.entries(value).every(([key, child]) => !forbiddenInput.has(key.toLowerCase().replace(/[_-]/g, '')) && noAuthority(child));
    };
    if (!['STATUS', 'SAVE_HISTORY', 'SAVE_OWN_DIN', 'SAVE_EXECUTION'].includes(packet.action as string) ||
      Object.keys(packet).length !== (status ? 1 : 3) || (!status && (!Number.isSafeInteger(packet.version) || (packet.version as number) < 1 ||
      !fields || typeof fields !== 'object' || Array.isArray(fields) || !noAuthority(fields)))) throw new Error('Invalid owner dossier body');
    if (!status) {
      const data = fields as Record<string, unknown>;
      const exactStrings = (value: unknown, required: string[], optional: string[] = []) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
        const row = value as Record<string, unknown>;
        return required.every((key) => Object.prototype.hasOwnProperty.call(row, key)) &&
          Object.entries(row).every(([key, item]) => [...required, ...optional].includes(key) && typeof item === 'string' && item.length <= 2000);
      };
      const executionKeys = ['legal_name', 'registered_address', 'additional_address', 'signatory_name', 'signatory_designation', 'bank_account_holder', 'bank_name', 'bank_account_number', 'confirm_account_number', 'bank_ifsc', 'approved_outlets'];
      const valid = packet.action === 'SAVE_OWN_DIN' ? exactStrings(data, ['din']) : packet.action === 'SAVE_EXECUTION' ?
        exactStrings(data, executionKeys, ['registration_details']) :
        Object.keys(data).length > 0 && Object.entries(data).every(([key, item]) =>
          key === 'bank' ? exactStrings(item, ['from', 'to'], ['opened_on']) : key === 'gst' && exactStrings(item, ['from', 'to'], ['registered_on']));
      if (!valid) throw new Error('Invalid owner dossier fields');
    }
    return { ...parsed, raw_body: JSON.stringify({ input: { ...packet, referral_token: actor.referral } }) };
  }
  if (sign || completion) {
    const packet = input as Record<string, unknown>;
    const status = completion && packet.action === 'STATUS';
    const validVersion = Number.isSafeInteger(packet.version) && (packet.version as number) >= 1;
    if (sign ? Object.keys(packet).length !== 1 || !validVersion :
      !['STATUS', 'PREPARE', 'FREEZE', 'REFRESH', 'VERIFY_BANK', 'SUBMIT'].includes(packet.action as string) ||
      Object.keys(packet).length !== (status ? 1 : 2) || (!status && !validVersion)) throw new Error('Invalid dealer signing body');
    return { ...parsed, raw_body: JSON.stringify({ input: { ...packet, referral_token: actor.referral } }) };
  }
  if (issue || selfie) {
    const packet = input as Record<string, unknown>;
    const key = issue ? 'slot_id' : 'selfie';
    if (Object.keys(packet).length !== 1 || typeof packet[key] !== 'string' || !(packet[key] as string).length || (selfie && !validJpeg(packet.selfie))) throw new Error('Invalid dealer intake body');
    return { ...parsed, raw_body: JSON.stringify({ input: { ...packet, referral_token: actor.referral } }) };
  }
  if (saved.url === '/v1/channel-partners/intakes') {
    const packet = input as Record<string, unknown>;
    const pan = typeof packet.pan === 'string' ? packet.pan.trim().toUpperCase() : '';
    const entity = pan[3];
    const keys = entity === 'F' ? ['pan', 'businessName', 'applicantName', 'firmType'] : ['pan', 'businessName', 'applicantName'];
    if (!/^[A-Z]{3}[CPF][A-Z][0-9]{4}[A-Z]$/.test(pan) || Object.keys(packet).length !== keys.length ||
      !keys.every((key) => Object.prototype.hasOwnProperty.call(packet, key)) ||
      ![packet.businessName, packet.applicantName].every((value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 255) ||
      (entity === 'F' && !['partnership', 'llp'].includes(packet.firmType as string))) throw new Error('Invalid dealer intake body');
    const details = { pan, partner_name: packet.businessName, email: actor.email,
      ...(entity === 'F' ? { firm_type: packet.firmType } : {}) };
    const person = { id: 'person1', user_id: actor.userId, name: packet.applicantName,
      role: entity === 'C' ? 'Director' : entity === 'P' ? 'Proprietor' : 'Partner', kyc_contact: actor.email };
    return { ...parsed, raw_body: JSON.stringify({ input: { dossier: { details, people: [person] }, referral_token: actor.referral } }) };
  }
  return { ...parsed, raw_body: JSON.stringify({ input: { ...input, referral_token: actor.referral } }) };
}

const dossierSteps = {
  STATUS: ['details', 'dossier_status'],
  SAVE_HISTORY: ['documents', 'save_history'],
  SAVE_OWN_DIN: ['documents', 'save_own_din'],
  SAVE_EXECUTION: ['agreement', 'save_execution'],
} as const;
const completionSteps = {
  STATUS: ['agreement', 'progress'],
  PREPARE: ['agreement', 'progress'],
  VERIFY_BANK: ['agreement', 'verify_bank'],
  FREEZE: ['agreement', 'freeze'],
  REFRESH: ['agreement', 'refresh'],
  SUBMIT: ['review', 'submit'],
} as const;
type DealerQueryResult = { status: string; data?: unknown };
type NomineeSession = { token: string; referral: string };
type NomineeReceipt = {
  id: string;
  status: string;
  draft_id: string;
  person_id: string;
  version?: number;
  documents_step_id?: string;
  agreement_prepared?: boolean;
  agreement_step_id?: string;
  legacy?: boolean;
};
type DealerStepRunner<T, R> = (options: T, omitSourceBody?: boolean, useQueryContentType?: boolean) => Promise<R>;
type DealerStepNode = { type: string; id: string };
type DealerDraft = { draft_id: string; step_nodes?: DealerStepNode[]; version?: number; financial_aa_step?: boolean; capture_fee_step?: boolean; nominee_step?: boolean; owner_kyc_step?: boolean; owner_kyc?: { person_id: string } };

function dealerNode(draft: DealerDraft, stepType: string) {
  if (!Array.isArray(draft.step_nodes)) return;
  const matches = draft.step_nodes.filter(node => node?.type === stepType);
  const nodeId = matches[0]?.id;
  if (matches.length === 1 && validStepId(nodeId)) return nodeId;
}

function validStepId(nodeId: unknown): nodeId is string {
  return typeof nodeId === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(nodeId) &&
    !['constructor', 'prototype'].includes(nodeId);
}

export function withoutContentType(headers: [string, unknown][] = []) {
  return headers.filter(([key]) => key.trim().toLowerCase() !== 'content-type');
}

function nomineeJson<T extends NativeOptions>(query: T, url: string, packet: object): T {
  return { ...query, method: 'post', url, url_params: [], url_parameters: [],
    body_toggle: true, body: [], json_body: undefined,
    headers: [...withoutContentType(query.headers), ['Content-Type', 'application/json']],
    raw_body: JSON.stringify(packet),
  };
}

const nomineeProof = (session: NomineeSession) => ({ token: session.token, referral_token: session.referral });

async function resolveNomineeReceipt<T extends NativeOptions, R extends DealerQueryResult>(
  query: T, run: DealerStepRunner<T, R>, session: NomineeSession, unavailable: () => Error
): Promise<NomineeReceipt> {
  if (query.method !== 'post') throw unavailable();
  const view = await run(nomineeJson(query, savedNomineeClaim, { input: { ...nomineeProof(session), read_receipt: true } }), false, true);
  const receipt = view.data as NomineeReceipt | undefined;
  if (view.status !== 'ok' || receipt?.status !== 'accepted' || !uuid(receipt.id) || !uuid(receipt.draft_id) ||
      typeof receipt.person_id !== 'string' || !/^[1-9][0-9]{0,18}$/.test(receipt.person_id)) throw unavailable();
  return receipt;
}

async function runNomineeKyc<T extends NativeOptions, R extends DealerQueryResult>(
  operation: 'start' | 'sync' | 'selfie', query: T, run: DealerStepRunner<T, R>,
  session: NomineeSession, unavailable: () => Error
): Promise<R> {
  const receipt = await resolveNomineeReceipt(query, run, session, unavailable);
  const draftPath = dealerIntakePath + receipt.draft_id;
  const selfie = operation === 'selfie';
  const expectedPath = selfie ? `${nomineeReceiptPath}${receipt.id}/selfie` : `${draftPath}/people/${receipt.person_id}/kyc/${operation}`;
  if (query.url !== expectedPath) throw unavailable();
  if (receipt.legacy === true) return run(query);
  const nodeId = receipt.documents_step_id;
  if (!validStepId(nodeId) || !Number.isSafeInteger(receipt.version) || (receipt.version as number) < 1) throw unavailable();
  const packet = { type: 'DOCUMENTS', kind: 'KYC', data: {
    ...nomineeProof(session), operation, nodeId, person_id: receipt.person_id, receipt_id: receipt.id, version: receipt.version,
    ...(selfie && { selfie: JSON.parse(query.raw_body as string).input.selfie }),
  } };
  return run(nomineeJson(query, draftPath + '/steps/execute', packet), false, true);
}

async function runDealerNomineeIssue<T extends NativeOptions, R extends DealerQueryResult>(
  query: T, run: DealerStepRunner<T, R>, unavailable: () => Error
) {
  const path = query.url ?? '';
  const draftId = path.slice(dealerIntakePath.length).split('/')[0];
  const draftPath = dealerIntakePath + draftId;
  if (query.method !== 'post' || !uuid(draftId) || path !== draftPath + '/person-consent-handoffs') throw unavailable();
  const view = await run({
    ...query, method: 'get', url: draftPath, url_params: [], url_parameters: [],
    body_toggle: false, raw_body: undefined, body: [], json_body: undefined,
  });
  const draft = view.data as DealerDraft | null;
  if (view.status !== 'ok' || draft?.draft_id !== draftId) throw unavailable();
  if (draft.nominee_step !== true) return run(query);
  const nodeId = dealerNode(draft, 'documents');
  if (!nodeId || !Number.isSafeInteger(draft.version) || (draft.version as number) < 1) throw unavailable();
  const { slot_id, referral_token } = JSON.parse(query.raw_body as string).input;
  return run({
    ...query, url: draftPath + '/steps/execute', url_params: [], url_parameters: [],
    raw_body: JSON.stringify({ type: 'DOCUMENTS', kind: 'CONSENT', data: {
      nodeId, operation: 'issue_nominee', version: draft.version, slot_id, referral_token,
    } }),
  });
}

function financialStepPlan(saved: NativeOptions, query: NativeOptions, unavailable: () => Error) {
  const path = query.url ?? '';
  if (saved.method === 'post' && saved.url === financialPath && path === financialPath) {
    const { input } = JSON.parse(query.raw_body as string);
    if (!uuid(input?.draft_id)) throw unavailable();
    const { version, purpose, request_id, mobile, email, dob } = input;
    return { draftId: input.draft_id, operation: 'start', input: { version, purpose, request_id, mobile, email, dob } };
  }
  const follow = /^\/v1\/channel-partners\/financial-data\/([^/]+)(\/(?:sync|data))?$/.exec(path);
  if (follow && saved.url === savedFinancialFollow + (follow[2] ?? '') &&
      saved.method === (follow[2] ? 'post' : 'get')) {
    const draftId = Array.isArray(query.url_params) && query.url_params.find(row => Array.isArray(row) && row[0] === 'draft_id')?.[1];
    if (!uuid(draftId) || !uuid(follow[1])) throw unavailable();
    return { draftId, operation: follow[2]?.slice(1) ?? 'get', input: { request_id: follow[1] } };
  }
  if (saved.method === 'post' && saved.url === savedDealerIntake + 'steps/execute' && saved.raw_body === '{{parameters.requestBody}}' &&
      query.body_toggle === true && saved.body_toggle === true &&
      Array.isArray(saved.body) && !saved.body.length && Array.isArray(query.body) && !query.body.length &&
      query.json_body === undefined && saved.json_body === undefined &&
      path.startsWith(dealerIntakePath) && path.endsWith('/steps/execute') && typeof query.raw_body === 'string') {
    const packet = JSON.parse(query.raw_body);
    if (packet?.type !== 'DOCUMENTS' || packet.kind !== 'FILE' || packet.data?.operation !== 'attach_financial_data') return;
    const draftId = path.slice(dealerIntakePath.length, -'/steps/execute'.length);
    if (!uuid(draftId)) throw unavailable();
    const { version, purpose, request_id, linked_account_ref } = packet.data;
    return { draftId, operation: 'attach', input: { version, purpose, request_id, linked_account_ref } };
  }
}

async function runDealerFinancialStep<T extends NativeOptions, R extends DealerQueryResult>(
  plan: NonNullable<ReturnType<typeof financialStepPlan>>,
  query: T,
  run: (options: T) => Promise<R>,
  referral: string,
  unavailable: () => Error
) {
  const draftPath = dealerIntakePath + plan.draftId;
  const view = await run({
    ...query, method: 'get', url: draftPath, url_params: [], url_parameters: [],
    body_toggle: false, raw_body: undefined, body: [], json_body: undefined,
  });
  const draft = view.data as DealerDraft | null;
  if (view.status !== 'ok' || draft?.draft_id !== plan.draftId) throw unavailable();
  if (draft.financial_aa_step !== true) return run(query);
  const nodeId = dealerNode(draft, 'documents');
  if (!nodeId || !Number.isSafeInteger(draft.version) || (draft.version as number) < 1) throw unavailable();
  return run({
    ...query, method: 'post', url: draftPath + '/steps/execute', url_params: [], url_parameters: [],
    body_toggle: true, body: [], json_body: undefined,
    raw_body: JSON.stringify({ type: 'DOCUMENTS', kind: 'AA', data: {
      version: draft.version, ...plan.input, referral_token: referral, nodeId, operation: plan.operation,
    } }),
  });
}

type EvidencePlan = { draftId: string; operation: 'checkout' | 'refresh' } |
  { draftId: string; operation: 'upload'; input: Record<string, unknown>; file: unknown };

function evidenceStepPlan(saved: NativeOptions, query: NativeOptions, sourceBody: unknown, unavailable: () => Error): EvidencePlan | undefined {
  if (saved.method !== 'post' || query.method !== 'post') return;
  const path = query.url ?? '';
  if (!path.startsWith(dealerIntakePath)) return;
  const [draftId, ...segments] = path.slice(dealerIntakePath.length).split('/');
  const suffix = segments.join('/');
  if (!uuid(draftId) || saved.url !== savedDealerIntake + suffix) return;
  if (suffix === 'fee/checkout' || suffix === 'fee/refresh')
    return { draftId, operation: suffix === 'fee/checkout' ? 'checkout' : 'refresh' };
  if (suffix !== 'steps/execute' || !!saved.body_toggle !== !!query.body_toggle) return;

  const queryRows = Array.isArray(query.body) ? query.body : [];
  const sourceRows = Array.isArray(sourceBody) ? sourceBody : [];
  const raw = query.raw_body || query.json_body;
  // The multipart serializer takes object-valued raw bodies as field maps.
  const fields = query.body_toggle
    ? (raw && typeof raw === 'object' && Object.getPrototypeOf(raw) === Object.prototype ? raw as Record<string, unknown> : undefined)
    : Object.fromEntries([...queryRows, ...sourceRows]);
  if (!fields) return;
  if (fields.type !== 'DOCUMENTS' || fields.kind !== 'FILE') return;
  const input = stepData(fields.data);
  if (input?.operation !== 'upload') return;
  if (Object.keys(fields).filter(key => key !== '').length !== 4 || !fields.file ||
      Object.keys(input).some(key => !['operation', 'nodeId', 'code', 'version', 'location'].includes(key))) throw unavailable();
  return { draftId, operation: 'upload', input, file: fields.file };
}

async function runDealerEvidenceStep<T extends NativeOptions, R extends DealerQueryResult>(
  plan: EvidencePlan, query: T, run: DealerStepRunner<T, R>, referral: string, unavailable: () => Error
) {
  const draftPath = dealerIntakePath + plan.draftId;
  const view = await run({
    ...query, method: 'get', url: draftPath, url_params: [], url_parameters: [],
    body_toggle: false, raw_body: undefined, body: [], json_body: undefined,
  });
  const draft = view.data as DealerDraft | null;
  if (view.status !== 'ok' || draft?.draft_id !== plan.draftId) throw unavailable();
  if (draft.capture_fee_step !== true) return run(query);
  const nodeId = dealerNode(draft, 'documents');
  if (!nodeId || !Number.isSafeInteger(draft.version) || (draft.version as number) < 1) throw unavailable();
  const destination = { ...query, method: 'post', url: draftPath + '/steps/execute', url_params: [], url_parameters: [], json_body: undefined };
  const proof = { nodeId, operation: plan.operation, referral_token: referral };
  if (plan.operation === 'upload') {
    return run({ ...destination, body_toggle: false, raw_body: undefined, body: [
      ['type', 'DOCUMENTS'], ['kind', 'FILE'], ['data', JSON.stringify({ ...plan.input, ...proof })], ['file', plan.file],
    ] }, true);
  }
  return run({ ...destination, body_toggle: true, body: [],
    raw_body: JSON.stringify({ type: 'DOCUMENTS', kind: 'FEE', data: { version: draft.version, ...proof } }),
  });
}

/** Called after validating the saved query path and binding the authenticated actor. */
export async function runDealerSavedStep<T extends NativeOptions, R extends DealerQueryResult>(
  saved: NativeOptions,
  query: T,
  run: DealerStepRunner<T, R>,
  unavailable = () => new Error('Dealer onboarding step unavailable'),
  { ownerKycStepsEnabled = false, financialReferral, evidenceReferral, evidenceSourceBody, nomineeStepsEnabled = false, nomineeSession }:
    { ownerKycStepsEnabled?: boolean; financialReferral?: string; evidenceReferral?: string; evidenceSourceBody?: unknown; nomineeStepsEnabled?: boolean; nomineeSession?: NomineeSession } = {}
): Promise<R> {
  if (nomineeSession && saved.method === 'get' && saved.url === savedNomineeReceipt) {
    const path = query.url ?? '';
    const receipt_id = path.slice(nomineeReceiptPath.length);
    if (query.method !== 'get' || !path.startsWith(nomineeReceiptPath) || !uuid(receipt_id)) throw unavailable();
    return run(nomineeJson(query, savedNomineeClaim, { input: {
      receipt_id, token: nomineeSession.token, referral_token: nomineeSession.referral,
    } }), false, true);
  }
  if (nomineeSession && saved.method === 'post') {
    const operation = saved.url === savedNomineeSelfie ? 'selfie' : saved.raw_body === '{"input":{}}' &&
      (['start', 'sync'] as const).find(action => saved.url === savedOwnerKycPrefix + action);
    if (operation) return runNomineeKyc(operation, query, run, nomineeSession, unavailable);
  }
  if (nomineeStepsEnabled && saved.method === 'post' && saved.url === savedNomineeIssue)
    return runDealerNomineeIssue(query, run, unavailable);
  if (evidenceReferral) {
    const plan = evidenceStepPlan(saved, query, evidenceSourceBody, unavailable);
    if (plan) return runDealerEvidenceStep(plan, query, run, evidenceReferral, unavailable);
  }
  if (financialReferral) {
    const plan = financialStepPlan(saved, query, unavailable);
    if (plan) return runDealerFinancialStep(plan, query, run, financialReferral, unavailable);
  }
  const operationPath = Object.values(savedStepPaths).find(path => path === saved.url);
  const kycOperation = saved.raw_body === '{{parameters.requestBody}}' && saved.url?.startsWith(savedOwnerKycPrefix)
    ? saved.url.slice(savedOwnerKycPrefix.length) : undefined;
  const ownerKyc = ownerKycStepsEnabled && ownerKycOperations.has(kycOperation ?? '');
  if (saved.method !== 'post' || (!operationPath && !ownerKyc)) return run(query);
  const path = query.url ?? '';
  const draftId = path.slice(dealerIntakePath.length).split('/')[0];
  const draftPath = dealerIntakePath + draftId;
  const kycPath = ownerKyc && /^\/people\/([1-9][0-9]{0,18})\/kyc\/(start|sync|selfie)$/.exec(path.slice(draftPath.length));
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(draftId) ||
    (ownerKyc
      ? !path.startsWith(draftPath + '/') || !kycPath || kycPath[2] !== kycOperation
      : path !== draftPath + '/' + operationPath?.slice(savedDealerIntake.length)))
    throw unavailable();

  const { action, ...input } = JSON.parse(query.raw_body as string).input;
  const execute = (type: string, kind: string, data: Record<string, unknown>) =>
    run({
      ...query,
      url: draftPath + '/steps/execute',
      url_params: [],
      raw_body: JSON.stringify({ type: type.toUpperCase(), kind, data }),
    });
  if (operationPath === savedStepPaths.sign) {
    if (nomineeSession) {
      const receipt = await resolveNomineeReceipt(query, run, nomineeSession, unavailable);
      if (receipt.draft_id !== draftId) throw unavailable();
      if (receipt.legacy !== true) {
        const nodeId = receipt.agreement_step_id;
        if (receipt.agreement_prepared !== true || !validStepId(nodeId) || !Number.isSafeInteger(input.version) ||
            receipt.version !== input.version) throw unavailable();
        return run(nomineeJson(query, draftPath + '/steps/execute', { type: 'AGREEMENT', kind: 'DIGIO', data: {
          ...nomineeProof(nomineeSession), operation: 'sign', nodeId, version: input.version, receipt_id: receipt.id,
        } }), false, true);
      }
    }
    return execute('agreement', 'DIGIO', { ...input, operation: 'sign' });
  }

  const dossier = operationPath === savedStepPaths.dossier;
  const actions: Readonly<Record<string, readonly [string, string]>> = dossier ? dossierSteps : completionSteps;
  if (!ownerKyc && !Object.prototype.hasOwnProperty.call(actions, action)) throw unavailable();
  const [type, operation] = ownerKyc ? ['details', kycOperation] : actions[action];
  const view = await run({
    ...query, method: 'get', url: draftPath, url_params: [],
    body_toggle: false, raw_body: undefined, body: [],
  });
  const draft = view.data as DealerDraft | null;
  if (view.status !== 'ok' || draft?.draft_id !== draftId)
    throw unavailable();
  if (ownerKyc) {
    if (!kycPath || draft.owner_kyc?.person_id !== kycPath[1]) throw unavailable();
    if (draft.owner_kyc_step !== true) return run(query);
  }
  const nodeFor = (stepType: string) => dealerNode(draft, stepType);
  const nodeId = nodeFor(type);
  if (!nodeId) throw unavailable();

  if (kycPath)
    return execute(type, 'KYC', { ...input, person_id: kycPath[1], nodeId, operation });

  let result = await execute(type, 'REFERRAL', operation === 'progress'
    ? { nodeId, operation, referral_token: input.referral_token }
    : { ...input, nodeId, operation });

  if (!dossier && action === 'PREPARE') {
    const progress = result.data as { stage?: string; version?: number; nodeId?: string } | null;
    const nextType = ['details', 'documents'].find(candidate => progress?.nodeId && nodeFor(candidate) === progress.nodeId);
    if (result.status !== 'ok' || progress?.stage !== 'evidence_ready' || progress.version !== input.version || !nextType)
      throw unavailable();
    result = await execute(nextType, 'REFERRAL', { ...input, nodeId: progress.nodeId, operation: 'prepare' });
  }
  if (dossier || result.status !== 'ok' || !result.data || typeof result.data !== 'object')
    return result;
  const data = { ...(result.data as Record<string, unknown>) };
  delete data.nodeId;
  return { ...result, data };
}

/** Strip caller-supplied identity for the public dealer source, including legacy phone headers. */
export function dealerViewerHeaders(headers: [string, unknown][] = []): [string, unknown][] {
  if (!Array.isArray(headers)) return [];
  return headers.filter((row) => {
    if (!Array.isArray(row) || typeof row[0] !== 'string') return false;
    const name = row[0].trim().toLowerCase();
    return !name.startsWith('x-gct-') && !name.startsWith('x-forwarded-') &&
      !['authorization', 'cookie', 'forwarded', 'x-real-ip', 'x-user-id', 'x-org-id', 'x-organization-id'].includes(name);
  });
}
