import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dealerViewerActor, dealerViewerConfig, bindDealerReferral, dealerViewerHeaders, runDealerSavedStep, withoutContentType } from '../../../../src/modules/data-queries/dealer-viewer.ts';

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
const savedStep = (suffix, input, who = actor) => {
  const saved = { ...base, url: '/v1/channel-partners/intakes/{{parameters.draftId}}/' + suffix };
  const parsed = { ...saved, url: draftPath + '/' + suffix, raw_body: JSON.stringify({ input }) };
  return [saved, bindDealerReferral(saved, parsed, who)];
};

test('native dossier and completion queries use Destiny’s pinned step IDs and keep the saved response shape', async () => {
  for (const [suffix, input, type, operation, nodeId] of [
    ['referral-dossier', { action: 'STATUS' }, 'DETAILS', 'dossier_status', 'business_identity'],
    ['referral-dossier', { action: 'SAVE_OWN_DIN', version: 3, fields: { din: '12345678' } }, 'DOCUMENTS', 'save_own_din', 'dealer_evidence'],
    ['referral-completion', { action: 'STATUS' }, 'AGREEMENT', 'progress', 'dealer_contract'],
    ['referral-completion', { action: 'VERIFY_BANK', version: 3 }, 'AGREEMENT', 'verify_bank', 'dealer_contract'],
    ['referral-completion', { action: 'FREEZE', version: 3 }, 'AGREEMENT', 'freeze', 'dealer_contract'],
    ['referral-completion', { action: 'REFRESH', version: 3 }, 'AGREEMENT', 'refresh', 'dealer_contract'],
    ['referral-completion', { action: 'SUBMIT', version: 3 }, 'REVIEW', 'submit', 'dealer_review'],
  ]) {
    const calls = [];
    const result = await runDealerSavedStep(...savedStep(suffix, input), async query => {
      calls.push(query);
      return { status: 'ok', data: query.method === 'get' ? pinned : { version: 4, ...(suffix === 'referral-completion' && { nodeId }) } };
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
  const saved = savedStep('referral-completion', { action: 'PREPARE', version: 3 });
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

test('native participant signing resolves the agreement inside Destiny without reading the dossier', async () => {
  const participant = { ...actor, personToken: 'p'.repeat(48), participantClaim: false };
  const calls = [];
  const signed = { status: 'ok', data: { status: 'requested', url: 'https://sign.example.test/' } };
  assert.equal(await runDealerSavedStep(...savedStep('agreement/own-sign', { version: 3 }, participant), async query => {
    calls.push(query);
    return signed;
  }), signed);
  assert.deepEqual(calls.map(({ method, url }) => [method, url]), [['post', draftPath + '/steps/execute']]);
  assert.deepEqual(JSON.parse(calls[0].raw_body), {
    type: 'AGREEMENT', kind: 'DIGIO', data: { operation: 'sign', version: 3, referral_token: referral },
  });
});

test('a missing, foreign, or ambiguous draft projection prevents native step execution', async () => {
  const saved = savedStep('referral-dossier', { action: 'STATUS' });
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
test('does not rewrite other routes', () => {
  const other = { ...base, url: '/v1/channel-partners/unrelated' };
  assert.equal(bindDealerReferral(other, other, actor), other);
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
  const claim = { ...base, url: '/v1/channel-partners/named-person-consent-handoffs/claim', raw_body: '{"input":{}}' };
  assert.deepEqual(JSON.parse(bindDealerReferral(claim, claim, participant).raw_body), { input: { referral_token: referral, token } });
  assert.throws(() => bindDealerReferral(base, base, participant));
  const receipt = { ...base, method: 'get', url: '/v1/channel-partners/person-consents/{{parameters.consentId}}' };
  assert.throws(() => bindDealerReferral(receipt, receipt, participant));
  assert.throws(() => bindDealerReferral(claim, { ...claim, raw_body: '{"input":{"token":"forged"}}' }, participant));
});


test('owner issue binds only a named slot and held referral', () => {
  const issue = { ...base, url: '/v1/channel-partners/intakes/{{parameters.draftId}}/person-consent-handoffs', raw_body: '{"input":{"slot_id":"person2"}}' };
  assert.deepEqual(JSON.parse(bindDealerReferral(issue, issue, actor).raw_body), { input: { slot_id: 'person2', referral_token: referral } });
  for (const input of [{ mobile: '123' }, { slot_id: 'p', referral_token: 'x' }, { slot_id: 1 }, { slot_id: '' }, { slot_id: 'p', extra: 1 }])
    assert.throws(() => bindDealerReferral(issue, { ...issue, raw_body: JSON.stringify({ input }) }, actor));
});

test('participant permits only pinned native person contracts and strict selfie body', async () => {
  const token = `${'b'.repeat(50)}`;
  const config = JSON.stringify({ sourceId: 'source', appId: 'app', queryIds: ['claim', 'person'], participantClaimQueryId: 'claim', origin: 'https://dealer.example', organizationId: '18' });
  const binding = { sourceId: 'source', appId: 'app', appVersionId: 'version', currentVersionId: 'version', queryId: 'person', isPublic: true, origin: 'https://dealer.example', cookie: 'a'.repeat(43) };
  const participant = await dealerViewerActor(config, 's'.repeat(32), binding, async () => ({ ...actor, emailVerified: true, personToken: token }));
  for (const [method, url] of [['get', '/v1/channel-partners/person-consents/{{parameters.consentId}}'], ['post', '/v1/channel-partners/intakes/{{parameters.draftId}}/people/{{parameters.personId}}/kyc/start'], ['post', '/v1/channel-partners/intakes/{{parameters.draftId}}/people/{{parameters.personId}}/kyc/sync']]) {
    const query = { ...base, method, url, ...(method === 'post' ? { raw_body: '{"input":{}}' } : {}) };
    assert.equal(bindDealerReferral(query, query, participant), query);
  }
  const selfie = { ...base, url: '/v1/channel-partners/person-consents/{{parameters.consentId}}/selfie', raw_body: '{"input":{"selfie":"data:image/jpeg;base64,/9j/AP/Z"}}' };
  assert.deepEqual(JSON.parse(bindDealerReferral(selfie, selfie, participant).raw_body), { input: { selfie: 'data:image/jpeg;base64,/9j/AP/Z', referral_token: referral } });
  for (const input of [{ selfie: 'x', referral_token: 'forged' }, { selfie: 2 }, { selfie: 'x', extra: 1 }, ...['/9j/AP/Z', 'data:image/jpeg;base64,/9j/AAAA', 'data:image/jpeg;base64,/9j/AP/Z=', 'data:image/jpeg;base64,' + 'A'.repeat(128 * 1024 + 1)].map(selfie => ({ selfie }))]) assert.throws(() => bindDealerReferral(selfie, { ...selfie, raw_body: JSON.stringify({ input }) }, participant));
  for (const query of [{ ...base }, { ...base, method: 'get', url: '/v1/channel-partners/person-consents/{{parameters.other}}' }, { ...base, url: '/v1/channel-partners/named-person-consent-handoffs/claim' }]) assert.throws(() => bindDealerReferral(query, query, participant));
  await assert.rejects(dealerViewerActor(config, 's'.repeat(32), { ...binding, queryId: 'unlisted' }, async () => ({ ...actor, emailVerified: true, personToken: token })));
});

test('signing binds the held referral for owner and claimed participant with only version', () => {
  const sign = { ...base, url: '/v1/channel-partners/intakes/{{parameters.draftId}}/agreement/own-sign', raw_body: '{"input":{"version":3}}' };
  for (const who of [actor, { ...actor, personToken: 'b'.repeat(50), participantClaim: false }]) {
    assert.deepEqual(JSON.parse(bindDealerReferral(sign, sign, who).raw_body), { input: { version: 3, referral_token: referral } });
    for (const input of [{ version: 3, person_id: '7' }, { version: 3, referral_token: 'forged' }, { version: 0 }, { version: '3' }, {}])
      assert.throws(() => bindDealerReferral(sign, { ...sign, raw_body: JSON.stringify({ input }) }, who));
  }
  const participant = { ...actor, personToken: 'b'.repeat(50), participantClaim: false };
  for (const query of [{ ...sign, method: 'get' }, { ...sign, url: sign.url.replace('own-sign', 'sign') }, { ...sign, url: sign.url.replace('draftId', 'other') }]) assert.throws(() => bindDealerReferral(query, query, participant));
});

test('completion PREPARE requires a version and binds only the protected referral', () => {
  const completion = { ...base, url: '/v1/channel-partners/intakes/{{parameters.draftId}}/referral-completion' };
  const bind = input => bindDealerReferral(completion, { ...completion, raw_body: JSON.stringify({ input }) }, actor);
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
  const completion = { ...base, url: '/v1/channel-partners/intakes/{{parameters.draftId}}/referral-completion' };
  for (const input of [{ action: 'STATUS' }, ...['FREEZE', 'REFRESH', 'VERIFY_BANK', 'SUBMIT'].map(action => ({ action, version: 3 }))]) {
    const query = { ...completion, raw_body: JSON.stringify({ input }) };
    assert.deepEqual(JSON.parse(bindDealerReferral(query, query, actor).raw_body), { input: { ...input, referral_token: referral } });
    assert.throws(() => bindDealerReferral(query, query, { ...actor, personToken: 'b'.repeat(50), participantClaim: false }));
  }
  for (const input of [{ action: 'STATUS', version: 3 }, { action: 'FREEZE' }, { action: 'FREEZE', version: 0 }, { action: 'FREEZE', version: 3, actor: '7' }, { action: 'OTHER', version: 3 }])
    assert.throws(() => bindDealerReferral(completion, { ...completion, raw_body: JSON.stringify({ input }) }, actor));
});

test('owner KYC uses the pinned shared step while an older Destiny reader keeps its route', async () => {
  const personId = '9007199254740993';
  for (const operation of ['start', 'sync', 'selfie']) {
    const saved = { ...base, url: '/v1/channel-partners/intakes/{{parameters.draftId}}/people/{{parameters.personId}}/kyc/' + operation,
      raw_body: '{{parameters.requestBody}}' };
    const input = { version: 3, ...(operation === 'selfie' ? { selfie: 'data:image/jpeg;base64,/9j/AP/Z' } : {}) };
    const parsed = { ...saved, url: draftPath + '/people/' + personId + '/kyc/' + operation, raw_body: JSON.stringify({ input }) };
    const query = bindDealerReferral(saved, parsed, actor);
    const calls = [];
    const run = async (request, draft) => {
      calls.push(request);
      return { status: 'ok', data: request.method === 'get' ? draft : { id: 'provider-request' } };
    };
    const supported = { ...pinned, owner_kyc_step: true, owner_kyc: { person_id: personId } };
    const enabled = { ownerKycStepsEnabled: true };
    assert.deepEqual(await runDealerSavedStep(saved, query, request => run(request, supported), undefined, enabled), {
      status: 'ok', data: { id: 'provider-request' },
    });
    assert.deepEqual(calls.map(({ method, url }) => [method, url]), [
      ['get', draftPath], ['post', draftPath + '/steps/execute'],
    ]);
    assert.deepEqual(JSON.parse(calls[1].raw_body), {
      type: 'DETAILS', kind: 'KYC',
      data: { ...input, person_id: personId, referral_token: referral, nodeId: 'business_identity', operation },
    });

    calls.length = 0;
    await runDealerSavedStep(saved, query, request => run(request, { ...pinned, owner_kyc: supported.owner_kyc }), undefined, enabled);
    assert.equal(calls[1], query);
    calls.length = 0;
    await assert.rejects(runDealerSavedStep(saved, query, request =>
      run(request, { ...supported, owner_kyc: { person_id: '1' } }), undefined, enabled));
    assert.equal(calls.length, 1);
    await assert.rejects(runDealerSavedStep(saved, { ...query, url: query.url.replace('/kyc/' + operation, '/kyc/invalid') }, request =>
      run(request, supported), undefined, enabled));
    calls.length = 0;
    await runDealerSavedStep(saved, query, request => run(request, supported));
    assert.deepEqual(calls, [query]);
  }
});

test('owner KYC step rollout is opt-in administrator configuration', () => {
  const baseConfig = { origin: 'https://owner.example.test', organizationId: '18', appId: 'app', sourceId: 'destiny', queryIds: ['kyc'] };
  const parse = (ownerKycStepsEnabled) =>
    dealerViewerConfig(JSON.stringify({ ...baseConfig, ownerKycStepsEnabled }), 's'.repeat(32));
  assert.equal(parse(undefined).ownerKycStepsEnabled, undefined);
  assert.equal(parse(false).ownerKycStepsEnabled, undefined);
  assert.equal(parse(true).ownerKycStepsEnabled, true);
  assert.throws(() => parse('true'));
});

test('owner KYC injects held referral only into versioned owner packets', () => {
  const path = '/v1/channel-partners/intakes/{{parameters.draftId}}/people/{{parameters.personId}}/kyc/';
  const participant = { ...actor, personToken: 'b'.repeat(50), participantClaim: false };
  for (const action of ['start', 'sync', 'selfie']) {
    const saved = { ...base, url: path + action, raw_body: '{{parameters.requestBody}}' };
    const input = { version: 3, ...(action === 'selfie' ? { selfie: 'data:image/jpeg;base64,/9j/AP/Z' } : {}) };
    const parsed = { ...saved, raw_body: JSON.stringify({ input }) };
    assert.deepEqual(JSON.parse(bindDealerReferral(saved, parsed, actor).raw_body), { input: { ...input, referral_token: referral } });
    assert.throws(() => bindDealerReferral(saved, parsed, participant));
    for (const bad of [{ ...input, referral_token: 'x' }, { ...input, version: 0 }, { ...input, extra: 1 }, ...(action === 'selfie' ? [{ version: 3, selfie: '/9j/AP/Z' }] : [])])
      assert.throws(() => bindDealerReferral(saved, { ...parsed, raw_body: JSON.stringify({ input: bad }) }, actor));
  }
  const director = { ...base, url: path + 'start', raw_body: '{"input":{}}' };
  assert.throws(() => bindDealerReferral(director, director, actor));
  assert.throws(() => bindDealerReferral(director, { ...director, raw_body: '{"input":{"version":3}}' }, participant));
  const receipt = { ...base, url: '/v1/channel-partners/person-consents/{{parameters.consentId}}/selfie', raw_body: '{"input":{"selfie":"x"}}' };
  assert.throws(() => bindDealerReferral(receipt, receipt, actor));
  const receiptGet = { ...receipt, method: 'get', url: '/v1/channel-partners/person-consents/{{parameters.consentId}}' };
  assert.throws(() => bindDealerReferral(receiptGet, receiptGet, actor));
});

 test('owner dossier binds only exact action envelopes and rejects participant and forged fields', () => {
  const saved = { ...base, url: '/v1/channel-partners/intakes/{{parameters.draftId}}/referral-dossier', raw_body: '{{parameters.requestBody}}' };
  const participant = { ...actor, personToken: 'b'.repeat(50), participantClaim: false };
  for (const input of [{ action: 'STATUS' }, { action: 'SAVE_HISTORY', version: 3, fields: { bank: { from: 'a', to: 'b' } } }, { action: 'SAVE_OWN_DIN', version: 3, fields: { din: '12345678' } }, { action: 'SAVE_EXECUTION', version: 3, fields: Object.fromEntries(['legal_name', 'registered_address', 'additional_address', 'signatory_name', 'signatory_designation', 'bank_account_holder', 'bank_name', 'bank_account_number', 'confirm_account_number', 'bank_ifsc', 'approved_outlets'].map(key => [key, 'value'])) }]) {
    const parsed = { ...saved, raw_body: JSON.stringify({ input }) };
    assert.deepEqual(JSON.parse(bindDealerReferral(saved, parsed, actor).raw_body), { input: { ...input, referral_token: referral } });
    assert.throws(() => bindDealerReferral(saved, parsed, participant));
  }
  for (const input of [{ action: 'STATUS', version: 3 }, { action: 'SAVE_HISTORY', version: 0, fields: {} }, { action: 'SAVE_HISTORY', version: 3 }, { action: 'SAVE_HISTORY', version: 3, fields: [] }, { action: 'SAVE_HISTORY', version: 3, fields: { actor: 'x' } }, { action: 'SAVE_HISTORY', version: 3, fields: { bank: { referral_token: 'x' } } }, { action: 'OTHER', version: 3, fields: {} }, { action: 'STATUS', actor: 'x' }])
    assert.throws(() => bindDealerReferral(saved, { ...saved, raw_body: JSON.stringify({ input }) }, actor));
  for (const query of [{ ...saved, method: 'get' }, { ...saved, url: saved.url.replace('draftId', 'other') }, { ...saved, url: saved.url.replace('referral-dossier', 'Referral-dossier') }]) assert.throws(() => bindDealerReferral(query, query, participant));
});

// Set both paths to mounted source files to verify the complete widget-to-Destiny wire contract.
test('director selfie wire packet passes the actual Destiny JPEG parser', { skip: !process.env.DESTINY_JPEG_MODULE || !process.env.DIRECTOR_WIDGET_MODULE }, async () => {
  const require = createRequire(import.meta.url);
  const { parseJpegDataUrl } = require(process.env.DESTINY_JPEG_MODULE);
  const { createDirector } = require(process.env.DIRECTOR_WIDGET_MODULE);
  const participant = { ...actor, personToken: 'b'.repeat(50), participantClaim: false };
  const saved = { ...base, url: '/v1/channel-partners/person-consents/{{parameters.consentId}}/selfie', raw_body: '{{parameters.requestBody}}' };
  const receipt = { id: '12345678-1234-1234-1234-123456789abc', status: 'accepted', draft_id: 'abcdefab-1234-1234-1234-123456789abc', person_id: '702', version: 2, kyc: { status: 'pending' }, selfie_available: true };
  let wire;
  const widget = createDirector({ runQuery: async (name, params) => {
    if (name === 'dealerPersonSelfie') wire = JSON.parse(bindDealerReferral(saved, { ...saved, raw_body: params.requestBody }, participant).raw_body);
    return { status: 'ok', data: receipt };
  } }, []);
  await widget.selfie(receipt, '/9j/AP/Z');
  assert.equal(wire.input.referral_token, referral);
  assert.equal(parseJpegDataUrl(wire.input.selfie), '/9j/AP/Z');
});

test('requires scoped owner financial data requests', () => {
  const draft = 'abcdefab-1234-1234-1234-123456789abc';
  const input = { draft_id: draft, version: 2, purpose: 'bank', mobile: '9876543210', request_id: 'req-123' };
  const start = { method: 'post', url: '/v1/channel-partners/financial-data', body_toggle: true, body: [], raw_body: '{{parameters.requestBody}}', url_params: [] };
  const parsed = { ...start, raw_body: JSON.stringify({ input }) };
  assert.equal(bindDealerReferral(start, parsed, actor), parsed);
  for (const bad of [{ ...input, draft_id: '' }, { ...input, version: '2' }, { ...input, purpose: 'other' }, { ...input, mobile: '' }, { ...input, request_id: '' }])
    assert.throws(() => bindDealerReferral(start, { ...parsed, raw_body: JSON.stringify({ input: bad }) }, actor));
  for (const [method, suffix] of [['get', ''], ['post', '/sync'], ['post', '/data']]) {
    const saved = { method, url: '/v1/channel-partners/financial-data/{{parameters.requestId}}' + suffix, url_params: [['draft_id', '{{parameters.draftId}}']] };
    const query = { ...saved, url: '/v1/channel-partners/financial-data/req-123' + suffix, url_params: [['draft_id', draft]] };
    assert.equal(bindDealerReferral(saved, query, actor), query);
    assert.throws(() => bindDealerReferral(saved, query, actor, { url_parameters: [['draft_id', draft]] }));
    assert.throws(() => bindDealerReferral(saved, query, { ...actor, personToken: 'p'.repeat(48) }));
    for (const params of [[], [['draft_id', '']], [['draft_id', draft], ['draft_id', draft]]])
      assert.throws(() => bindDealerReferral(saved, { ...query, url_params: params }, actor));
  }
});

test('routes the saved bank and GST requests through the pinned documents step', async () => {
  const requestId = '10000000-0000-4000-8000-000000000001';
  const financialPath = '/v1/channel-partners/financial-data';
  const start = { method: 'post', url: financialPath, body_toggle: true, body: [], raw_body: '{{parameters.requestBody}}', url_params: [] };
  const startInput = { draft_id: draftId, version: 3, purpose: 'bank', mobile: '9876543210', request_id: 'client-key', pan: 'AAAAA1234A' };
  const attach = { ...start, url: '/v1/channel-partners/intakes/{{parameters.draftId}}/steps/execute' };
  const attachInput = { version: 3, purpose: 'gst', request_id: requestId, linked_account_ref: 'synthetic' };
  const plans = [
    [start, { ...start, raw_body: JSON.stringify({ input: startInput }) }, 'start', { version: 3, purpose: 'bank', mobile: '9876543210', request_id: 'client-key' }],
    [attach, { ...attach, url: draftPath + '/steps/execute', raw_body: JSON.stringify({ type: 'DOCUMENTS', kind: 'FILE', data: { ...attachInput, operation: 'attach_financial_data', nodeId: 'dealer_evidence' } }) }, 'attach', attachInput],
  ];
  for (const [method, suffix, operation] of [['get', '', 'get'], ['post', '/sync', 'sync'], ['post', '/data', 'data']]) {
    const saved = { method, url: financialPath + '/{{parameters.requestId}}' + suffix, url_params: [['draft_id', '{{parameters.draftId}}']] };
    plans.push([saved, { ...saved, url: financialPath + '/' + requestId + suffix, url_params: [['draft_id', draftId]] }, operation, { version: 3, request_id: requestId }]);
  }
  for (const [saved, parsed, operation, input] of plans) {
    const query = bindDealerReferral(saved, { ...parsed, headers: [['content-type', 'text/plain']] }, actor);
    const calls = [];
    const headers = [];
    const run = async (options, _omitSourceBody, useQueryContentType) => {
      calls.push(options);
      headers.push(effectiveHeaders(options, useQueryContentType));
      if (options.url === draftPath) return { status: 'ok', data: { ...pinned, version: 3, financial_aa_step: true } };
      return { status: 'ok', data: { operation } };
    };
    const response = await runDealerSavedStep(saved, query, run, undefined, { financialReferral: referral });
    assert.deepEqual(response, { status: 'ok', data: { operation } });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, 'get');
    assert.equal(calls[1].method, 'post');
    assert.deepEqual(calls[1].url_params, []);
    assert.equal(calls[1].url, draftPath + '/steps/execute');
    assert.deepEqual(headers[1], { 'Content-Type': 'application/json', 'X-GCT-Org-Id': '18' });
    assert.deepEqual(JSON.parse(calls[1].raw_body), { type: 'DOCUMENTS', kind: 'AA', data: { ...input, referral_token: referral, nodeId: 'dealer_evidence', operation } });

    calls.length = 0;
    await runDealerSavedStep(saved, query, run);
    assert.deepEqual(calls, [query]);
    calls.length = 0;
    await runDealerSavedStep(saved, query, async (options) => {
      calls.push(options);
      return { status: 'ok', data: { ...pinned, version: 3 } };
    }, undefined, { financialReferral: referral });
    assert.equal(calls.length, 2);
    assert.equal(calls[1], query);

    calls.length = 0;
    await assert.rejects(runDealerSavedStep(saved, query, async (options) => {
      calls.push(options);
      return { status: 'ok', data: { ...pinned, version: 3, financial_aa_step: true, step_nodes: [...pinned.step_nodes, { type: 'documents', id: 'duplicate' }] } };
    }, undefined, { financialReferral: referral }), /Dealer onboarding step unavailable/);
    assert.equal(calls.length, 1);
  }
});

test('financial step rollout is opt-in administrator configuration', () => {
  const config = { origin: 'https://dealer.example', organizationId: '18', sourceId: 'source', appId: 'app', queryIds: ['query'] };
  const parse = (options = {}) => dealerViewerConfig(JSON.stringify({ ...config, ...options }), 's'.repeat(32));
  assert.equal(parse().financialAaStepsEnabled, undefined);
  assert.equal(parse({ financialAaStepsEnabled: false }).financialAaStepsEnabled, undefined);
  assert.equal(parse({ financialAaStepsEnabled: true }).financialAaStepsEnabled, true);
  assert.throws(() => parse({ financialAaStepsEnabled: 'true' }), /Invalid dealer viewer configuration/);
});

test('rejects caller AA packets on the generic execute query before either rollout mode', async () => {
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
    assert.throws(() => bindDealerReferral(saved, { ...parsed, ...transport }, actor), /Invalid dealer financial step/);
  }
});

test('binds protected multipart capture and fee requests to the pinned documents node', async () => {
  const file = { base64Data: 'c3ludGhldGlj', name: 'fixture.pdf', type: 'application/pdf' };
  const savedCapture = { method: 'post', url: '/v1/channel-partners/intakes/{{parameters.draftId}}/steps/execute', body_toggle: false };
  const captureInput = { nodeId: 'ui_document', operation: 'upload', code: 'proprietorship_proof', version: 3 };
  const parsedCapture = { ...savedCapture, url: draftPath + '/steps/execute', body: [['type', 'DOCUMENTS'], ['kind', 'FILE'], ['data', JSON.stringify(captureInput)], ['file', file]] };
  const savedFee = { method: 'post', url: '/v1/channel-partners/intakes/{{parameters.draftId}}/fee/checkout', body: [] };
  for (const [saved, parsed, operation] of [
    [savedCapture, parsedCapture, 'upload'],
    [savedFee, { ...savedFee, url: draftPath + '/fee/checkout' }, 'checkout'],
    [{ ...savedFee, url: savedFee.url.replace('checkout', 'refresh') }, { ...savedFee, url: draftPath + '/fee/refresh' }, 'refresh'],
  ]) {
    const legacy = bindDealerReferral(saved, parsed, actor);
    const calls = [];
    const headers = [];
    const run = async (options, _omitSourceBody, useQueryContentType) => {
      calls.push(options);
      headers.push(effectiveHeaders(options, useQueryContentType));
      if (options.url === draftPath) return { status: 'ok', data: { ...pinned, version: 3, capture_fee_step: true } };
      return { status: 'ok', data: { operation } };
    };
    await runDealerSavedStep(saved, legacy, run, undefined, { evidenceReferral: referral });
    assert.deepEqual(calls.map(({ method, url }) => [method, url]), [['get', draftPath], ['post', draftPath + '/steps/execute']]);
    if (operation === 'upload') {
      const body = Object.fromEntries(calls[1].body);
      assert.equal(body.file, file);
      assert.deepEqual(JSON.parse(body.data), { ...captureInput, nodeId: 'dealer_evidence', referral_token: referral });
      assert.equal(calls[1].body_toggle, false);
    } else {
      assert.deepEqual(headers[1], { 'Content-Type': 'application/json', 'X-GCT-Org-Id': '18' });
      assert.deepEqual(JSON.parse(calls[1].raw_body), { type: 'DOCUMENTS', kind: 'FEE', data: { nodeId: 'dealer_evidence', version: 3, operation, referral_token: referral } });
    }
    calls.length = 0;
    await runDealerSavedStep(saved, legacy, run);
    assert.deepEqual(calls, [legacy]);

    calls.length = 0;
    await runDealerSavedStep(saved, legacy, async options => {
      calls.push(options);
      return { status: 'ok', data: { ...pinned, version: 3 } };
    }, undefined, { evidenceReferral: referral });
    assert.equal(calls.length, 2);
    assert.equal(calls[1], legacy);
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
  const saved = { ...base, url: '/v1/channel-partners/intakes/{{parameters.draftId}}/person-consent-handoffs', raw_body: '{"input":{"slot_id":"person2"}}' };
  const query = bindDealerReferral(saved, { ...saved, url: draftPath + '/person-consent-handoffs' }, actor);
  const calls = [];
  const run = async (options) => {
    calls.push(options);
    if (options.method === 'get') return { status: 'ok', data: { ...pinned, version: 3, nominee_step: true } };
    return { status: 'ok' };
  };
  await runDealerSavedStep(saved, query, run, undefined, { nomineeStepsEnabled: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, draftPath + '/steps/execute');
  assert.deepEqual(JSON.parse(calls[1].raw_body), { type: 'DOCUMENTS', kind: 'CONSENT', data: { nodeId: 'dealer_evidence', operation: 'issue_nominee', version: 3, slot_id: 'person2', referral_token: referral } });
  calls.length = 0;
  await runDealerSavedStep(saved, query, run);
  assert.deepEqual(calls, [query]);
  calls.length = 0;
  await runDealerSavedStep(saved, query, async options => {
    calls.push(options);
    return { status: 'ok', data: { ...pinned, version: 3 } };
  }, undefined, { nomineeStepsEnabled: true });
  assert.equal(calls[1], query);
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
  await runDealerSavedStep(saved, query, run);
  assert.equal(calls[0].options, query);
  assert.equal(calls[0].headers['Content-Type'], 'application/x-www-form-urlencoded');
  calls.length = 0;
  await runDealerSavedStep(saved, query, run, undefined, { nomineeSession: { token: personToken, referral } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.method, 'post');
  assert.equal(calls[0].options.url, '/v1/channel-partners/named-person-consent-handoffs/claim');
  assert.deepEqual(calls[0].headers, { 'Content-Type': 'application/json', 'X-GCT-Org-Id': '18' });
  assert.deepEqual(JSON.parse(calls[0].options.raw_body), { input: { receipt_id, token: personToken, referral_token: referral } });
  await assert.rejects(runDealerSavedStep(saved, { ...query, url: parsed.url + '/unexpected' }, run, undefined, { nomineeSession: { token: personToken, referral } }));
});

test('saved claimant KYC and selfie execute only the confirmed documents step', async () => {
  const receiptId = '12345678-1234-4234-8234-123456789abc';
  const personId = '2139';
  const personToken = 'n'.repeat(50);
  const session = { nomineeSession: { token: personToken, referral } };
  const bootstrap = '/v1/channel-partners/named-person-consent-handoffs/claim';
  const data = { id: receiptId, status: 'accepted', draft_id: draftId, person_id: personId,
    version: 4, documents_step_id: 'dealer_documents' };
  const selfie = 'data:image/jpeg;base64,/9j/AP/Z';
  for (const operation of ['start', 'sync', 'selfie']) {
    const selfieQuery = operation === 'selfie';
    const saved = { ...base, method: 'post',
      url: selfieQuery ? '/v1/channel-partners/person-consents/{{parameters.consentId}}/selfie' :
        `/v1/channel-partners/intakes/{{parameters.draftId}}/people/{{parameters.personId}}/kyc/${operation}`,
      raw_body: selfieQuery ? JSON.stringify({ input: { selfie } }) : '{"input":{}}' };
    const parsed = { ...saved, url: selfieQuery ? `/v1/channel-partners/person-consents/${receiptId}/selfie` :
      `${draftPath}/people/${personId}/kyc/${operation}` };
    const query = bindDealerReferral(saved, parsed, { ...actor, personToken });
    const calls = [];
    const run = async (options, _omitBody, useQueryContentType) => {
      calls.push({ options, useQueryContentType });
      return { status: 'ok', data };
    };
    await runDealerSavedStep(saved, query, run);
    assert.deepEqual(calls.map(x => x.options), [query]);
    calls.length = 0;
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
    const legacy = [];
    await runDealerSavedStep(saved, query, async options => {
      legacy.push(options);
      return { status: 'ok', data: { ...data, legacy: true } };
    }, undefined, session);
    assert.equal(legacy.length, 2);
    assert.equal(legacy[1], query);
    const blocked = [];
    await assert.rejects(runDealerSavedStep(saved, query, async options => {
      blocked.push(options);
      return { status: 'ok', data: { ...data, id: draftId, person_id: '888', draft_id: receiptId } };
    }, undefined, session));
    assert.deepEqual(blocked.map(x => x.url), [bootstrap]);
  }
});

test('generic browser step execution rejects caller-supplied claimant proof', () => {
  const saved = { ...base, url: '/v1/channel-partners/intakes/{{parameters.draftId}}/steps/execute' };
  const url = draftPath + '/steps/execute';
  for (const [key, value] of [['token', 'candidate'], ['receipt_id', 'candidate']]) {
    const data = { operation: 'sync', referral_token: referral, [key]: value };
    const packet = { type: 'DOCUMENTS', kind: 'KYC', data };
    assert.throws(() => bindDealerReferral(saved, {
      ...base, url, raw_body: JSON.stringify(packet),
    }, actor));
    assert.throws(() => bindDealerReferral(saved, {
      ...base, url, body_toggle: false, body: [['type', 'DOCUMENTS']],
    }, actor, { body: [['kind', 'KYC'], ['data', JSON.stringify(data)]] }));
  }
  const owner = { ...base, url, raw_body: JSON.stringify({ type: 'DETAILS', kind: 'KYC',
    data: { operation: 'sync', referral_token: referral } }) };
  assert.equal(bindDealerReferral(saved, owner, actor), owner);
});

test('saved claimant signing checks the prepared agreement and the viewer revision', async () => {
  const id = '12345678-1234-4234-8234-123456789abc';
  const personToken = 'n'.repeat(50);
  const bootstrap = '/v1/channel-partners/named-person-consent-handoffs/claim';
  const session = { nomineeSession: { token: personToken, referral } };
  const saved = { ...base, url: '/v1/channel-partners/intakes/{{parameters.draftId}}/agreement/own-sign',
    raw_body: JSON.stringify({ input: { version: 7 } }) };
  const query = bindDealerReferral(saved, { ...saved, url: draftPath + '/agreement/own-sign' }, { ...actor, personToken });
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
  await runDealerSavedStep(saved, query, relay({ ...receipt, legacy: true }), undefined, session);
  const legacy = calls[1].options;
  assert.equal(legacy.url, draftPath + '/steps/execute');
  assert.deepEqual(JSON.parse(legacy.raw_body), { type: 'AGREEMENT', kind: 'DIGIO', data: { operation: 'sign', version: 7, referral_token: referral } });
  calls.length = 0;
  await runDealerSavedStep(saved, query, relay(receipt));
  assert.deepEqual(calls.map(x => x.options), [legacy]);
  const execute = { ...base, url: draftPath + '/steps/execute' };
  const proof = { operation: 'sign', token: 'candidate', receipt_id: id };
  assert.throws(() => bindDealerReferral(execute, { ...execute, raw_body: JSON.stringify({ type: 'AGREEMENT', kind: 'DIGIO', data: proof }) }, actor));
  assert.throws(() => bindDealerReferral(execute, { ...execute, body_toggle: false, body: [['type', 'AGREEMENT']] }, actor, {
    body: [['kind', 'DIGIO'], ['data', JSON.stringify(proof)]],
  }));
});
