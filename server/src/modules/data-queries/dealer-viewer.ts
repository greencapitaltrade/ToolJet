import { createHmac } from 'node:crypto';
import type { ApplicantSessionScope } from '../applicant-session/store';

export const DEALER_VIEWER_ENV = 'TOOLJET_DEALER_VIEWER';
export const DEALER_VIEWER_COOKIE = '__Host-tj-dealer-viewer';
type Binding = {
  sourceId: string;
  appId: string;
  appVersionId: string;
  currentVersionId: string;
  queryId: string;
  isPublic: boolean;
  origin?: string;
  site?: string;
  cookie?: string;
};
type Config = ApplicantSessionScope & {
  sourceId: string;
  appId: string;
  queryIds: string[];
  participantClaimQueryId?: string;
  referralOrganizationId?: string;
};
type Actor = {
  userId?: unknown;
  organizationId?: unknown;
  email?: unknown;
  emailVerified?: unknown;
  referral?: unknown;
  personToken?: unknown;
};

export function dealerViewerConfig(raw?: string, secret?: string): Config | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    const origin = new URL(value.origin);
    if (
      !secret ||
      secret.length < 32 ||
      origin.protocol !== 'https:' ||
      origin.origin !== value.origin ||
      typeof value.organizationId !== 'string' ||
      !/^[1-9][0-9]{0,18}$/.test(value.organizationId) ||
      typeof value.sourceId !== 'string' ||
      !value.sourceId ||
      typeof value.appId !== 'string' ||
      !value.appId ||
      !Array.isArray(value.queryIds) ||
      !value.queryIds.length ||
      !value.queryIds.every((id: unknown) => typeof id === 'string' && id)
    )
      throw new Error();
    if (
      value.participantClaimQueryId !== undefined &&
      (typeof value.participantClaimQueryId !== 'string' || !value.queryIds.includes(value.participantClaimQueryId))
    )
      throw new Error();
    const { referralOrganizationId } = value;
    if (
      referralOrganizationId !== undefined &&
      (typeof referralOrganizationId !== 'string' ||
        !/^[1-9][0-9]{0,18}$/.test(referralOrganizationId) ||
        (referralOrganizationId.length === 19 && referralOrganizationId > '9223372036854775807'))
    )
      throw new Error();
    const sessionScope =
      referralOrganizationId && referralOrganizationId !== value.organizationId
        ? 'tooljet-dealer-viewer-referral-session-v1\0' + JSON.stringify([value.sourceId, referralOrganizationId])
        : 'tooljet-dealer-viewer-session-v1\0' + value.sourceId;
    const lspSecret = createHmac('sha256', secret).update(sessionScope).digest('hex');
    return {
      origin: value.origin,
      organizationId: value.organizationId,
      lspSecret,
      sourceId: value.sourceId,
      appId: value.appId,
      queryIds: value.queryIds,
      participantClaimQueryId: value.participantClaimQueryId,
      ...(referralOrganizationId && { referralOrganizationId }),
    };
  } catch {
    throw new Error('Invalid dealer viewer configuration');
  }
}

/** Caller supplies the persisted query and app, never browser-supplied binding IDs. */
export async function dealerViewerActor(
  raw: string,
  secret: string,
  binding: Binding,
  load: (scope: ApplicantSessionScope, id: string) => Promise<Actor | null>
) {
  const config = dealerViewerConfig(raw, secret);
  if (
    !config ||
    binding.sourceId !== config.sourceId ||
    binding.appId !== config.appId ||
    !binding.isPublic ||
    !binding.currentVersionId ||
    binding.appVersionId !== binding.currentVersionId ||
    !config.queryIds.includes(binding.queryId) ||
    binding.origin !== config.origin ||
    (binding.site !== undefined && binding.site !== 'same-origin') ||
    !binding.cookie ||
    !/^[A-Za-z0-9_-]{43}$/.test(binding.cookie)
  )
    throw new Error('Dealer viewer unavailable');
  const actor = await load(config, binding.cookie);
  if (
    !actor ||
    typeof actor.userId !== 'string' ||
    !/^[1-9][0-9]{0,18}$/.test(actor.userId) ||
    (actor.userId.length === 19 && actor.userId > '9223372036854775807') ||
    actor.organizationId !== config.organizationId ||
    actor.emailVerified !== true ||
    typeof actor.email !== 'string' ||
    actor.email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(actor.email) ||
    typeof actor.referral !== 'string' ||
    !/^[A-Za-z0-9_-]{39,1021}$/.test(actor.referral)
  )
    throw new Error('Dealer viewer unavailable');
  if (
    actor.personToken !== undefined &&
    (typeof actor.personToken !== 'string' || !/^[A-Za-z0-9_-]{39,1021}$/.test(actor.personToken))
  )
    throw new Error('Dealer viewer unavailable');
  if (actor.personToken === undefined && binding.queryId === config.participantClaimQueryId)
    throw new Error('Dealer viewer unavailable');
  return {
    userId: actor.userId,
    organizationId: actor.organizationId,
    referral: actor.referral,
    email: actor.email,
    ...(typeof actor.personToken === 'string'
      ? { personToken: actor.personToken, participantClaim: binding.queryId === config.participantClaimQueryId }
      : {}),
  };
}

type NativeOptions = {
  method?: string;
  url?: string;
  body_toggle?: unknown;
  body?: unknown;
  raw_body?: unknown;
  json_body?: unknown;
  url_params?: unknown;
  url_parameters?: unknown;
  headers?: [string, unknown][];
};
const referralRoutes = new Set(['/v1/channel-partners/intakes/lookup', '/v1/channel-partners/intakes']);
const forbiddenInput = new Set([
  'referraltoken',
  'parentid',
  'userid',
  'organizationid',
  'orgid',
  'actor',
  'actorid',
  'emailverified',
  'personid',
  'token',
]);
const dealerIntakePath = '/v1/channel-partners/intakes/';
const savedDealerIntake = dealerIntakePath + '{{parameters.draftId}}/';
const stepExecuteSuffix = '/steps/execute';
const savedExecute = savedDealerIntake + 'steps/execute';
const savedFinancialBody = '{"type":"DOCUMENTS","kind":"AA","data":{{parameters.requestData}}}';
const savedFeeBody = '{"type":"DOCUMENTS","kind":"FEE","data":{{parameters.requestData}}}';
const financialFields = {
  start: ['version', 'purpose', 'request_id', 'mobile', 'email', 'dob'],
  attach: ['version', 'purpose', 'request_id', 'linked_account_ref'],
  get: ['purpose', 'request_id'],
  sync: ['purpose', 'request_id'],
  data: ['purpose', 'request_id'],
} as const;
const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const savedNomineeResolve = '/v1/channel-partners/person-consents/resolve';
const nomineeReceiptPath = '/v1/channel-partners/person-consents/';
const savedNomineeReceipt = nomineeReceiptPath + '{{parameters.consentId}}';
const serverStepKinds = new Set(['AA', 'FEE', 'CONSENT', 'KYC', 'REFERRAL']);

const dealerOperations = {
  issue_nominee: 'owner',
  nominee_invitations: 'owner',
  save_draft: 'owner',
  owner_kyc_start: 'owner',
  owner_kyc_sync: 'owner',
  owner_kyc_selfie: 'owner',
  nominee_kyc_start: 'nominee',
  nominee_kyc_sync: 'nominee',
  nominee_kyc_selfie: 'nominee',
  sign: 'either',
  dossier: 'owner',
  completion: 'owner',
} as const;
type DealerOperation = keyof typeof dealerOperations;

function savedDealerOperation(saved: NativeOptions): DealerOperation | undefined {
  if (saved.method !== 'post' || saved.url !== savedExecute) return;
  return (Object.keys(dealerOperations) as DealerOperation[]).find(
    (operation) => saved.raw_body === `{"operation":"${operation}","input":{{parameters.requestData}}}`
  );
}

function hasJsonBody(options: NativeOptions) {
  return (
    options.body_toggle === true &&
    Array.isArray(options.body) &&
    options.body.length === 0 &&
    options.json_body === undefined
  );
}

function parsedDraftId(query: NativeOptions) {
  const path = query.url ?? '';
  const draftId = path.slice(dealerIntakePath.length, -stepExecuteSuffix.length);
  if (query.method === 'post' && uuid(draftId) && path === dealerIntakePath + draftId + stepExecuteSuffix)
    return draftId;
}

function dealerOperationInput(
  saved: NativeOptions,
  query: NativeOptions,
  operation: DealerOperation,
  invalid: () => Error
) {
  if (!parsedDraftId(query) || !hasJsonBody(saved) || !hasJsonBody(query) || typeof query.raw_body !== 'string')
    throw invalid();
  const packet = stepData(query.raw_body);
  const input = stepData(packet?.input);
  if (
    packet?.operation !== operation ||
    Object.keys(packet).length !== 2 ||
    !packet.input ||
    typeof packet.input !== 'object' ||
    !input
  )
    throw invalid();
  return input;
}

function stepData(field: unknown): Record<string, unknown> | undefined {
  let input = field;
  if (typeof field === 'string') {
    try {
      input = JSON.parse(field);
    } catch {
      return;
    }
  }
  if (input && typeof input === 'object' && Object.getPrototypeOf(input) === Object.prototype)
    return input as Record<string, unknown>;
}
function callerStepProof(payload: Record<string, unknown>) {
  if (payload.kind === 'FILE') {
    const data = stepData(payload.data);
    return data?.operation === 'upload' && Object.prototype.hasOwnProperty.call(data, 'referral_token');
  }
  if (payload.type === 'AGREEMENT' && payload.kind === 'DIGIO') {
    const data = stepData(payload.data);
    return data && ['token', 'receipt_id'].some((key) => Object.prototype.hasOwnProperty.call(data, key));
  }
  return false;
}

function validJpeg(value: unknown) {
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
}

function checkBrowserStep(options: NativeOptions, source: NativeOptions) {
  if (options.method !== 'post' || !/^\/v1\/channel-partners\/intakes\/[^/]+\/steps\/execute$/i.test(options.url ?? ''))
    return;
  const invalid = () => new Error('Invalid dealer step');
  if (options.body_toggle) {
    let payload = options.raw_body || options.json_body;
    if (payload === undefined || payload === null || payload === '') return;
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        throw invalid();
      }
    }
    if (!payload || typeof payload !== 'object' || Object.getPrototypeOf(payload) !== Object.prototype) throw invalid();
    const step = payload as Record<string, unknown>;
    if ((typeof step.kind === 'string' && serverStepKinds.has(step.kind)) || callerStepProof(step)) throw invalid();
    return;
  }
  const bodies = [options.body, source.body];
  for (const body of bodies) {
    if (body === undefined || body === null) continue;
    if (
      !Array.isArray(body) ||
      body.some(
        (row) =>
          !Array.isArray(row) ||
          typeof row[0] !== 'string' ||
          (row[0] === 'kind' && (typeof row[1] !== 'string' || serverStepKinds.has(row[1])))
      )
    )
      throw invalid();
  }
  const effective = Object.fromEntries(bodies.flatMap((body) => (Array.isArray(body) ? body : [])));
  if (callerStepProof(effective)) throw invalid();
}

/** Apply only to the fixed saved native intake operations, after template resolution. */
export function bindDealerReferral<T extends NativeOptions>(
  saved: NativeOptions,
  parsed: T,
  actor: { referral: string; userId: string; email: string; personToken?: string; participantClaim?: boolean },
  source: NativeOptions = {}
): T {
  if (savedEvidenceKind(saved)) {
    if (actor.personToken || actor.participantClaim) throw new Error('Invalid dealer participant query');
    const invalid = () => new Error('Invalid dealer evidence step');
    evidencePacket(saved, parsed, invalid);
    return parsed;
  }
  checkBrowserStep(parsed, source);
  const claim = saved.method === 'post' && saved.url === savedNomineeResolve;
  const operation = savedDealerOperation(saved);
  const invalid = () => new Error('Invalid dealer intake body');
  const role = operation && dealerOperations[operation];
  const receipt = saved.method === 'get' && saved.url === savedNomineeReceipt;
  if (actor.personToken) {
    if (claim !== (actor.participantClaim === true) || (!claim && !receipt && role !== 'nominee' && role !== 'either'))
      throw new Error('Invalid dealer participant query');
    if (receipt) return parsed;
  } else if (claim || receipt || role === 'nominee') throw new Error('Invalid dealer participant query');
  if (!claim && !operation && (saved.method !== 'post' || !referralRoutes.has(saved.url ?? ''))) {
    const savedDraft = dealerIntakePath + '{{parameters.draftId}}';
    if ((saved.url === savedExecute && saved.method === 'post') || (saved.url === savedDraft && saved.method === 'get'))
      return parsed;
    throw new Error('Invalid dealer intake query');
  }
  let input: Record<string, unknown>;
  if (operation) {
    input = dealerOperationInput(saved, parsed, operation, invalid);
  } else {
    if (!hasJsonBody(saved) || !hasJsonBody(parsed) || typeof parsed.raw_body !== 'string') throw invalid();
    const value = stepData(parsed.raw_body);
    const body = stepData(value?.input);
    if (!value || Object.keys(value).length !== 1 || !value.input || typeof value.input !== 'object' || !body)
      throw invalid();
    input = body;
  }
  const personSelector =
    operation?.startsWith('owner_kyc_') || operation === 'nominee_kyc_start' || operation === 'nominee_kyc_sync';
  if (
    Object.keys(input).some(
      (key) => !(personSelector && key === 'person_id') && forbiddenInput.has(key.toLowerCase().replace(/[_-]/g, ''))
    )
  )
    throw invalid();
  if (claim) {
    if (parsed.url !== savedNomineeResolve || Object.keys(input).length !== 0)
      throw new Error('Invalid dealer participant body');
    return {
      ...parsed,
      raw_body: JSON.stringify({ input: { referral_token: actor.referral, token: actor.personToken } }),
    };
  }
  const bound = () => ({
    ...parsed,
    raw_body: JSON.stringify({ input: { ...input, referral_token: actor.referral } }),
  });
  const validPerson = (value: unknown) => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value);
  if (operation?.startsWith('owner_kyc_')) {
    const isSelfie = operation === 'owner_kyc_selfie';
    if (
      !Number.isSafeInteger(input.version) ||
      (input.version as number) < 1 ||
      !validPerson(input.person_id) ||
      Object.keys(input).length !== (isSelfie ? 3 : 2) ||
      (isSelfie && !validJpeg(input.selfie))
    )
      throw new Error('Invalid owner KYC body');
    return bound();
  }
  if (operation === 'nominee_kyc_start' || operation === 'nominee_kyc_sync') {
    if (!validPerson(input.person_id) || Object.keys(input).length !== 1) throw invalid();
    return bound();
  }
  if (operation === 'nominee_kyc_selfie') {
    if (!uuid(input.receipt_id) || !validJpeg(input.selfie) || Object.keys(input).length !== 2) throw invalid();
    return bound();
  }
  if (operation === 'save_draft') {
    const changes = input.details ?? input.person;
    if (
      Object.keys(input).length !== 2 ||
      !Number.isSafeInteger(input.version) ||
      (input.version as number) < 1 ||
      typeof changes !== 'object' ||
      !stepData(changes)
    )
      throw invalid();
    return bound();
  }
  if (operation === 'dossier') {
    const packet = input;
    const status = packet.action === 'STATUS';
    const fields = packet.fields;
    const noAuthority = (value: unknown): boolean => {
      if (!value || typeof value !== 'object') return true;
      if (Array.isArray(value)) return value.every(noAuthority);
      return Object.entries(value).every(
        ([key, child]) => !forbiddenInput.has(key.toLowerCase().replace(/[_-]/g, '')) && noAuthority(child)
      );
    };
    if (
      !['STATUS', 'SAVE_HISTORY', 'SAVE_OWN_DIN', 'SAVE_EXECUTION'].includes(packet.action as string) ||
      Object.keys(packet).length !== (status ? 1 : 3) ||
      (!status &&
        (!Number.isSafeInteger(packet.version) ||
          (packet.version as number) < 1 ||
          !fields ||
          typeof fields !== 'object' ||
          Array.isArray(fields) ||
          !noAuthority(fields)))
    )
      throw new Error('Invalid owner dossier body');
    if (!status) {
      const data = fields as Record<string, unknown>;
      const exactStrings = (value: unknown, required: string[], optional: string[] = []) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
        const row = value as Record<string, unknown>;
        return (
          required.every((key) => Object.prototype.hasOwnProperty.call(row, key)) &&
          Object.entries(row).every(
            ([key, item]) => [...required, ...optional].includes(key) && typeof item === 'string' && item.length <= 2000
          )
        );
      };
      const executionKeys = [
        'legal_name',
        'registered_address',
        'additional_address',
        'signatory_name',
        'signatory_designation',
        'bank_account_holder',
        'bank_name',
        'bank_account_number',
        'confirm_account_number',
        'bank_ifsc',
        'approved_outlets',
      ];
      const valid =
        packet.action === 'SAVE_OWN_DIN'
          ? exactStrings(data, ['din'])
          : packet.action === 'SAVE_EXECUTION'
            ? exactStrings(data, executionKeys, ['registration_details'])
            : Object.keys(data).length > 0 &&
              Object.entries(data).every(([key, item]) =>
                key === 'bank'
                  ? exactStrings(item, ['from', 'to'], ['opened_on'])
                  : key === 'gst' && exactStrings(item, ['from', 'to'], ['registered_on'])
              );
      if (!valid) throw new Error('Invalid owner dossier fields');
    }
    return { ...parsed, raw_body: JSON.stringify({ input: { ...packet, referral_token: actor.referral } }) };
  }
  if (operation === 'sign' || operation === 'completion') {
    const status = operation === 'completion' && input.action === 'STATUS';
    const validVersion = Number.isSafeInteger(input.version) && (input.version as number) >= 1;
    if (
      operation === 'sign'
        ? Object.keys(input).length !== 1 || !validVersion
        : !['STATUS', 'PREPARE', 'FREEZE', 'REFRESH', 'VERIFY_BANK', 'SUBMIT'].includes(input.action as string) ||
          Object.keys(input).length !== (status ? 1 : 2) ||
          (!status && !validVersion)
    )
      throw new Error('Invalid dealer signing body');
    return bound();
  }
  if (operation === 'issue_nominee') {
    if (Object.keys(input).length !== 1 || typeof input.slot_id !== 'string' || !input.slot_id.length) throw invalid();
    return bound();
  }
  if (operation === 'nominee_invitations') {
    const validEmail =
      typeof input.email === 'string' && input.email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email);
    if (
      input.action === 'STATUS'
        ? Object.keys(input).length !== (validEmail ? 2 : 1)
        : input.action !== 'REVOKE' || Object.keys(input).length !== 2 || !uuid(input.id)
    )
      throw invalid();
    return bound();
  }
  if (saved.url === '/v1/channel-partners/intakes') {
    const packet = input as Record<string, unknown>;
    const pan = typeof packet.pan === 'string' ? packet.pan.trim().toUpperCase() : '';
    const entity = pan[3];
    const keys =
      entity === 'F' ? ['pan', 'businessName', 'applicantName', 'firmType'] : ['pan', 'businessName', 'applicantName'];
    if (
      !/^[A-Z]{3}[CPF][A-Z][0-9]{4}[A-Z]$/.test(pan) ||
      Object.keys(packet).length !== keys.length ||
      !keys.every((key) => Object.prototype.hasOwnProperty.call(packet, key)) ||
      ![packet.businessName, packet.applicantName].every(
        (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 255
      ) ||
      (entity === 'F' && !['partnership', 'llp'].includes(packet.firmType as string))
    )
      throw new Error('Invalid dealer intake body');
    const details = {
      pan,
      partner_name: packet.businessName,
      email: actor.email,
      ...(entity === 'F' ? { firm_type: packet.firmType } : {}),
    };
    const person = {
      id: 'person1',
      user_id: actor.userId,
      name: packet.applicantName,
      role: entity === 'C' ? 'Director' : entity === 'P' ? 'Proprietor' : 'Partner',
      kyc_contact: actor.email,
    };
    return {
      ...parsed,
      raw_body: JSON.stringify({ input: { dossier: { details, people: [person] }, referral_token: actor.referral } }),
    };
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
};
type DealerStepRunner<T, R> = (options: T, omitSourceBody?: boolean, useQueryContentType?: boolean) => Promise<R>;
type DealerStepNode = { type: string; id: string };
type DealerDraft = {
  draft_id: string;
  step_nodes?: DealerStepNode[];
  version?: number;
  financial_aa_step?: boolean;
  capture_fee_step?: boolean;
  nominee_step?: boolean;
  owner_kyc?: { person_id: string };
};

function dealerNode(draft: DealerDraft, stepType: string) {
  if (!Array.isArray(draft.step_nodes)) return;
  const matches = draft.step_nodes.filter((node) => node?.type === stepType);
  const nodeId = matches[0]?.id;
  if (matches.length === 1 && validStepId(nodeId)) return nodeId;
}

function validStepId(nodeId: unknown): nodeId is string {
  return (
    typeof nodeId === 'string' &&
    /^[a-z][a-z0-9_]{0,63}$/.test(nodeId) &&
    !['constructor', 'prototype'].includes(nodeId)
  );
}

export function withoutContentType(headers: [string, unknown][] = []) {
  return headers.filter(([key]) => key.trim().toLowerCase() !== 'content-type');
}

function jsonStepOptions<T extends NativeOptions>(query: T, url: string, packet: object): T {
  return {
    ...query,
    method: 'post',
    url,
    url_params: [],
    url_parameters: [],
    body_toggle: true,
    body: [],
    json_body: undefined,
    headers: [...withoutContentType(query.headers), ['Content-Type', 'application/json']],
    raw_body: JSON.stringify(packet),
  };
}

function readDealerDraft<T extends NativeOptions, R extends DealerQueryResult>(
  query: T,
  url: string,
  run: DealerStepRunner<T, R>
) {
  return run({
    ...query,
    method: 'get',
    url,
    url_params: [],
    url_parameters: [],
    body_toggle: false,
    raw_body: undefined,
    body: [],
    json_body: undefined,
  });
}

const nomineeProof = (session: NomineeSession) => ({ token: session.token, referral_token: session.referral });

async function resolveNomineeReceipt<T extends NativeOptions, R extends DealerQueryResult>(
  query: T,
  run: DealerStepRunner<T, R>,
  session: NomineeSession,
  unavailable: () => Error
): Promise<NomineeReceipt> {
  if (query.method !== 'post') throw unavailable();
  const view = await run(
    jsonStepOptions(query, savedNomineeResolve, { input: { ...nomineeProof(session), read_receipt: true } }),
    false,
    true
  );
  const receipt = view.data as NomineeReceipt | undefined;
  if (
    view.status !== 'ok' ||
    receipt?.status !== 'accepted' ||
    !uuid(receipt.id) ||
    !uuid(receipt.draft_id) ||
    typeof receipt.person_id !== 'string' ||
    !/^[1-9][0-9]{0,18}$/.test(receipt.person_id)
  )
    throw unavailable();
  return receipt;
}

async function runNomineeKyc<T extends NativeOptions, R extends DealerQueryResult>(
  operation: 'start' | 'sync' | 'selfie',
  query: T,
  run: DealerStepRunner<T, R>,
  session: NomineeSession,
  unavailable: () => Error
): Promise<R> {
  const receipt = await resolveNomineeReceipt(query, run, session, unavailable);
  const draftPath = dealerIntakePath + receipt.draft_id;
  const selfie = operation === 'selfie';
  const input = stepData(stepData(query.raw_body)?.input);
  if (
    parsedDraftId(query) !== receipt.draft_id ||
    (selfie ? input?.receipt_id !== receipt.id : input?.person_id !== receipt.person_id)
  )
    throw unavailable();
  const nodeId = receipt.documents_step_id;
  if (!validStepId(nodeId) || !Number.isSafeInteger(receipt.version) || (receipt.version as number) < 1)
    throw unavailable();
  const packet = {
    type: 'DOCUMENTS',
    kind: 'KYC',
    data: {
      ...nomineeProof(session),
      operation,
      nodeId,
      person_id: receipt.person_id,
      receipt_id: receipt.id,
      version: receipt.version,
      ...(selfie && { selfie: input?.selfie }),
    },
  };
  return run(jsonStepOptions(query, draftPath + '/steps/execute', packet), false, true);
}

async function runDealerNomineeStep<T extends NativeOptions, R extends DealerQueryResult>(
  savedOperation: 'issue_nominee' | 'nominee_invitations',
  query: T,
  run: DealerStepRunner<T, R>,
  unavailable: () => Error
) {
  const draftId = parsedDraftId(query);
  if (!draftId) throw unavailable();
  const draftPath = dealerIntakePath + draftId;
  const view = await readDealerDraft(query, draftPath, run);
  const draft = view.data as DealerDraft | null;
  if (view.status !== 'ok' || draft?.draft_id !== draftId) throw unavailable();
  if (draft.nominee_step !== true) throw unavailable();
  const nodeId = dealerNode(draft, 'documents');
  if (!nodeId || !Number.isSafeInteger(draft.version) || (draft.version as number) < 1) throw unavailable();
  const { action, email, id, slot_id, referral_token } = JSON.parse(query.raw_body as string).input;
  const step =
    savedOperation === 'issue_nominee'
      ? { operation: 'issue_nominee', slot_id }
      : action === 'STATUS'
        ? { operation: 'list_nominee_invitations', ...(email && { email }) }
        : { operation: 'revoke_nominee', id };
  return run(
    jsonStepOptions(query, draftPath + '/steps/execute', {
      type: 'DOCUMENTS',
      kind: 'CONSENT',
      data: {
        nodeId,
        version: draft.version,
        referral_token,
        ...step,
      },
    }),
    false,
    true
  );
}

function savedEvidenceKind(saved: NativeOptions) {
  if (saved.method !== 'post' || saved.url !== savedExecute) return;
  if (saved.raw_body === savedFinancialBody) return 'AA';
  if (saved.raw_body === savedFeeBody) return 'FEE';
}

function evidencePacket(saved: NativeOptions, query: NativeOptions, unavailable: () => Error) {
  const kind = savedEvidenceKind(saved);
  if (!kind) throw unavailable();
  const draftId = parsedDraftId(query);
  if (!draftId || !hasJsonBody(saved) || !hasJsonBody(query) || typeof query.raw_body !== 'string') throw unavailable();

  const packet = stepData(query.raw_body);
  const data = stepData(packet?.data);
  if (
    packet?.type !== 'DOCUMENTS' ||
    packet.kind !== kind ||
    Object.keys(packet).length !== 3 ||
    !packet.data ||
    typeof packet.data !== 'object' ||
    !data
  )
    throw unavailable();
  const { operation, ...input } = data;
  if (kind === 'FEE') {
    if ((operation !== 'checkout' && operation !== 'refresh') || Object.keys(input).length) throw unavailable();
    return { draftId, kind, operation, input };
  }
  if (typeof operation !== 'string' || !Object.prototype.hasOwnProperty.call(financialFields, operation))
    throw unavailable();
  const fields: ReadonlyArray<string> = financialFields[operation as keyof typeof financialFields];
  const { version, purpose, request_id, mobile, linked_account_ref, email, dob } = input;
  const write = operation === 'start' || operation === 'attach';
  if (
    Object.keys(input).some((key) => !fields.includes(key)) ||
    (write && (!Number.isSafeInteger(version) || (version as number) < 1)) ||
    ((write || purpose !== undefined) && purpose !== 'bank' && purpose !== 'gst') ||
    (operation === 'start'
      ? typeof request_id !== 'string' ||
        !/^[-A-Za-z0-9_]{1,100}$/.test(request_id) ||
        typeof mobile !== 'string' ||
        !mobile.trim()
      : !uuid(request_id)) ||
    (operation === 'attach' && (typeof linked_account_ref !== 'string' || !linked_account_ref.trim())) ||
    (email !== undefined && typeof email !== 'string') ||
    (dob !== undefined && typeof dob !== 'string')
  )
    throw unavailable();
  return { draftId, kind, operation, input };
}

async function runDealerJsonEvidenceStep<T extends NativeOptions, R extends DealerQueryResult>(
  plan: ReturnType<typeof evidencePacket>,
  query: T,
  run: DealerStepRunner<T, R>,
  referral: string,
  unavailable: () => Error
) {
  const draftPath = dealerIntakePath + plan.draftId;
  const view = await readDealerDraft(query, draftPath, run);
  const draft = view.data as DealerDraft | null;
  if (view.status !== 'ok' || draft?.draft_id !== plan.draftId) throw unavailable();
  if ((plan.kind === 'AA' ? draft.financial_aa_step : draft.capture_fee_step) !== true) throw unavailable();
  const nodeId = dealerNode(draft, 'documents');
  if (!nodeId || !Number.isSafeInteger(draft.version) || (draft.version as number) < 1) throw unavailable();
  return run(
    jsonStepOptions(query, draftPath + '/steps/execute', {
      type: 'DOCUMENTS',
      kind: plan.kind,
      data: {
        version: draft.version,
        ...plan.input,
        referral_token: referral,
        nodeId,
        operation: plan.operation,
      },
    }),
    false,
    true
  );
}

type EvidencePlan = { draftId: string; input: Record<string, unknown>; file: unknown };

function evidenceStepPlan(
  saved: NativeOptions,
  query: NativeOptions,
  sourceBody: unknown,
  unavailable: () => Error
): EvidencePlan | undefined {
  if (saved.method !== 'post' || saved.url !== savedExecute || query.method !== 'post') return;
  const path = query.url ?? '';
  const draftId = path.slice(dealerIntakePath.length, -stepExecuteSuffix.length);
  if (
    !uuid(draftId) ||
    path !== dealerIntakePath + draftId + stepExecuteSuffix ||
    !!saved.body_toggle !== !!query.body_toggle
  )
    return;

  const queryRows = Array.isArray(query.body) ? query.body : [];
  const sourceRows = Array.isArray(sourceBody) ? sourceBody : [];
  const raw = query.raw_body || query.json_body;
  // The multipart serializer takes object-valued raw bodies as field maps.
  const fields = query.body_toggle
    ? raw && typeof raw === 'object' && Object.getPrototypeOf(raw) === Object.prototype
      ? (raw as Record<string, unknown>)
      : undefined
    : Object.fromEntries([...queryRows, ...sourceRows]);
  if (!fields) return;
  if (fields.type !== 'DOCUMENTS' || fields.kind !== 'FILE') return;
  const input = stepData(fields.data);
  if (input?.operation !== 'upload') return;
  if (
    Object.keys(fields).filter((key) => key !== '').length !== 4 ||
    !fields.file ||
    Object.keys(input).some((key) => !['operation', 'nodeId', 'code', 'version', 'location'].includes(key))
  )
    throw unavailable();
  return { draftId, input, file: fields.file };
}

async function runDealerEvidenceStep<T extends NativeOptions, R extends DealerQueryResult>(
  plan: EvidencePlan,
  query: T,
  run: DealerStepRunner<T, R>,
  referral: string,
  unavailable: () => Error
) {
  const draftPath = dealerIntakePath + plan.draftId;
  const view = await readDealerDraft(query, draftPath, run);
  const draft = view.data as DealerDraft | null;
  if (view.status !== 'ok' || draft?.draft_id !== plan.draftId) throw unavailable();
  if (draft.capture_fee_step !== true) throw unavailable();
  const nodeId = dealerNode(draft, 'documents');
  if (!nodeId || !Number.isSafeInteger(draft.version) || (draft.version as number) < 1) throw unavailable();
  const destination = {
    ...query,
    method: 'post',
    url: draftPath + '/steps/execute',
    url_params: [],
    url_parameters: [],
    json_body: undefined,
  };
  const proof = { nodeId, operation: 'upload', referral_token: referral };
  return run(
    {
      ...destination,
      headers: [...withoutContentType(query.headers), ['content-type', 'multipart/form-data']],
      body_toggle: false,
      raw_body: undefined,
      body: [
        ['type', 'DOCUMENTS'],
        ['kind', 'FILE'],
        ['data', JSON.stringify({ ...plan.input, ...proof })],
        ['file', plan.file],
      ],
    },
    true,
    true
  );
}

/** Called after validating the saved query path and binding the authenticated actor. */
export async function runDealerSavedStep<T extends NativeOptions, R extends DealerQueryResult>(
  saved: NativeOptions,
  query: T,
  run: DealerStepRunner<T, R>,
  unavailable = () => new Error('Dealer onboarding step unavailable'),
  {
    evidenceReferral,
    evidenceSourceBody,
    nomineeSession,
  }: { evidenceReferral?: string; evidenceSourceBody?: unknown; nomineeSession?: NomineeSession } = {}
): Promise<R> {
  if (saved.method === 'post' && saved.url === savedNomineeResolve) {
    if (!nomineeSession || query.method !== 'post' || query.url !== savedNomineeResolve) throw unavailable();
    const proof = nomineeProof(nomineeSession);
    const resolved = await run(jsonStepOptions(query, savedNomineeResolve, { input: proof }), false, true);
    const draft = resolved.data as { draft_id?: string; documents_step_id?: string } | undefined;
    if (resolved.status !== 'ok' || !uuid(draft?.draft_id) || !validStepId(draft?.documents_step_id))
      throw unavailable();
    return run(
      jsonStepOptions(query, dealerIntakePath + draft.draft_id + '/steps/execute', {
        type: 'DOCUMENTS',
        kind: 'CONSENT',
        data: {
          ...proof,
          operation: 'claim_nominee',
          nodeId: draft.documents_step_id,
        },
      }),
      false,
      true
    );
  }
  if (saved.method === 'get' && saved.url === savedNomineeReceipt) {
    if (!nomineeSession) throw unavailable();
    const path = query.url ?? '';
    const receipt_id = path.slice(nomineeReceiptPath.length);
    if (query.method !== 'get' || !path.startsWith(nomineeReceiptPath) || !uuid(receipt_id)) throw unavailable();
    return run(
      jsonStepOptions(query, savedNomineeResolve, {
        input: {
          receipt_id,
          token: nomineeSession.token,
          referral_token: nomineeSession.referral,
        },
      }),
      false,
      true
    );
  }
  const savedOperation = savedDealerOperation(saved);
  if (
    savedOperation === 'nominee_kyc_start' ||
    savedOperation === 'nominee_kyc_sync' ||
    savedOperation === 'nominee_kyc_selfie'
  ) {
    if (!nomineeSession) throw unavailable();
    const operation =
      savedOperation === 'nominee_kyc_start' ? 'start' : savedOperation === 'nominee_kyc_sync' ? 'sync' : 'selfie';
    return runNomineeKyc(operation, query, run, nomineeSession, unavailable);
  }
  if (savedOperation === 'issue_nominee' || savedOperation === 'nominee_invitations')
    return runDealerNomineeStep(savedOperation, query, run, unavailable);
  const evidence = evidenceStepPlan(saved, query, evidenceSourceBody, unavailable);
  if (evidence) {
    if (!evidenceReferral) throw unavailable();
    return runDealerEvidenceStep(evidence, query, run, evidenceReferral, unavailable);
  }
  if (savedEvidenceKind(saved)) {
    const plan = evidencePacket(saved, query, unavailable);
    if (!evidenceReferral) throw unavailable();
    return runDealerJsonEvidenceStep(plan, query, run, evidenceReferral, unavailable);
  }
  if (!savedOperation) return run(query);
  const draftId = parsedDraftId(query);
  if (!draftId) throw unavailable();
  const draftPath = dealerIntakePath + draftId;

  const { action, ...input } = JSON.parse(query.raw_body as string).input;
  const execute = (type: string, kind: string, data: Record<string, unknown>) =>
    run(jsonStepOptions(query, draftPath + stepExecuteSuffix, { type: type.toUpperCase(), kind, data }), false, true);
  if (savedOperation === 'sign') {
    if (nomineeSession) {
      const receipt = await resolveNomineeReceipt(query, run, nomineeSession, unavailable);
      if (receipt.draft_id !== draftId) throw unavailable();
      const nodeId = receipt.agreement_step_id;
      if (
        receipt.agreement_prepared !== true ||
        !validStepId(nodeId) ||
        !Number.isSafeInteger(input.version) ||
        receipt.version !== input.version
      )
        throw unavailable();
      return run(
        jsonStepOptions(query, draftPath + '/steps/execute', {
          type: 'AGREEMENT',
          kind: 'DIGIO',
          data: {
            ...nomineeProof(nomineeSession),
            operation: 'sign',
            nodeId,
            version: input.version,
            receipt_id: receipt.id,
          },
        }),
        false,
        true
      );
    }
    const view = await readDealerDraft(query, draftPath, run);
    const draft = view.data as DealerDraft | undefined;
    const nodeId = draft?.draft_id === draftId ? dealerNode(draft, 'agreement') : undefined;
    if (view.status !== 'ok' || !nodeId) throw unavailable();
    return execute('agreement', 'DIGIO', { ...input, nodeId, operation: 'sign' });
  }

  const dossier = savedOperation === 'dossier';
  const ownerKyc = savedOperation.startsWith('owner_kyc_');
  const actions: Readonly<Record<string, readonly [string, string]>> = dossier ? dossierSteps : completionSteps;
  const saveDraft = savedOperation === 'save_draft';
  if (!ownerKyc && !saveDraft && !Object.prototype.hasOwnProperty.call(actions, action)) throw unavailable();
  const [type, operation] = ownerKyc
    ? ['details', savedOperation.slice('owner_kyc_'.length)]
    : saveDraft
      ? ['details', 'save_draft']
      : actions[action];
  const view = await readDealerDraft(query, draftPath, run);
  const draft = view.data as DealerDraft | null;
  if (view.status !== 'ok' || draft?.draft_id !== draftId) throw unavailable();
  if (ownerKyc && draft.owner_kyc?.person_id !== input.person_id) throw unavailable();
  const nodeFor = (stepType: string) => dealerNode(draft, stepType);
  const nodeId = nodeFor(type);
  if (!nodeId) throw unavailable();

  if (ownerKyc || saveDraft) return execute(type, ownerKyc ? 'KYC' : 'REFERRAL', { ...input, nodeId, operation });

  let result = await execute(
    type,
    'REFERRAL',
    operation === 'progress'
      ? { nodeId, operation, referral_token: input.referral_token }
      : { ...input, nodeId, operation }
  );

  if (!dossier && action === 'PREPARE') {
    const progress = result.data as { stage?: string; version?: number; nodeId?: string } | null;
    const nextType = ['details', 'documents'].find(
      (candidate) => progress?.nodeId && nodeFor(candidate) === progress.nodeId
    );
    if (
      result.status !== 'ok' ||
      progress?.stage !== 'evidence_ready' ||
      progress.version !== input.version ||
      !nextType
    )
      throw unavailable();
    result = await execute(nextType, 'REFERRAL', { ...input, nodeId: progress.nodeId, operation: 'prepare' });
  }
  if (dossier || result.status !== 'ok' || !result.data || typeof result.data !== 'object') return result;
  const data = { ...(result.data as Record<string, unknown>) };
  delete data.nodeId;
  return { ...result, data };
}

/** Strip caller-supplied identity for the public dealer source. */
export function dealerViewerHeaders(headers: [string, unknown][] = []): [string, unknown][] {
  if (!Array.isArray(headers)) return [];
  return headers.filter((row) => {
    if (!Array.isArray(row) || typeof row[0] !== 'string') return false;
    const name = row[0].trim().toLowerCase();
    return (
      !name.startsWith('x-gct-') &&
      !name.startsWith('x-forwarded-') &&
      !['authorization', 'cookie', 'forwarded', 'x-real-ip', 'x-user-id', 'x-org-id', 'x-organization-id'].includes(
        name
      )
    );
  });
}
