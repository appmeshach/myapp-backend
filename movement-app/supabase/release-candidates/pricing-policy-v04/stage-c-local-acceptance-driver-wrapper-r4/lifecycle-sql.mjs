import assert from 'node:assert/strict';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export function validateFixture(f) {
  for (const key of ['offer', 'need', 'offerer', 'requester', 'approval', 'match', 'route']) assert.match(f[key], uuid);
  for (const key of ['matchVersion', 'routeVersion']) assert.ok(Number.isSafeInteger(f[key]) && f[key] > 0);
}
export function validateConfirmation(c, f) {
  validateFixture(f);
  assert.equal(c.invitationId, f.offer);
  assert.equal(c.status, 'issued');
  assert.match(c.proposalId, uuid);
  assert.ok(Number.isSafeInteger(c.proposalVersion) && c.proposalVersion > 0);
  assert.match(c.commitment.quoteId, uuid);
  assert.ok(Number.isSafeInteger(c.commitment.quoteVersion) && c.commitment.quoteVersion > 0);
  assert.equal(c.commitment.amountMinor, '50000');
  assert.equal(c.commitment.currency, 'NGN');
  assert.equal(c.commitment.policyVersion, 'belt_pricing_v0_4');
  assert.match(c.commitment.expiresAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
  assert.ok(Date.parse(c.commitment.expiresAt) > Date.now());
}
export function requireTrue(sql) {
  return `DO $c$ BEGIN IF (${sql}) IS DISTINCT FROM true THEN RAISE EXCEPTION 'Stage C assertion failed'; END IF; END $c$;`;
}
export function memberSql(actor, sql) {
  assert.match(actor, uuid);
  return `BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub','${actor}',true),
 set_config('request.jwt.claims','{"sub":"${actor}","role":"authenticated"}',true) \\gset
${sql}
COMMIT;`;
}
export function consentSql(f, c, requester) {
  validateConfirmation(c, f);
  const call = requester
    ? `accept_my_financial_proposal_as_requester('${c.proposalId}',${c.proposalVersion})`
    : `accept_my_financial_proposal_as_offerer('${c.proposalId}',${c.proposalVersion},'${f.offer}')`;
  return memberSql(requester ? f.requester : f.offerer, `SELECT row_to_json(x) FROM public.${call} x;`);
}
export function boundProposalSql(f, c, proposalExpiresAt) {
  validateConfirmation(c, f);
  if (proposalExpiresAt !== undefined) assert.match(proposalExpiresAt,/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
  return requireTrue(`EXISTS(SELECT FROM private.financial_proposals p
    JOIN private.pricing_quotes q ON q.id=p.pricing_quote_id
    JOIN private.movement_context_snapshots s ON s.id=p.movement_context_snapshot_id
    WHERE p.id='${c.proposalId}' AND p.version=${c.proposalVersion}
    AND q.id='${c.commitment.quoteId}' AND q.version=${c.commitment.quoteVersion}
    AND p.pricing_quote_version=q.version AND p.movement_context_snapshot_version=s.version AND s.movement_offer_id='${f.offer}'
    AND q.movement_need_id='${f.need}' AND q.offering_member_id='${f.offerer}'
    AND q.seat_price_minor=50000 AND q.pricing_policy_version='belt_pricing_v0_4'
    AND p.expires_at=least(q.expires_at,s.expires_at)
    ${proposalExpiresAt ? `AND p.expires_at='${proposalExpiresAt}'::timestamptz AND p.expires_at>clock_timestamp()
      AND p.status='current' AND q.status='current' AND p.requester_accepted_at IS NULL` : ''}
    AND q.expires_at='${c.commitment.expiresAt}'::timestamptz)`);
}
export function financialGraphSql(f, c) {
  validateConfirmation(c, f);
  // Compare the complete proposal and its financial graph, including wallets
  // for both members; do not compare amounts after numeric JS conversion.
  return `SELECT jsonb_build_object(
    'proposal',(SELECT to_jsonb(p) FROM private.financial_proposals p WHERE p.id='${c.proposalId}'),
    'agreement',(SELECT to_jsonb(a) FROM private.financial_agreements a JOIN private.financial_proposals p
      ON p.financial_agreement_id=a.id WHERE p.id='${c.proposalId}'),
    'components',(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM private.financial_components x
      JOIN private.financial_proposals p ON p.financial_agreement_id=x.agreement_id WHERE p.id='${c.proposalId}'),
    'holds',(SELECT jsonb_agg(to_jsonb(h) ORDER BY to_jsonb(h)::text) FROM private.movement_funding_holds h
      JOIN private.financial_proposals p ON p.financial_agreement_id=h.financial_agreement_id WHERE p.id='${c.proposalId}'),
    'postings',(SELECT jsonb_agg(to_jsonb(w) ORDER BY to_jsonb(w)::text) FROM private.wallet_postings w
      JOIN private.wallet_accounts a ON a.id=w.account_id WHERE a.member_id IN ('${f.offerer}','${f.requester}')));`;
}
export function fundSql(f, c) {
  validateConfirmation(c, f);
  return `BEGIN;
DO $fund$ DECLARE g private.financial_agreements%ROWTYPE; required bigint;
BEGIN
 SELECT a.* INTO STRICT g FROM private.financial_agreements a JOIN private.financial_proposals p
 ON p.financial_agreement_id=a.id WHERE p.id='${c.proposalId}';
 SELECT sum(amount_minor::numeric)::bigint INTO STRICT required FROM private.financial_components
 WHERE agreement_id=g.id AND component_key IN ('requester_platform_share','movement_contribution');
 IF required IS NULL OR required<=0 THEN RAISE EXCEPTION 'Stage C missing funding components'; END IF;
 PERFORM public.ensure_ngn_wallet_accounts_for_server('${f.requester}');
 PERFORM public.record_wallet_top_up_for_server('${f.requester}',required+100,'NGN','stage-c',
 'stage-c-'||'${c.proposalId}');
END $fund$;
COMMIT;
SELECT row_to_json(x) FROM (
 SELECT a.id,a.version FROM private.financial_proposals p
 JOIN private.financial_agreements a ON a.id=p.financial_agreement_id
 WHERE p.id='${c.proposalId}'
) x;`;
}
export function fundedAmountSql(f, c) {
  validateConfirmation(c, f);
  return requireTrue(`EXISTS(SELECT FROM private.financial_proposals p
    JOIN private.financial_agreements a ON a.id=p.financial_agreement_id
    JOIN private.movement_funding_holds h ON h.financial_agreement_id=a.id
    CROSS JOIN LATERAL private.movement_funding_evidence(a) e
    CROSS JOIN LATERAL private.calculate_financial_proposal_economics(50000,p.people_count,
      p.financial_model_version,p.platform_fee_allocation_policy_version) economics
    WHERE p.id='${c.proposalId}' AND h.fully_held_at IS NOT NULL
      AND e.required_minor=e.held_minor AND a.currency='NGN'
      AND EXISTS(SELECT FROM private.financial_components x WHERE x.agreement_id=a.id
        AND x.component_key='movement_contribution' AND x.amount_minor=economics.quoted_movement_contribution_minor)
      AND a.quoted_platform_fee_total_minor=economics.quoted_platform_fee_total_minor
      AND p.quoted_movement_contribution_minor=economics.quoted_movement_contribution_minor
      AND p.quoted_platform_fee_total_minor=economics.quoted_platform_fee_total_minor
      AND (SELECT count(*) FROM private.financial_components x WHERE x.agreement_id=a.id)=3
      AND EXISTS(SELECT FROM private.financial_components x WHERE x.agreement_id=a.id
        AND x.component_key='requester_platform_share' AND x.amount_minor=economics.requester_platform_share_minor)
      AND EXISTS(SELECT FROM private.financial_components x WHERE x.agreement_id=a.id
        AND x.component_key='offering_platform_share' AND x.amount_minor=economics.offering_platform_share_minor))`);
}
