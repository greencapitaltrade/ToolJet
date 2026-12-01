import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dealerViewerActor, bindDealerReferral, dealerViewerHeaders, runDealerSavedStep, withoutContentType } from '../../../../src/modules/data-queries/dealer-viewer.ts';

const referral = `${'a'.repeat(50)}`;
const formHeaders = [['Content-Type', 'application/x-www-form-urlencoded'], ['X-GCT-Org-Id', '18']];
const effectiveHeaders = (options, useQueryContentType) =>
  Object.fromEntries([...(options.headers ?? []), ...(useQueryContentType ? withoutContentType(formHeaders) : formHeaders)]);
const actor = { userId: '42', organizationId: '18', referral, email: 'owner@example.com' };
const base = { method: 'post', url: '/v1/channel-partners/intakes/lookup', body_toggle: true, body: [], raw_body: JSON.stringify({ input: { pan: 'ABCDE1234F' } }) };
const draftId = '10000000-0000-4000-8000-000000000001';
const draftPath = '/v1/channel-partners/intakes/' + draftId;
const pinned = { draft_id: draftId, step_nodes: [
  { type: 'details', id: 'business_identity' },
  { type: 'documents', id: 'dealer_evidence' },
  { type: 'agreement', id: 'dealer_contract' },
  { type: 'review', id: 'dealer_review' },
] };
function operationQuery(operation, input, id = draftId) {
  const saved = { ...base, url: '/v1/channel-partners/intakes/{{parameters.draftId}}/steps/execute',
    raw_body: `{"operation":"${operation}","input":{{parameters.requestData}}}` };
  return [saved, { ...saved, url: '/v1/channel-partners/intakes/' + id + '/steps/execute',
    raw_body: JSON.stringify({ operation, input }) }];
}

const savedStep = (operation, input, who = actor) => {
  const [saved, parsed] = operationQuery(operation, input);
  return [saved, bindDealerReferral(saved, parsed, who)];
};

test('native dossier and completion queries use Destiny’s pinned step IDs and keep the saved response shape', async () => {
  for (const [suffix, input, type, operation, nodeId] of [
    ['dossier', { action: 'STATUS' }, 'DETAILS', 'dossier_status', 'business_identity'],
    ['dossier', { action: 'SAVE_OWN_DIN', version: 3, fields: { din: '12345678' } }, 'DOCUMENTS', 'save_own_din', 'dealer_evidence'],
    ['completion', { action: 'STATUS' }, 'AGREEMENT', 'progress', 'dealer_contract'],
    ['completion', { action: 'VERIFY_BANK', version: 3 }, 'AGREEMENT', 'verify_bank', 'dealer_contract'],
    ['completion', { action: 'FREEZE', version: 3 }, 'AGREEMENT', 'freeze', 'dealer_contract'],
    ['completion', { action: 'REFRESH', version: 3 }, 'AGREEMENT', 'refresh', 'dealer_contract'],
    ['completion', { action: 'SUBMIT', version: 3 }, 'REVIEW', 'submit', 'dealer_review'],
  ]) {
    const calls = [];
    const result = await runDealerSavedStep(...savedStep(suffix, input), async query => {
      calls.push(query);
      return { status: 'ok', data: query.method === 'get' ? pinned : { version: 4, ...(suffix === 'completion' && { nodeId }) } };
    });
    assert.deepEqual(calls.map(({ method, url }) => [method, url]), [
      ['get', draftPath], ['post', draftPath + '/steps/execute'],
    ]);
    assert.equal(calls[0].raw_body, undefined);
    const { action, ...fields } = input;
    assert.deepEqual(JSON.parse(calls[1].raw_body), {
      type, kind: 'REFERRAL', data: { nodeId, operation, ...fields, referral_token: referral },
    });
    assert.deepEqual(result, { status: 'ok', data: { version: 4 } });
  }
});

test('native PREPARE applies only the current preparation step returned by Destiny', async () => {
  const saved = savedStep('completion', { action: 'PREPARE', version: 3 });
  for (const [version, nodeId, success] of [[3, 'dealer_evidence', true], [4, 'dealer_evidence', false], [3, 'another_node', false]]) {
    const writes = [];
    const run = () => runDealerSavedStep(...saved, async query => {
      if (query.method === 'get') return { status: 'ok', data: pinned };
      writes.push(JSON.parse(query.raw_body));
      return { status: 'ok', data: { stage: 'evidence_ready', actions: ['PREPARE'], version, nodeId } };
    });
    if (!success) {
      await assert.rejects(run);
      assert.equal(writes.length, 1);
      continue;
    }
    await run();
    assert.equal(writes[0].data.operation, 'progress');
    assert.deepEqual(writes[1], {
      type: 'DOCUMENTS', kind: 'REFERRAL',
      data: { nodeId, operation: 'prepare', version: 3, referral_token: referral },
    });
  }
});

test('public roster saves use the pinned details step and retain literal input', async () => {
  const input = { version: 7, person: { id: 'person2', name: 'Park $$ Plaza', role: 'Director' } };
  const calls = [];
  await runDealerSavedStep(...savedStep('save_draft', input), async query => {
    calls.push(query);
    return { status: 'ok', data: query.method === 'get' ? pinned : {} };
  });
  assert.deepEqual(calls.map(({ method, url }) => [method, url]), [['get', draftPath], ['post', draftPath + '/steps/execute']]);
  assert.deepEqual(JSON.parse(calls[1].raw_body), {
    type: 'DETAILS', kind: 'REFERRAL', data: { ...input, nodeId: 'business_identity', operation: 'save_draft', referral_token: referral },
  });
  assert.throws(() => bindDealerReferral(...operationQuery('save_draft', { ...input, orgId: '42' }), actor));
  assert.throws(() => bindDealerReferral(...operationQuery('save_draft', { version: 7, dossier: {} }), actor));
  assert.throws(() => bindDealerReferral(...operationQuery('save_draft', input), { ...actor, personToken: 'n'.repeat(50) }));
});

test('owner signing loads the pinned agreement step before executing', async () => {
  const calls = [];
  const signed = { status: 'ok', data: { status: 'requested', url: 'https://sign.example.test/' } };
  assert.equal(await runDealerSavedStep(...savedStep('sign', { version: 3 }), async query => {
    calls.push(query);
    return query.method === 'get' ? { status: 'ok', data: pinned } : signed;
  }), signed);
  assert.deepEqual(calls.map(({ method, url }) => [method, url]), [['get', draftPath], ['post', draftPath + '/steps/execute']]);
  assert.deepEqual(JSON.parse(calls[1].raw_body), {
    type: 'AGREEMENT', kind: 'DIGIO', data: { operation: 'sign', nodeId: 'dealer_contract', version: 3, referral_token: referral },
  });
});

test('a missing, foreign, or ambiguous draft projection prevents native step execution', async () => {
  const saved = savedStep('dossier', { action: 'STATUS' });
  for (const data of [
    { draft_id: draftId },
    { ...pinned, draft_id: '10000000-0000-4000-8000-000000000002' },
    { ...pinned, step_nodes: [...pinned.step_nodes, { type: 'details', id: 'duplicate' }] },
  ]) {
    const calls = [];
    await assert.rejects(() => runDealerSavedStep(...saved, async query => {
      calls.push(query.method);
      return { status: 'ok', data };
    }));
    assert.deepEqual(calls, ['get']);
  }
});
test('binds the server referral to native lookup', () => {
  const result = bindDealerReferral(base, base, actor);
  assert.deepEqual(JSON.parse(result.raw_body), { input: { pan: 'ABCDE1234F', referral_token: referral } });
  assert.equal(result.body_toggle, true);
});
test('rejects forged input and alternate transport controls', () => {
  for (const change of [
    { raw_body: JSON.stringify({ input: { referral_token: 'forged' } }) },
    { raw_body: JSON.stringify({ input: { parent_id: 'forged' } }) },
    { raw_body: JSON.stringify({ input: { referralToken: 'forged' } }) },
    { raw_body: JSON.stringify({ input: { user_id: 'forged' } }) },
    { raw_body: JSON.stringify({ input: {}, extra: 1 }) },
    { raw_body: '{}' }, { raw_body: 'not json' }, { body_toggle: false },
    { body: [['input', 'forged']] }, { json_body: '{"input":{}}' },
  ]) assert.throws(() => bindDealerReferral(base, { ...base, ...change }, actor));
});
test('limits native dealer queries to configured intake operations', () => {
  const savedDraft = '/v1/channel-partners/intakes/{{parameters.draftId}}';
  const saved = { method: 'get', url: savedDraft };
  const parsed = { ...saved, url: draftPath };
  assert.equal(bindDealerReferral(saved, parsed, actor), parsed);
  for (const [method, url] of [
    ['put', savedDraft],
    ['post', '/v1/channel-partners/unrelated'],
    ['post', '/v1/channel-partners/financial-data'],
    ['get', '/v1/channel-partners/financial-data/{{parameters.requestId}}'],
    ['post', savedDraft + '/fee/checkout'],
    ['post', savedDraft + '/fee/refresh'],
    ['post', savedDraft + '/documents/{{parameters.code}}'],
    ['post', savedDraft + '/prepare'],
    ['post', savedDraft + '/request-review'],
    ['post', savedDraft + '/agreement/own-sign'],
    ['post', savedDraft + '/referral-dossier'],
    ['post', savedDraft + '/referral-completion'],
    ['post', savedDraft + '/people/{{parameters.personId}}/kyc/start'],
    ['post', savedDraft + '/person-consent-handoffs'],
    ['post', '/v1/channel-partners/named-person-consent-handoffs/claim'],

  ]) assert.throws(() => bindDealerReferral({ method, url }, { method, url }, actor), /Invalid dealer intake query/);
});
test('requires a valid stored referral with the verified actor', async () => {
  const config = JSON.stringify({ sourceId: 'source', appId: 'app', queryIds: ['query'], origin: 'https://dealer.example', organizationId: '18' });
  const binding = { sourceId: 'source', appId: 'app', appVersionId: 'version', currentVersionId: 'version', queryId: 'query', isPublic: true, origin: 'https://dealer.example', cookie: 'a'.repeat(43) };
  const verified = { ...actor, email: 'owner@example.com', emailVerified: true };
  assert.deepEqual(await dealerViewerActor(config, 's'.repeat(32), binding, async () => verified), actor);
  await assert.rejects(dealerViewerActor(config, 's'.repeat(32), binding, async () => ({ ...verified, referral: 'bad' })));
});

test('removes public viewer identity headers while retaining service headers', () => {
  assert.deepEqual(dealerViewerHeaders([['X-GCT-Phone', 'forged'], ['x-Gct-User-Id', 'forged'], ['Authorization', 'forged'], ['Cookie', 'forged'], ['X-Forwarded-For', 'forged'], ['api-secret', 'service']]), [['api-secret', 'service']]);
});

test('builds native start dossier from verified owner and referral', () => {
  for (const [pan, firmType, role] of [['AAAPA1234A', undefined, 'Proprietor'], ['AAACA1234A', undefined, 'Director'], ['AAAFA1234A', 'llp', 'Partner']]) {
    const start = { ...base, url: '/v1/channel-partners/intakes', raw_body: JSON.stringify({ input: { pan, businessName: 'Example', applicantName: 'Owner', ...(firmType && { firmType }) } }) };
    const { input } = JSON.parse(bindDealerReferral(start, start, actor).raw_body);
    assert.deepEqual(input, { referral_token: referral, dossier: { details: { pan, partner_name: 'Example', email: actor.email, ...(firmType && { firm_type: firmType }) }, people: [{ id: 'person1', user_id: actor.userId, name: 'Owner', role, kyc_contact: actor.email }] } });
  }
});
test('rejects forged authority, invalid entity and unexpected start fields', () => {
  const valid = { pan: 'AAAPA1234A', businessName: 'Example', applicantName: 'Owner' };
  const start = { ...base, url: '/v1/channel-partners/intakes' };
  for (const input of [
    { ...valid, user_id: '7' }, { ...valid, dossier: {} }, { ...valid, parent_id: '7' },
    { ...valid, firmType: 'llp' }, { ...valid, pan: 'AAAFA1234A' },
    { ...valid, pan: 'AAAFA1234A', firmType: 'other' }, { ...valid, pan: 'bad' },
    { ...valid, applicantName: '' },
  ]) assert.throws(() => bindDealerReferral(start, { ...start, raw_body: JSON.stringify({ input }) }, actor));
});

test('participant claim requires the configured query and server binds both tokens', async () => {
  const token = `${'b'.repeat(50)}`;
  const config = JSON.stringify({ sourceId: 'source', appId: 'app', queryIds: ['owner', 'claim'], participantClaimQueryId: 'claim', origin: 'https://dealer.example', organizationId: '18' });
  const binding = { sourceId: 'source', appId: 'app', appVersionId: 'version', currentVersionId: 'version', queryId: 'claim', isPublic: true, origin: 'https://dealer.example', cookie: 'a'.repeat(43) };
  const stored = { ...actor, emailVerified: true, personToken: token };
  const participant = await dealerViewerActor(config, 's'.repeat(32), binding, async () => stored);
  const other = await dealerViewerActor(config, 's'.repeat(32), { ...binding, queryId: 'owner' }, async () => stored);
  assert.throws(() => bindDealerReferral(base, base, other));
  const claim = { ...base, url: '/v1/channel-partners/person-consents/resolve', raw_body: '{"input":{}}' };
  const bound = bindDealerReferral(claim, claim, participant);
  assert.deepEqual(JSON.parse(bound.raw_body), { input: { referral_token: referral, token } });
  const calls = [];
  const run = async (query, omitSourceBody, queryContentType) => {
    calls.push(query);
    assert.equal(omitSourceBody, false);
    assert.equal(queryContentType, true);
    return query.url === claim.url
      ? { status: 'ok', data: { draft_id: draftId, documents_step_id: 'dealer_evidence' } }
      : { status: 'ok', data: { status: 'accepted' } };
  };
  await assert.rejects(runDealerSavedStep(claim, bound, run));
  assert.equal(calls.length, 0);
  assert.deepEqual(await runDealerSavedStep(claim, bound, run, undefined, { nomineeSession: { token, referral } }), { status: 'ok', data: { status: 'accepted' } });
  assert.deepEqual(calls.map(({ url }) => url), [claim.url, draftPath + '/steps/execute']);
  assert.deepEqual(JSON.parse(calls[1].raw_body), { type: 'DOCUMENTS', kind: 'CONSENT', data: {
    token, referral_token: referral, operation: 'claim_nominee', nodeId: 'dealer_evidence',
  } });
  assert.throws(() => bindDealerReferral(base, base, participant));
  const receipt = { ...base, method: 'get', url: '/v1/channel-partners/person-consents/{{parameters.consentId}}' };
  assert.throws(() => bindDealerReferral(receipt, receipt, participant));
  assert.throws(() => bindDealerReferral(claim, { ...claim, raw_body: '{"input":{"token":"forged"}}' }, participant));
});


test('owner issue binds only a named slot and held referral', () => {
  const bound = input => bindDealerReferral(...operationQuery('issue_nominee', input), actor);
  assert.deepEqual(JSON.parse(bound({ slot_id: 'person2' }).raw_body), { input: { slot_id: 'person2', referral_token: referral } });
  for (const input of [{ mobile: '123' }, { slot_id: 'p', referral_token: 'x' }, { slot_id: 1 }, { slot_id: '' }, { slot_id: 'p', extra: 1 }])
    assert.throws(() => bound(input));
});

test('participant permits only pinned native person contracts and strict selfie body', async () => {
  const token = `${'b'.repeat(50)}`;
  const config = JSON.stringify({ sourceId: 'source', appId: 'app', queryIds: ['claim', 'person'], participantClaimQueryId: 'claim', origin: 'https://dealer.example', organizationId: '18' });
  const binding = { sourceId: 'source', appId: 'app', appVersionId: 'version', currentVersionId: 'version', queryId: 'person', isPublic: true, origin: 'https://dealer.example', cookie: 'a'.repeat(43) };
  const participant = await dealerViewerActor(config, 's'.repeat(32), binding, async () => ({ ...actor, emailVerified: true, personToken: token }));
  const receipt = { ...base, method: 'get', url: '/v1/channel-partners/person-consents/{{parameters.consentId}}' };
  assert.equal(bindDealerReferral(receipt, receipt, participant), receipt);
  for (const operation of ['nominee_kyc_start', 'nominee_kyc_sync']) {
    const input = { person_id: '42' };
    assert.deepEqual(JSON.parse(bindDealerReferral(...operationQuery(operation, input), participant).raw_body),
      { input: { ...input, referral_token: referral } });
    assert.throws(() => bindDealerReferral(...operationQuery(operation, {}), participant));
  }
  const selfie = 'data:image/jpeg;base64,/9j/AP/Z';
  const receipt_id = draftId;
  assert.deepEqual(JSON.parse(bindDealerReferral(...operationQuery('nominee_kyc_selfie', { receipt_id, selfie }), participant).raw_body),
    { input: { receipt_id, selfie, referral_token: referral } });
  for (const input of [{ selfie, referral_token: 'forged' }, { selfie: 2 }, { selfie, extra: 1 },
    ...['/9j/AP/Z', 'data:image/jpeg;base64,/9j/AAAA', 'data:image/jpeg;base64,/9j/AP/Z=',
      'data:image/jpeg;base64,' + 'A'.repeat(128 * 1024 + 1)].map(selfie => ({ selfie }))])
    assert.throws(() => bindDealerReferral(...operationQuery('nominee_kyc_selfie', { receipt_id, ...input }), participant));
  for (const query of [{ ...base }, { ...base, method: 'get', url: '/v1/channel-partners/person-consents/{{parameters.other}}' }, { ...base, url: '/v1/channel-partners/person-consents/resolve' }]) assert.throws(() => bindDealerReferral(query, query, participant));
  await assert.rejects(dealerViewerActor(config, 's'.repeat(32), { ...binding, queryId: 'unlisted' }, async () => ({ ...actor, emailVerified: true, personToken: token })));
});

test('signing binds the held referral for owner and claimed participant with only version', () => {
  for (const who of [actor, { ...actor, personToken: 'b'.repeat(50), participantClaim: false }]) {
    assert.deepEqual(JSON.parse(bindDealerReferral(...operationQuery('sign', { version: 3 }), who).raw_body),
      { input: { version: 3, referral_token: referral } });
    for (const input of [{ version: 3, person_id: '7' }, { version: 3, referral_token: 'forged' }, { version: 0 }, { version: '3' }, {}])
      assert.throws(() => bindDealerReferral(...operationQuery('sign', input), who));
  }
  const participant = { ...actor, personToken: 'b'.repeat(50), participantClaim: false };
  const [saved, parsed] = operationQuery('sign', { version: 3 });
  assert.throws(() => bindDealerReferral({ ...saved, url: saved.url.replace('draftId', 'other') }, parsed, participant));
  assert.throws(() => bindDealerReferral(saved, { ...parsed, method: 'get' }, participant));
  assert.throws(() => bindDealerReferral(saved, operationQuery('completion', { version: 3 })[1], participant));
});

test('completion PREPARE requires a version and binds only the protected referral', () => {
  const bind = input => bindDealerReferral(...operationQuery('completion', input), actor);
  assert.deepEqual(JSON.parse(bind({ action: 'PREPARE', version: 3 }).raw_body), {
    input: { action: 'PREPARE', version: 3, referral_token: referral },
  });
  for (const input of [
    { action: 'PREPARE' }, { action: 'PREPARE', version: 0 }, { action: 'PREPARE', version: 1.5 },
    { action: 'PREPARE', version: 3, referral_token: 'forged' },
    { action: 'PREPARE', version: 3, user_id: '7' }, { action: 'PREPARE', version: 3, actor: '7' },
  ]) assert.throws(() => bind(input));
});

test('completion is owner-only and accepts the exact advertised action packet', () => {
  for (const input of [{ action: 'STATUS' }, ...['FREEZE', 'REFRESH', 'VERIFY_BANK', 'SUBMIT'].map(action => ({ action, version: 3 }))]) {
    const query = operationQuery('completion', input);
    assert.deepEqual(JSON.parse(bindDealerReferral(...query, actor).raw_body), { input: { ...input, referral_token: referral } });
    assert.throws(() => bindDealerReferral(...query, { ...actor, personToken: 'b'.repeat(50), participantClaim: false }));
  }
  for (const input of [{ action: 'STATUS', version: 3 }, { action: 'FREEZE' }, { action: 'FREEZE', version: 0 }, { action: 'FREEZE', version: 3, actor: '7' }, { action: 'OTHER', version: 3 }])
    assert.throws(() => bindDealerReferral(...operationQuery('completion', input), actor));
});

test('owner KYC uses only the pinned shared step and sends JSON', async () => {
  const personId = '9007199254740993';
  for (const operation of ['start', 'sync', 'selfie']) {
    const input = { person_id: personId, version: 3, ...(operation === 'selfie' ? { selfie: 'data:image/jpeg;base64,/9j/AP/Z' } : {}) };
    const [saved, parsed] = operationQuery('owner_kyc_' + operation, input);
    const query = bindDealerReferral(saved, parsed, actor);
    const calls = [];
    const view = { ...pinned, owner_kyc: { person_id: personId } };
    const run = (draft) => async (request, omitSourceBody, useQueryContentType) => {
      calls.push({ request, omitSourceBody, useQueryContentType });
      return { status: 'ok', data: request.method === 'get' ? draft : { id: 'provider-request' } };
    };
    assert.deepEqual(await runDealerSavedStep(saved, query, run(view)), {
      status: 'ok', data: { id: 'provider-request' },
    });
    assert.deepEqual(calls.map(({ request: { method, url } }) => [method, url]), [
      ['get', draftPath], ['post', draftPath + '/steps/execute'],
    ]);
    const write = calls[1];
    assert.equal(write.omitSourceBody, false);
    assert.equal(write.useQueryContentType, true);
    assert.equal(effectiveHeaders(write.request, write.useQueryContentType)['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(write.request.raw_body), {
      type: 'DETAILS', kind: 'KYC',
      data: { ...input, person_id: personId, referral_token: referral, nodeId: 'business_identity', operation },
    });

    calls.length = 0;
    await assert.rejects(runDealerSavedStep(saved, query, run({ ...view, step_nodes: [] })));
    assert.equal(calls.length, 1);
    calls.length = 0;
    await assert.rejects(runDealerSavedStep(saved, query, run({ ...view, owner_kyc: { person_id: '1' } })));
    assert.equal(calls.length, 1);
    await assert.rejects(runDealerSavedStep(saved, { ...query, url: query.url.replace('/steps/execute', '/steps/invalid') }, run(view)));
    assert.equal(calls.length, 1);
  }
});

test('owner KYC injects held referral only into versioned owner packets', () => {
  const participant = { ...actor, personToken: 'b'.repeat(50), participantClaim: false };
  for (const action of ['start', 'sync', 'selfie']) {
    const operation = 'owner_kyc_' + action;
    const input = { person_id: '42', version: 3, ...(action === 'selfie' ? { selfie: 'data:image/jpeg;base64,/9j/AP/Z' } : {}) };
    const query = operationQuery(operation, input);
    assert.deepEqual(JSON.parse(bindDealerReferral(...query, actor).raw_body), { input: { ...input, referral_token: referral } });
    assert.throws(() => bindDealerReferral(...query, participant));
    for (const bad of [{ ...input, person_id: 42 }, { ...input, referral_token: 'x' }, { ...input, version: 0 }, { ...input, extra: 1 }, ...(action === 'selfie' ? [{ ...input, selfie: '/9j/AP/Z' }] : [])])
      assert.throws(() => bindDealerReferral(...operationQuery(operation, bad), actor));
  }
  assert.throws(() => bindDealerReferral(...operationQuery('nominee_kyc_start', { person_id: '42' }), actor));
  assert.throws(() => bindDealerReferral(...operationQuery('nominee_kyc_start', { person_id: '42', version: 3 }), participant));
  assert.throws(() => bindDealerReferral(...operationQuery('nominee_kyc_selfie', { receipt_id: draftId, selfie: 'x' }), actor));
  const receipt = { ...base, method: 'get', url: '/v1/channel-partners/person-consents/{{parameters.consentId}}' };
  assert.throws(() => bindDealerReferral(receipt, receipt, actor));
});

test('owner dossier binds only exact action envelopes and rejects participant and forged fields', () => {
  const participant = { ...actor, personToken: 'b'.repeat(50), participantClaim: false };
  for (const input of [{ action: 'STATUS' }, { action: 'SAVE_HISTORY', version: 3, fields: { bank: { from: 'a', to: 'b' } } }, { action: 'SAVE_OWN_DIN', version: 3, fields: { din: '12345678' } }, { action: 'SAVE_EXECUTION', version: 3, fields: Object.fromEntries(['legal_name', 'registered_address', 'additional_address', 'signatory_name', 'signatory_designation', 'bank_account_holder', 'bank_name', 'bank_account_number', 'confirm_account_number', 'bank_ifsc', 'approved_outlets'].map(key => [key, 'value'])) }]) {
    const [saved, parsed] = operationQuery('dossier', input);
    assert.deepEqual(JSON.parse(bindDealerReferral(saved, parsed, actor).raw_body), { input: { ...input, referral_token: referral } });
    assert.throws(() => bindDealerReferral(saved, parsed, participant));
  }
  for (const input of [{ action: 'STATUS', version: 3 }, { action: 'SAVE_HISTORY', version: 0, fields: {} }, { action: 'SAVE_HISTORY', version: 3 }, { action: 'SAVE_HISTORY', version: 3, fields: [] }, { action: 'SAVE_HISTORY', version: 3, fields: { actor: 'x' } }, { action: 'SAVE_HISTORY', version: 3, fields: { bank: { referral_token: 'x' } } }, { action: 'OTHER', version: 3, fields: {} }, { action: 'STATUS', actor: 'x' }])
    assert.throws(() => bindDealerReferral(...operationQuery('dossier', input), actor));
  const [saved, parsed] = operationQuery('dossier', { action: 'STATUS' });
  for (const invalid of [{ ...saved, method: 'get' }, { ...saved, url: saved.url.replace('draftId', 'other') }])
    assert.throws(() => bindDealerReferral(invalid, parsed, actor));
});

// Set both paths to mounted source files to verify the complete widget-to-Destiny wire contract.
test('director selfie wire packet passes the actual Destiny JPEG parser', { skip: !process.env.DESTINY_JPEG_MODULE || !process.env.DIRECTOR_WIDGET_MODULE }, async () => {
  const require = createRequire(import.meta.url);
  const { parseJpegDataUrl } = require(process.env.DESTINY_JPEG_MODULE);
  const { createDirector } = require(process.env.DIRECTOR_WIDGET_MODULE);
  const participant = { ...actor, personToken: 'b'.repeat(50), participantClaim: false };
  const receipt = { id: '12345678-1234-1234-1234-123456789abc', status: 'accepted', draft_id: 'abcdefab-1234-1234-1234-123456789abc', person_id: '702', version: 2, kyc: { status: 'pending' }, selfie_available: true };
  let wire;
  const widget = createDirector({ runQuery: async (name, params) => {
    if (name === 'dealerPersonSelfie') {
      wire = JSON.parse(bindDealerReferral(...operationQuery('nominee_kyc_selfie',
        JSON.parse(params.requestData), params.draftId), participant).raw_body);
    }
    return { status: 'ok', data: receipt };
  } }, []);
  await widget.selfie(receipt, '/9j/AP/Z');
  assert.equal(wire.input.referral_token, referral);
  assert.equal(parseJpegDataUrl(wire.input.selfie), '/9j/AP/Z');
});

function savedEvidenceStep(kind, input) {
  const saved = { ...base, url: '/v1/channel-partners/intakes/{{parameters.draftId}}/steps/execute',
    raw_body: `{"type":"DOCUMENTS","kind":"${kind}","data":{{parameters.requestData}}}` };
  const parsed = { ...saved, url: draftPath + '/steps/execute',
    raw_body: JSON.stringify({ type: 'DOCUMENTS', kind, data: input }) };
  return [saved, parsed];
}

test('requires owner scope and a validated packet for protected financial steps', () => {
  const data = { operation: 'start', version: 2, purpose: 'bank', mobile: '9876543210', request_id: 'req-123' };
  const [saved, parsed] = savedEvidenceStep('AA', data);
  assert.equal(bindDealerReferral(saved, parsed, actor), parsed);
  assert.throws(() => bindDealerReferral(saved, parsed, { ...actor, personToken: 'p'.repeat(48) }));
  for (const input of [
    { ...data, version: '2' }, { ...data, purpose: 'other' }, { ...data, mobile: '' }, { ...data, request_id: '' },
    { ...data, draft_id: draftId }, { ...data, nodeId: 'injected' }, { ...data, referral_token: 'injected' },
    { ...data, operation: 'attached_data' }, { operation: 'get', request_id: 'wrong' },
    { operation: 'sync', request_id: draftId, version: 5 },
    { operation: 'attach', version: 2, request_id: draftId, purpose: 'gst', linked_account_ref: '' },
  ]) assert.throws(() => bindDealerReferral(...savedEvidenceStep('AA', input), actor));
  for (const change of [
    { url: draftPath + '/wrong/steps/execute' }, { body_toggle: false }, { json_body: {} },
    { body: [['kind', 'AA']] }, { raw_body: JSON.stringify({ type: 'DETAILS', kind: 'AA', data }) },
    { raw_body: JSON.stringify({ type: 'DOCUMENTS', kind: 'FEE', data }) },
  ]) assert.throws(() => bindDealerReferral(saved, { ...parsed, ...change }, actor));
});

test('routes the saved bank and GST requests through the pinned documents step', async () => {
  const requestId = '10000000-0000-4000-8000-000000000001';
  const plans = [
    ['start', { version: 3, purpose: 'bank', mobile: '9876543210', request_id: 'client-key' }],
    ['start', { version: 3, purpose: 'gst', mobile: '9876543210', request_id: 'gst-key' }],
    ['attach', { version: 3, purpose: 'gst', request_id: requestId, linked_account_ref: 'synthetic' }],
    ...['get', 'sync', 'data'].map(operation => [operation, { request_id: requestId }]),
  ];
  for (const [operation, input] of plans) {
    const [saved, parsed] = savedEvidenceStep('AA', { ...input, operation });
    const query = bindDealerReferral(saved, { ...parsed, headers: [['content-type', 'text/plain']] }, actor);
    const calls = [];
    const headers = [];
    const run = async (options, _omitSourceBody, useQueryContentType) => {
      calls.push(options);
      headers.push(effectiveHeaders(options, useQueryContentType));
      if (options.url === draftPath) return { status: 'ok', data: { ...pinned, version: 3, financial_aa_step: true } };
      return { status: 'ok', data: { operation } };
    };
    const response = await runDealerSavedStep(saved, query, run, undefined, { evidenceReferral: referral });
    assert.deepEqual(response, { status: 'ok', data: { operation } });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, 'get');
    assert.equal(calls[1].method, 'post');
    assert.deepEqual(calls[1].url_params, []);
    assert.equal(calls[1].url, draftPath + '/steps/execute');
    assert.deepEqual(headers[1], { 'Content-Type': 'application/json', 'X-GCT-Org-Id': '18' });
    assert.deepEqual(JSON.parse(calls[1].raw_body), { type: 'DOCUMENTS', kind: 'AA', data: { version: 3, ...input, referral_token: referral, nodeId: 'dealer_evidence', operation } });

    calls.length = 0;
    await assert.rejects(runDealerSavedStep(saved, query, run));
    assert.equal(calls.length, 0);
    await assert.rejects(runDealerSavedStep(saved, query, async (options) => {
      calls.push(options);
      return { status: 'ok', data: { ...pinned, version: 3 } };
    }, undefined, { evidenceReferral: referral }));
    assert.equal(calls.length, 1);

    calls.length = 0;
    await assert.rejects(runDealerSavedStep(saved, query, async (options) => {
      calls.push(options);
      return { status: 'ok', data: { ...pinned, version: 3, financial_aa_step: true, step_nodes: [...pinned.step_nodes, { type: 'documents', id: 'duplicate' }] } };
    }, undefined, { evidenceReferral: referral }), /Dealer onboarding step unavailable/);
    assert.equal(calls.length, 1);
  }
});

test('rejects caller AA packets on the generic execute query before execution', async () => {
  const saved = { ...base, url: '/v1/channel-partners/intakes/{{parameters.draftId}}/steps/execute' };
  const packet = { type: 'DOCUMENTS', kind: 'AA', data: { version: 3, operation: 'start' } };
  const parsed = { ...saved, url: draftPath + '/steps/execute', body: [], raw_body: undefined };
  for (const transport of [
    { raw_body: JSON.stringify(packet) },
    { json_body: packet },
    { raw_body: [] },
    { json_body: [] },
    { body_toggle: false, body: [['type', 'DOCUMENTS'], ['kind', 'AA'], ['data', JSON.stringify(packet.data)]] },
    { body_toggle: false, body: [[{}, 'FILE']] },
  ]) {
    assert.throws(() => bindDealerReferral(saved, { ...parsed, ...transport }, actor), /Invalid dealer step/);
  }
});

test('binds protected multipart capture and fee requests to the pinned documents node', async () => {
  const file = { base64Data: 'c3ludGhldGlj', name: 'fixture.pdf', type: 'application/pdf' };
  const savedCapture = { method: 'post', url: '/v1/channel-partners/intakes/{{parameters.draftId}}/steps/execute', body_toggle: false };
  const captureInput = { nodeId: 'ui_document', operation: 'upload', code: 'proprietorship_proof', version: 3 };
  const parsedCapture = { ...savedCapture, url: draftPath + '/steps/execute', body: [['type', 'DOCUMENTS'], ['kind', 'FILE'], ['data', JSON.stringify(captureInput)], ['file', file]] };
  for (const [saved, parsed, operation] of [
    [savedCapture, parsedCapture, 'upload'],
    [...savedEvidenceStep('FEE', { operation: 'checkout' }), 'checkout'],
    [...savedEvidenceStep('FEE', { operation: 'refresh' }), 'refresh'],
  ]) {
    const query = bindDealerReferral(saved, parsed, actor);
    const calls = [];
    const headers = [];
    const run = async (options, _omitSourceBody, useQueryContentType) => {
      calls.push(options);
      headers.push(effectiveHeaders(options, useQueryContentType));
      if (options.url === draftPath) return { status: 'ok', data: { ...pinned, version: 3, capture_fee_step: true } };
      return { status: 'ok', data: { operation } };
    };
    await runDealerSavedStep(saved, query, run, undefined, { evidenceReferral: referral });
    assert.deepEqual(calls.map(({ method, url }) => [method, url]), [['get', draftPath], ['post', draftPath + '/steps/execute']]);
    if (operation === 'upload') {
      assert.deepEqual(headers[1], { 'content-type': 'multipart/form-data', 'X-GCT-Org-Id': '18' });
      const body = Object.fromEntries(calls[1].body);
      assert.equal(body.file, file);
      assert.deepEqual(JSON.parse(body.data), { ...captureInput, nodeId: 'dealer_evidence', referral_token: referral });
      assert.equal(calls[1].body_toggle, false);
    } else {
      assert.deepEqual(headers[1], { 'Content-Type': 'application/json', 'X-GCT-Org-Id': '18' });
      assert.deepEqual(JSON.parse(calls[1].raw_body), { type: 'DOCUMENTS', kind: 'FEE', data: { nodeId: 'dealer_evidence', version: 3, operation, referral_token: referral } });
    }
    calls.length = 0;
    await assert.rejects(runDealerSavedStep(saved, query, run));
    assert.equal(calls.length, 0);
    await assert.rejects(runDealerSavedStep(saved, query, async options => {
      calls.push(options);
      return { status: 'ok', data: { ...pinned, version: 3 } };
    }, undefined, { evidenceReferral: referral }));
    assert.equal(calls.length, 1);
  }
  assert.throws(() => bindDealerReferral(savedCapture, { ...parsedCapture, body: parsedCapture.body.map(row => row[0] === 'data' ? ['data', JSON.stringify({ ...captureInput, referral_token: 'caller-value' })] : row) }, actor));
  assert.throws(() => bindDealerReferral(savedCapture, { ...parsedCapture, body_toggle: true, raw_body: JSON.stringify({ type: 'DOCUMENTS', kind: 'FEE', data: {} }) }, actor));
  for (const bodyField of ['raw_body', 'json_body']) {
    const savedRaw = { ...savedCapture, body_toggle: true };
    const rawUpload = { type: 'DOCUMENTS', kind: 'FILE', data: captureInput, file };
    const parsedRaw = { ...parsedCapture, body_toggle: true, [bodyField]: rawUpload };
    assert.throws(() => bindDealerReferral(savedRaw, { ...parsedRaw, [bodyField]: { ...rawUpload, data: { ...captureInput, referral_token: 'caller-value' } } }, actor));
    const trusted = bindDealerReferral(savedRaw, parsedRaw, actor);
    await runDealerSavedStep(savedRaw, trusted, async (query, omitSourceBody) => {
      if (query.method === 'get') return { status: 'ok', data: { ...pinned, version: 3, capture_fee_step: true } };
      assert.equal(omitSourceBody, true);
      assert.equal(JSON.parse(Object.fromEntries(query.body).data).referral_token, referral);
      return { status: 'ok' };
    }, undefined, { evidenceReferral: referral });
  }

  const source = { body: parsedCapture.body.slice(0, 2) };
  const withDefaults = bindDealerReferral(savedCapture, { ...parsedCapture, body: parsedCapture.body.slice(2) }, actor, source);
  const sourceModes = [];
  await runDealerSavedStep(savedCapture, withDefaults, async (query, omitSourceBody) => {
    sourceModes.push(omitSourceBody);
    if (query.method === 'get') return { status: 'ok', data: { ...pinned, version: 3, capture_fee_step: true } };
    const body = Object.fromEntries(query.body);
    assert.equal(body.file, file);
    assert.equal(JSON.parse(body.data).referral_token, referral);
    return { status: 'ok' };
  }, undefined, { evidenceReferral: referral, evidenceSourceBody: source.body });
  assert.deepEqual(sourceModes, [undefined, true]);
});
test('nominee issuance uses the held owner referral and the pinned documents step', async () => {
  const [saved, query] = savedStep('issue_nominee', { slot_id: 'person2' });
  const calls = [];
  const run = async (options) => {
    calls.push(options);
    if (options.method === 'get') return { status: 'ok', data: { ...pinned, version: 3, nominee_step: true } };
    return { status: 'ok' };
  };
  await runDealerSavedStep(saved, query, run);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, draftPath + '/steps/execute');
  assert.deepEqual(JSON.parse(calls[1].raw_body), { type: 'DOCUMENTS', kind: 'CONSENT', data: { nodeId: 'dealer_evidence', operation: 'issue_nominee', version: 3, slot_id: 'person2', referral_token: referral } });
  calls.length = 0;
  await assert.rejects(runDealerSavedStep(saved, query, async options => {
    calls.push(options);
    return { status: 'ok', data: { ...pinned, version: 3 } };
  }));
  assert.equal(calls.length, 1);
  const browser = { ...saved, url: draftPath + '/steps/execute', raw_body: '{"type":"DOCUMENTS","kind":"CONSENT","data":{}}' };
  assert.throws(() => bindDealerReferral(browser, browser, actor));
});

test('nominee receipt reads use only protected invitation and referral proof', async () => {
  const saved = { ...base, method: 'get', url: '/v1/channel-partners/person-consents/{{parameters.consentId}}' };
  const receipt_id = '12345678-1234-4234-8234-123456789abc';
  const personToken = 'n'.repeat(50);
  const parsed = { ...saved, url: '/v1/channel-partners/person-consents/' + receipt_id };
  const query = bindDealerReferral(saved, parsed, { ...actor, personToken });
  const calls = [];
  const sourceHeaders = [['Content-Type', 'application/x-www-form-urlencoded'], ['X-GCT-Org-Id', '18']];
  const run = async (options, omitSourceBody, useQueryContentType) => {
    const source = useQueryContentType ? withoutContentType(sourceHeaders) : sourceHeaders;
    calls.push({ options, omitSourceBody, headers: Object.fromEntries([...(options.headers ?? []), ...source]) });
    return { status: 'ok' };
  };
  await assert.rejects(runDealerSavedStep(saved, query, run));
  assert.equal(calls.length, 0);
  await runDealerSavedStep(saved, query, run, undefined, { nomineeSession: { token: personToken, referral } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.method, 'post');
  assert.equal(calls[0].options.url, '/v1/channel-partners/person-consents/resolve');
  assert.deepEqual(calls[0].headers, { 'Content-Type': 'application/json', 'X-GCT-Org-Id': '18' });
  assert.deepEqual(JSON.parse(calls[0].options.raw_body), { input: { receipt_id, token: personToken, referral_token: referral } });
  await assert.rejects(runDealerSavedStep(saved, { ...query, url: parsed.url + '/unexpected' }, run, undefined, { nomineeSession: { token: personToken, referral } }));
});

test('saved claimant KYC and selfie execute only the confirmed documents step', async () => {
  const receiptId = '12345678-1234-4234-8234-123456789abc';
  const personId = '2139';
  const personToken = 'n'.repeat(50);
  const session = { nomineeSession: { token: personToken, referral } };
  const bootstrap = '/v1/channel-partners/person-consents/resolve';
  const data = { id: receiptId, status: 'accepted', draft_id: draftId, person_id: personId,
    version: 4, documents_step_id: 'dealer_documents' };
  const selfie = 'data:image/jpeg;base64,/9j/AP/Z';
  for (const operation of ['start', 'sync', 'selfie']) {
    const selfieQuery = operation === 'selfie';
    const input = selfieQuery ? { receipt_id: receiptId, selfie } : { person_id: personId };
    const [saved, parsed] = operationQuery('nominee_kyc_' + operation, input);
    const query = bindDealerReferral(saved, parsed, { ...actor, personToken });
    const calls = [];
    const run = async (options, _omitBody, useQueryContentType) => {
      calls.push({ options, useQueryContentType });
      return { status: 'ok', data };
    };
    await assert.rejects(runDealerSavedStep(saved, query, run));
    assert.equal(calls.length, 0);
    await runDealerSavedStep(saved, query, run, undefined, session);
    assert.deepEqual(calls.map(x => x.options.url), [bootstrap, draftPath + '/steps/execute']);
    assert.ok(calls.every(x => x.useQueryContentType === true));
    assert.deepEqual(JSON.parse(calls[0].options.raw_body), { input: {
      token: personToken, referral_token: referral, read_receipt: true,
    } });
    assert.deepEqual(JSON.parse(calls[1].options.raw_body), { type: 'DOCUMENTS', kind: 'KYC', data: {
      person_id: personId, nodeId: 'dealer_documents', operation, version: 4, receipt_id: receiptId,
      token: personToken, referral_token: referral, ...(selfieQuery && { selfie }),
    } });
    const unpinned = [];
    await assert.rejects(runDealerSavedStep(saved, query, async options => {
      unpinned.push(options);
      return { status: 'ok', data: { ...data, documents_step_id: undefined, version: undefined } };
    }, undefined, session));
    assert.equal(unpinned.length, 1);
    const blocked = [];
    await assert.rejects(runDealerSavedStep(saved, query, async options => {
      blocked.push(options);
      return { status: 'ok', data: { ...data, id: draftId, person_id: '888', draft_id: receiptId } };
    }, undefined, session));
    assert.deepEqual(blocked.map(x => x.url), [bootstrap]);
  }
});

test('generic browser step execution cannot send owner or nominee KYC packets', () => {
  const saved = { ...base, url: '/v1/channel-partners/intakes/{{parameters.draftId}}/steps/execute' };
  const url = draftPath + '/steps/execute';
  for (const type of ['DETAILS', 'DOCUMENTS']) {
    const data = { operation: 'sync', referral_token: referral };
    const packet = { type, kind: 'KYC', data };
    assert.throws(() => bindDealerReferral(saved, {
      ...base, url, raw_body: JSON.stringify(packet),
    }, actor));
    assert.throws(() => bindDealerReferral(saved, {
      ...base, url, body_toggle: false, body: [['type', type]],
    }, actor, { body: [['kind', 'KYC'], ['data', JSON.stringify(data)]] }));
  }
});

test('saved claimant signing checks the prepared agreement and the viewer revision', async () => {
  const id = '12345678-1234-4234-8234-123456789abc';
  const personToken = 'n'.repeat(50);
  const bootstrap = '/v1/channel-partners/person-consents/resolve';
  const session = { nomineeSession: { token: personToken, referral } };
  const [saved, query] = savedStep('sign', { version: 7 }, { ...actor, personToken });
  const receipt = { id, status: 'accepted', draft_id: draftId, person_id: '200', version: 7,
    agreement_prepared: true, agreement_step_id: 'dealer_contract' };
  const calls = [];
  const relay = (data) => async (options, _omitBody, useQueryContentType) => {
    calls.push({ options, useQueryContentType });
    return { status: 'ok', data };
  };
  await runDealerSavedStep(saved, query, relay(receipt), undefined, session);
  assert.deepEqual(calls.map(x => x.options.url), [bootstrap, draftPath + '/steps/execute']);
  assert.equal(calls[1].useQueryContentType, true);
  assert.deepEqual(JSON.parse(calls[1].options.raw_body), { type: 'AGREEMENT', kind: 'DIGIO', data: {
    operation: 'sign', nodeId: 'dealer_contract', version: 7, receipt_id: id,
    token: personToken, referral_token: referral,
  } });
  for (const facts of [{ agreement_prepared: false }, { version: 8 }, { draft_id: id }, { agreement_step_id: 'constructor' }]) {
    calls.length = 0;
    await assert.rejects(runDealerSavedStep(saved, query, relay({ ...receipt, ...facts }), undefined, session));
    assert.deepEqual(calls.map(x => x.options.url), [bootstrap]);
  }
  calls.length = 0;
  await assert.rejects(runDealerSavedStep(saved, query, relay({ ...receipt, agreement_step_id: undefined }), undefined, session));
  assert.deepEqual(calls.map(x => x.options.url), [bootstrap]);
  const execute = { ...base, url: draftPath + '/steps/execute' };
  const proof = { operation: 'sign', token: 'candidate', receipt_id: id };
  assert.throws(() => bindDealerReferral(execute, { ...execute, raw_body: JSON.stringify({ type: 'AGREEMENT', kind: 'DIGIO', data: proof }) }, actor));
  assert.throws(() => bindDealerReferral(execute, { ...execute, body_toggle: false, body: [['type', 'AGREEMENT']] }, actor, {
    body: [['kind', 'DIGIO'], ['data', JSON.stringify(proof)]],
  }));
});

test('owner nominee invitation management resolves the pinned documents step and passes only scoped input', async () => {
  const id = '12345678-1234-4234-8234-123456789abc';
  for (const [input, operation] of [
    [{ action: 'STATUS' }, 'list_nominee_invitations'],
    [{ action: 'STATUS', email: 'someone@example.test' }, 'list_nominee_invitations'],
    [{ action: 'REVOKE', id }, 'revoke_nominee'],
  ]) {
    const [saved, query] = savedStep('nominee_invitations', input);
    const calls = [];
    await runDealerSavedStep(saved, query, async (options, omitSourceBody, useQueryContentType) => {
      calls.push(options);
      if (options.method === 'get') return { status: 'ok', data: { ...pinned, nominee_step: true, version: 3 } };
      assert.equal(useQueryContentType, true);
      return { status: 'ok' };
    });
    assert.deepEqual(calls.map(({ method, url }) => [method, url]), [['get', draftPath], ['post', draftPath + '/steps/execute']]);
    assert.deepEqual(JSON.parse(calls[1].raw_body), {
      type: 'DOCUMENTS',
      kind: 'CONSENT',
      data: { operation, nodeId: 'dealer_evidence', version: 3, referral_token: referral, ...(input.id && { id }), ...(input.email && { email: input.email }) },
    });
  }

  for (const input of [
    { action: 'STATUS', id },
    { action: 'STATUS', email: 'invalid' },
    { action: 'STATUS', email: 'someone@example.test', id },
    { action: 'REVOKE', id, email: 'someone@example.test' },
    { action: 'REVOKE' },
    { action: 'REVOKE', id: 'invalid' },
    { action: 'REVOKE', id, referral_token: 'browser-proof' },
    { action: 'REVOKE', id, nodeId: 'foreign-step' },
    { action: 'REVOKE', id, version: 4 },
  ]) assert.throws(() => savedStep('nominee_invitations', input));
  assert.throws(() => savedStep('nominee_invitations', { action: 'STATUS' }, { ...actor, personToken: 'n'.repeat(50) }));

  const [saved, query] = savedStep('nominee_invitations', { action: 'REVOKE', id });
  for (const readback of [
    { ...pinned, version: 3 },
    { ...pinned, draft_id: id, nominee_step: true, version: 3 },
    { ...pinned, step_nodes: [], nominee_step: true, version: 3 },
  ]) {
    let calls = 0;
    await assert.rejects(runDealerSavedStep(saved, query, async options => {
      assert.equal(options.method, 'get');
      calls++;
      return { status: 'ok', data: readback };
    }));
    assert.equal(calls, 1);
  }
});
