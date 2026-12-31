import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { validateConfirmation, consentSql, boundProposalSql, financialGraphSql,
  fundSql, fundedAmountSql, requireTrue } from './lifecycle-sql.mjs';
import { negativeCases, renderNegativeCase, protectedStateSql } from './negative-cases.mjs';
import { policyRaceCases, producerArm, legacyArm, expectPolicyConflict } from './policy-races.mjs';
import { disclosureBinding, assertDisclosure, renderFundedDisclosure } from './rendered-disclosure.mjs';
export { policyRaceCases } from './policy-races.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const lifecycleCases = Object.freeze([
  'restricted-publication-and-disclosure', 'exact-replay-and-proposal-binding',
  'routine-supersession-and-consent-race', 'materialization-and-funding',
  'safety-revocation-and-funded-preservation',
]);

// Native SQL and HTTP transport are provided by the production Stage C
// runtime. The runner never substitutes B2's pricing matrix for these cases.
export async function runLifecycleSuite({ fixture: f, target, runtime, signal, progress, parseFrontend, runId, persistDisclosure }) {
  for (const name of ['query', 'edgeRequest', 'memberRpc', 'race', 'observeSettled','seedFixture']) {
    assert.equal(typeof runtime[name], 'function', 'Missing Stage C production runtime interface: ' + name);
  }
  let confirmation, proposalExpiresAt, offererDisclosure;
  const json = async sql => JSON.parse((await runtime.query(sql, signal)).trim());
  const graph = async () => (await runtime.query(financialGraphSql(f, confirmation), signal)).trim();
  const record = async (name, work) => {
    signal.throwIfAborted();
    await progress(name, { status: 'START' });
    const result = await work();
    signal.throwIfAborted();
    await runtime.observeSettled(signal);
    // The caller must confirm a durable receipt before reporting progress PASS.
    await progress(name, { status: 'PASS', ...result });
  };
  for (const kind of negativeCases) {
    await record(kind, async () => {
      const before = await json(protectedStateSql());
      const output = await runtime.query(renderNegativeCase(target, kind), signal, { batch: true });
      assert.equal(output.trim().split(/\r?\n/).at(-1), 'BELT_STAGE_C_NEGATIVE_PASS=' + kind);
      assert.deepEqual(await json(protectedStateSql()), before, 'Rollback changed protected state');
      return { protectedStateSha256: digest(before) };
    });
  }
  for(const [index,kind] of policyRaceCases.entries())await record(kind,async()=>{
    const own=await runtime.seedFixture(signal);
    const before=await json(protectedStateSql([own.need]));
    const native=producerArm(own);
    await runtime.race({holderSql:index===0?legacyArm(own,false):native,
      waiterSql:expectPolicyConflict(index===0?native:legacyArm(own,true))},signal);
    const quotes=await json(`SELECT json_agg(json_build_object('id',id,'version',version,'amount',seat_price_minor::text,
      'policy',pricing_policy_version,'status',status)) FROM private.pricing_quotes WHERE movement_need_id='${own.need}';`);
    assert.equal(quotes.length,1);assert.equal(quotes[0].amount,index===0?'100000':'50000');
    assert.equal(quotes[0].policy,index===0?'trusted_server_result_infrastructure_v1':'belt_pricing_v0_4');
    assert.equal(quotes[0].status,'current');assert.deepEqual(await json(protectedStateSql([own.need])),before);
    return {needId:own.need,quoteId:quotes[0].id,quoteVersion:quotes[0].version,amountMinor:quotes[0].amount,
      policyVersion:quotes[0].policy,protectedStateSha256:digest(before)};
  });
  const priorPricing=await runtime.query(protectedStateSql([f.need],true),signal);
  await record(lifecycleCases[0], async () => {
    const response = await runtime.edgeRequest({ invitationId: f.offer }, f.offerer, signal);
    assert.equal(response.status, 200);
    confirmation = response.body;
    validateConfirmation(confirmation, f);
    assert.equal(typeof parseFrontend, 'function', 'Actual frontend confirmation parser is required');
    const disclosure = parseFrontend(confirmation, f.offer);
    assert.ok(disclosure);
    assert.equal(disclosure.amountMinor, '50000');
    assert.equal(disclosure.expiresAt, confirmation.commitment.expiresAt);
    await runtime.query(boundProposalSql(f, confirmation), signal);
    proposalExpiresAt = (await runtime.query(`SELECT to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      FROM private.financial_proposals WHERE id='${confirmation.proposalId}' AND version=${confirmation.proposalVersion};`, signal)).trim();
    const binding = disclosureBinding(runId, confirmation, proposalExpiresAt, 'offerer');
    const rendered = await renderFundedDisclosure({ binding, actor: f.offerer, runtime, signal });
    offererDisclosure = await persistDisclosure(rendered.observation, binding);
    await runtime.query(requireTrue(`EXISTS(SELECT FROM private.financial_proposals
      WHERE id='${confirmation.proposalId}' AND offering_accepted_at IS NULL
      AND requester_accepted_at IS NULL AND financial_agreement_id IS NULL)`), signal);
    return { disclosure: binding, renderedReceipt: offererDisclosure.receipt };
  });
  await record(lifecycleCases[1], async () => {
    const before = await graph();
    const replay = await runtime.edgeRequest({ invitationId: f.offer }, f.offerer, signal);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body, confirmation);
    assert.deepEqual(await graph(), before);
    const invalid = await runtime.edgeRequest({ invitationId: f.offer, amountMinor: '1' }, f.offerer, signal);
    assert.equal(invalid.status, 400);
    assert.deepEqual(await graph(), before);
    return { protectedStateSha256: digest(before) };
  });
  await record(lifecycleCases[2], async () => {
    await runtime.query("UPDATE private.transport_geography_datasets SET status='superseded' "
      + "WHERE transport_geography_version='belt-b2-isolated-corridor-v1';", signal);
    const replay = await runtime.edgeRequest({ invitationId: f.offer }, f.offerer, signal);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body, confirmation);
    // Both real sessions accept the exact proposal as the same offerer.
    // runtime.race must prove the actual pg_blocking_pids relationship.
    const consent = consentSql(f, confirmation, false);
    const body = consent.slice(consent.indexOf('SET LOCAL ROLE'), consent.lastIndexOf('COMMIT;'));
    const binding = disclosureBinding(runId, confirmation, proposalExpiresAt, 'offerer');
    const fresh = await renderFundedDisclosure({ binding, actor: f.offerer, runtime, signal });
    assertDisclosure(fresh.observation, binding);
    await offererDisclosure.confirm(binding);
    await runtime.query(boundProposalSql(f, confirmation, proposalExpiresAt), signal);
    signal.throwIfAborted();
    await runtime.race({ holderSql: body, waiterSql: body }, signal);
    await runtime.query(requireTrue(`EXISTS(SELECT FROM private.financial_proposals
      WHERE id='${confirmation.proposalId}' AND offering_accepted_at IS NOT NULL
      AND requester_accepted_at IS NULL AND financial_agreement_id IS NULL)`), signal);
    return { proposalId: confirmation.proposalId };
  });
  await record(lifecycleCases[3], async () => {
    const binding = disclosureBinding(runId, confirmation, proposalExpiresAt, 'requester');
    let requesterDisclosure;
    const rendered = await renderFundedDisclosure({ binding, actor: f.requester, runtime, signal,
      beforeDispatch: async (method, args, observation) => {
        assertDisclosure(observation, binding);
        await requesterDisclosure.confirm(binding);
        await runtime.query(boundProposalSql(f, confirmation, proposalExpiresAt), signal);
        signal.throwIfAborted();
        return runtime.memberRpc(method, f.requester, args, signal);
      } });
    requesterDisclosure = await persistDisclosure(rendered.observation, binding);
    const response = await rendered.press();
    assert.equal(response.status, 200);
    assert.equal(response.body.length, 1);
    assert.equal(response.body[0].proposal_id, confirmation.proposalId);
    assert.match(response.body[0].financial_agreement_id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    const agreement = await json(fundSql(f, confirmation));
    assert.equal(agreement.id, response.body[0].financial_agreement_id);
    assert.ok(Number.isSafeInteger(agreement.version) && agreement.version > 0);
    const hold = await runtime.memberRpc('hold_my_movement_funds', f.requester, {
      p_financial_agreement_id: agreement.id, p_expected_agreement_version: agreement.version,
    }, signal);
    assert.equal(hold.status, 200);
    assert.equal(hold.body.length, 1);
    assert.equal(hold.body[0].financial_agreement_id, agreement.id);
    assert.equal(hold.body[0].agreement_version, agreement.version);
    assert.equal(hold.body[0].funding_status, 'held');
    await runtime.query(fundedAmountSql(f, confirmation), signal);
    return { financialGraphSha256: digest(await graph()), disclosure: binding, renderedReceipt: requesterDisclosure.receipt };
  });
  await record(lifecycleCases[4], async () => {
    const before = await graph();
    await runtime.query("INSERT INTO private.belt_b2_dataset_safety_revocations(dataset_version,reason) "
      + "VALUES('belt-b2-isolated-corridor-v1','Stage C synthetic safety revocation');", signal);
    const blocked = await runtime.edgeRequest({ invitationId: f.offer }, f.offerer, signal);
    assert.equal(blocked.status, 409);
    const replay = await runtime.memberRpc('accept_my_financial_proposal_as_requester', f.requester, {
      p_financial_proposal_id: confirmation.proposalId,
      p_expected_proposal_version: confirmation.proposalVersion,
    }, signal);
    assert.equal(replay.status, 200);
    assert.deepEqual(await graph(), before);
    await runtime.query(fundedAmountSql(f, confirmation), signal);
    return { financialGraphSha256: digest(before) };
  });
  assert.equal(await runtime.query(protectedStateSql([f.need],true),signal),priorPricing);
  return { confirmation, cases: [...negativeCases,...policyRaceCases,...lifecycleCases] };
}
