import { supabase } from '../lib/supabase';
import type { FinancialProposalRequesterMaterialization, SafeFinancialProposal } from '../types/movement';
import { AuthenticatedReadError, awaitRead, awaitReadSession } from './authenticatedRead';
import { getCurrentSession } from './authService';
import { scopedMovementQuery, type MovementRequestScope } from './movementRequestScope';
import { acceptMyFinancialProposalAsOfferer, acceptMyFinancialProposalAsRequester, getMyFinancialProposal } from './movementService';

const unavailable = 'funded_invitation_unavailable';
export const validFundedOfferId = (value: unknown): value is string => typeof value === 'string'
  && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const amount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

type Binding = {
  movement_offer_id: string;
  movement_need_id: string;
  availability_id: string;
  proposal_id: string;
  proposal_version: number;
  caller_role: 'offerer' | 'requester';
  seat_price_minor: number;
  requester_total_minor: number;
  requester_platform_share_minor: number;
  offering_platform_share_minor: number;
  offering_final_net_minor: number;
};

export type FundedInvitationReview = { binding: Binding; proposal: SafeFinancialProposal };

async function memberScope(owner: string, signal: AbortSignal): Promise<MovementRequestScope> {
  const session = await awaitReadSession(getCurrentSession, signal);
  if (session?.user.id !== owner || !session.access_token) throw new AuthenticatedReadError('authentication', unavailable);
  return { accessToken: session.access_token, signal };
}

function parseBinding(data: unknown, offerId: string): Binding | null {
  if (!Array.isArray(data) || data.length > 1) throw new Error(unavailable);
  if (data.length === 0) return null;
  const row: unknown = data[0];
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(unavailable);
  const r = row as Record<string, unknown>;
  const keys = ['availability_id', 'caller_role', 'movement_need_id', 'movement_offer_id', 'offering_final_net_minor',
    'offering_platform_share_minor', 'proposal_id', 'proposal_version', 'requester_platform_share_minor', 'requester_total_minor', 'seat_price_minor'];
  if (Object.keys(r).sort().join(',') !== keys.join(',') || !validFundedOfferId(r.movement_offer_id)
    || r.movement_offer_id.toLowerCase() !== offerId.toLowerCase() || !validFundedOfferId(r.movement_need_id)
    || !validFundedOfferId(r.availability_id) || !validFundedOfferId(r.proposal_id)
    || !amount(r.proposal_version) || r.proposal_version < 1 || r.proposal_version > 2147483647
    || (r.caller_role !== 'offerer' && r.caller_role !== 'requester')
    || !amount(r.seat_price_minor) || r.seat_price_minor === 0 || !amount(r.requester_total_minor)
    || !amount(r.requester_platform_share_minor) || !amount(r.offering_platform_share_minor)
    || !amount(r.offering_final_net_minor)) throw new Error(unavailable);
  return r as Binding;
}

export async function readFundedInvitation(owner: string, offerId: string, signal: AbortSignal): Promise<FundedInvitationReview | null> {
  if (!validFundedOfferId(offerId)) throw new Error(unavailable);
  const scope = await memberScope(owner, signal);
  const { data, error } = await awaitRead(() => scopedMovementQuery(supabase.rpc('get_my_pending_offer_financial_proposal', {
    p_movement_offer_id: offerId,
  }), scope), signal, unavailable);
  if (error) throw new Error(unavailable);
  const binding = parseBinding(data, offerId);
  if (!binding) return null;
  const proposal = await getMyFinancialProposal(binding.proposal_id, scope);
  await memberScope(owner, signal);
  if (!proposal || proposal.proposalStatus !== 'current' || proposal.proposalVersion !== binding.proposal_version
    || proposal.callerRole !== binding.caller_role || proposal.requesterAcceptedAt !== null
    || proposal.currency !== 'NGN' || proposal.seatsOffered > 4
    || binding.seat_price_minor * proposal.peopleCount !== binding.requester_total_minor
    || binding.requester_platform_share_minor + binding.offering_platform_share_minor !== proposal.quotedPlatformFeeTotalMinor
    || binding.requester_total_minor - binding.requester_platform_share_minor !== proposal.quotedMovementContributionMinor
    || proposal.quotedMovementContributionMinor - binding.offering_platform_share_minor !== binding.offering_final_net_minor) return null;
  return { binding, proposal };
}

export function canConsentToFundedInvitation({ proposal }: FundedInvitationReview) {
  return proposal.callerRole === 'offerer' ? proposal.offeringAcceptedAt === null : proposal.offeringAcceptedAt !== null;
}

export async function consentToFundedInvitation(
  owner: string,
  displayed: FundedInvitationReview,
  signal: AbortSignal,
  recordRequester?: (
    review: FundedInvitationReview, materialize: () => Promise<FinancialProposalRequesterMaterialization>,
  ) => Promise<FinancialProposalRequesterMaterialization>,
) {
  const b = displayed.binding;
  const current = await readFundedInvitation(owner, b.movement_offer_id, signal);
  if (!current || !canConsentToFundedInvitation(displayed) || !canConsentToFundedInvitation(current)
    || (Object.keys(b) as (keyof Binding)[]).some(key => b[key] !== current.binding[key])) throw new Error(unavailable);
  const scope = await memberScope(owner, signal);
  if (b.caller_role === 'offerer') {
    await acceptMyFinancialProposalAsOfferer({ financialProposalId: b.proposal_id,
      expectedProposalVersion: b.proposal_version, movementOfferId: b.movement_offer_id }, scope);
  } else {
    const materialize = async () => acceptMyFinancialProposalAsRequester(b.proposal_id, b.proposal_version,
      await memberScope(owner, signal));
    const result = await (recordRequester ? recordRequester(current, materialize) : materialize());
    if (result.movementOfferId !== b.movement_offer_id) throw new Error(unavailable);
  }
  await memberScope(owner, signal);
  return b.caller_role;
}
