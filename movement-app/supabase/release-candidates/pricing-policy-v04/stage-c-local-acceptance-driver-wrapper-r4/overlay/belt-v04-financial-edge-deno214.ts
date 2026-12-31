import { readBounded, createBackend, type Backend } from './compat.ts';
import type { BeltB2Producer, ExactQuoteBinding } from '../../../../functions/_shared/belt-v04-types.ts';
import { isAfterNow, normalizePostgresTimestamp } from '../../../../functions/_shared/belt-v04-timestamp.ts';

// Copied from the approved `development-financial-runtime.ts` constant to
// avoid type-checking its unrelated Node-typed modules with Deno 2.1.4.
const developmentRef = 'nofgpgexfqpcgauwnszc';

const origin = `https://${developmentRef}.supabase.co`;
const deploymentId = new RegExp(`^${developmentRef}_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}_[1-9][0-9]*$`);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const snapshotEndpoint = `${origin}/rest/v1/rpc/record_movement_context_snapshot_for_server`;
const proposalEndpoint = `${origin}/rest/v1/rpc/issue_financial_proposal_for_server`;
const proposalRead = `${origin}/rest/v1/rpc/get_my_pending_offer_financial_proposal?select=movement_offer_id,proposal_id,proposal_version`;
type Environment = { get(name: string): string | undefined };

async function responseRows(response: Response, signal: AbortSignal) {
  if (response.status !== 200 || response.redirected
    || response.headers.get('Preference-Applied')?.split(',').some(value => value.trim() === 'tx=rollback')) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Development commitment unconfirmed');
  }
  const bytes = await readBounded(response.body, 8192, signal);
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

function oneRow(value: unknown) {
  return Array.isArray(value) && value.length === 1 && value[0] && typeof value[0] === 'object'
    && !Array.isArray(value[0]) ? value[0] as Record<string, unknown> : null;
}

function isExactQuote(value: ExactQuoteBinding, invitationId: string) {
  const createdAt = normalizePostgresTimestamp(value.createdAt);
  const expiresAt = normalizePostgresTimestamp(value.expiresAt);
  return value.invitationId === invitationId && uuid.test(value.quoteId) && Number.isSafeInteger(value.quoteVersion)
    && value.quoteVersion > 0 && value.policyVersion === 'belt_pricing_v0_4' && value.currency === 'NGN'
    && /^[1-9][0-9]{0,18}$/.test(value.amountMinor) && value.amountMinor === '50000'
    && !!createdAt && !!expiresAt && expiresAt.epochMicros > createdAt.epochMicros && isAfterNow(expiresAt)
    && uuid.test(value.approvalId)
    && /^[a-f0-9]{64}$/.test(value.classifierBuildSha256) && /^[a-f0-9]{64}$/.test(value.datasetSha256)
    && value.datasetVersion === 'belt-b2-isolated-corridor-v1' && value.scope === 'isolated_fixture'
    && uuid.test(value.matchId) && Number.isSafeInteger(value.matchVersion) && value.matchVersion > 0
    && uuid.test(value.routeId) && Number.isSafeInteger(value.routeVersion) && value.routeVersion > 0
    && uuid.test(value.geographyId) && Number.isSafeInteger(value.geographyVersion) && value.geographyVersion > 0;
}

function commitmentReply(quote: ExactQuoteBinding) {
  return {
    quoteId: quote.quoteId, quoteVersion: quote.quoteVersion, policyVersion: quote.policyVersion,
    currency: quote.currency, amountMinor: quote.amountMinor, expiresAt: quote.expiresAt,
  };
}

export function createBeltV04FinancialEdge(env: Environment, producer: BeltB2Producer | null, fetcher = fetch) {
  const unavailable = async () => Response.json({ error: 'unavailable' }, {
    status: 503, headers: { 'Cache-Control': 'private, no-store' },
  });
  const url = env.get('SUPABASE_URL');
  if ((url !== origin && url !== `${origin}/`) || !deploymentId.test(env.get('DENO_DEPLOYMENT_ID') ?? '')
    || env.get('BELT_DEVELOPMENT_FINANCIAL') !== 'belt-v04-producer-v1' || !producer
    || producer.producerLogin !== 'belt_b2_fixture_test' || !uuid.test(env.get('BELT_B2_APPROVAL_ID') ?? '')) return unavailable;

  try {
    const authApiKey = env.get('SUPABASE_ANON_KEY') ?? '';
    const managedKeys = env.get('SUPABASE_SECRET_KEYS');
    const secret = managedKeys === undefined ? env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '' : JSON.parse(managedKeys)?.default;
    const legacyJwt = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
    if (!legacyJwt.test(authApiKey) || typeof secret !== 'string' || secret === authApiKey
      || !(legacyJwt.test(secret) || /^sb_secret_[A-Za-z0-9_-]+$/.test(secret))) return unavailable;
    const auth = createBackend(url, authApiKey, fetcher);

    async function adminRows(endpoint: string, body: object, signal: AbortSignal) {
      const headers: Record<string, string> = { apikey: secret, 'Content-Type': 'application/json', Prefer: 'tx=commit' };
      if (legacyJwt.test(secret)) headers.Authorization = `Bearer ${secret}`;
      signal.throwIfAborted();
      const response = await fetcher(endpoint, {
        method: 'POST', headers, signal, redirect: 'error', cache: 'no-store', body: JSON.stringify(body),
      });
      return responseRows(response, signal);
    }

    async function confirm(invitationId: string, proposalId: string, version: number, memberJwt: string, signal: AbortSignal) {
      signal.throwIfAborted();
      const response = await fetcher(proposalRead, {
        method: 'POST', signal, redirect: 'error', cache: 'no-store',
        headers: { apikey: authApiKey, Authorization: `Bearer ${memberJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_movement_offer_id: invitationId }),
      });
      const row = oneRow(await responseRows(response, signal));
      return row?.movement_offer_id === invitationId && row.proposal_id === proposalId && row.proposal_version === version;
    }

    return async (request: Request) => {
      const reply = (status: number, body: object) => Response.json(body, {
        status, headers: { 'Cache-Control': 'private, no-store' },
      });
      if (request.method !== 'POST' || new URL(request.url).search) return reply(405, { error: 'unavailable' });
      const token = request.headers.get('Authorization')?.match(/^Bearer (\S+)$/i)?.[1];
      if (!token) return reply(401, { error: 'authentication_required' });
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
      try {
        const actor = await auth.authenticate(token, signal);
        if (!actor || !uuid.test(actor)) return reply(401, { error: 'authentication_required' });
        let body: unknown;
        try { body = JSON.parse(new TextDecoder().decode(await readBounded(request.body, 512, signal))); }
        catch { return reply(400, { error: 'invalid_request' }); }
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1
          || !Object.hasOwn(body, 'invitationId') || typeof (body as { invitationId?: unknown }).invitationId !== 'string'
          || !uuid.test((body as { invitationId: string }).invitationId)) return reply(400, { error: 'invalid_request' });
        const invitationId = (body as { invitationId: string }).invitationId;
        signal.throwIfAborted();
        const quote = await producer.publishForInvitation(invitationId, actor, signal);
        if (!isExactQuote(quote, invitationId)) return reply(409, { error: 'unavailable' });

        // Publication and exact readback have completed on the restricted
        // producer connection before the existing proposal issuer sees IDs.
        const snapshotRows = await adminRows(snapshotEndpoint, { p_movement_offer_id: invitationId }, signal);
        const snapshot = oneRow(snapshotRows);
        const snapshotCreatedAt = normalizePostgresTimestamp(snapshot?.snapshot_created_at);
        const snapshotExpiresAt = normalizePostgresTimestamp(snapshot?.snapshot_expires_at);
        if (!snapshot || !uuid.test(String(snapshot.snapshot_id)) || !Number.isSafeInteger(snapshot.snapshot_version)
          || Number(snapshot.snapshot_version) < 1
          || !snapshotCreatedAt || !snapshotExpiresAt || !isAfterNow(snapshotExpiresAt)
          || snapshotExpiresAt.epochMicros <= snapshotCreatedAt.epochMicros) {
          return reply(409, { error: 'unavailable' });
        }
        const proposalRows = await adminRows(proposalEndpoint, {
          p_pricing_quote_id: quote.quoteId,
          p_expected_pricing_quote_version: quote.quoteVersion,
          p_movement_context_snapshot_id: snapshot.snapshot_id,
          p_expected_movement_context_snapshot_version: snapshot.snapshot_version,
        }, signal);
        const proposal = oneRow(proposalRows);
        const proposalCreatedAt = normalizePostgresTimestamp(proposal?.proposal_created_at);
        const proposalExpiresAt = normalizePostgresTimestamp(proposal?.proposal_expires_at);
        const quoteExpiresAt = normalizePostgresTimestamp(quote.expiresAt);
        const expectedExpiry = quoteExpiresAt && snapshotExpiresAt
          ? (quoteExpiresAt.epochMicros < snapshotExpiresAt.epochMicros ? quoteExpiresAt.epochMicros : snapshotExpiresAt.epochMicros)
          : null;
        if (!proposal || !uuid.test(String(proposal.proposal_id)) || !Number.isSafeInteger(proposal.proposal_version)
          || Number(proposal.proposal_version) < 1 || proposal.proposal_status !== 'current'
          || !proposalCreatedAt || !proposalExpiresAt || !expectedExpiry
          || proposalExpiresAt.epochMicros <= proposalCreatedAt.epochMicros
          || proposalExpiresAt.epochMicros !== expectedExpiry || !isAfterNow(proposalExpiresAt)) {
          return reply(409, { error: 'unavailable' });
        }
        if (!await confirm(invitationId, String(proposal.proposal_id), Number(proposal.proposal_version), token, signal)) {
          return reply(409, { error: 'unavailable' });
        }
        return reply(200, {
          invitationId, status: 'issued', proposalId: proposal.proposal_id,
          proposalVersion: proposal.proposal_version, commitment: commitmentReply(quote),
        });
      } catch {
        return reply(409, { error: 'unavailable' });
      }
    };
  } catch {
    return unavailable;
  }
}
