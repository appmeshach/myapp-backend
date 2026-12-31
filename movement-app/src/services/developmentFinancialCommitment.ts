import { supabase } from '../lib/supabase';
import { throwIfReadAborted } from './authenticatedRead';

const origin = 'https://nofgpgexfqpcgauwnszc.supabase.co';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export type DevelopmentCommitmentConfirmation = {
  invitationId: string;
  proposalId: string;
  proposalVersion: number;
  quoteId: string;
  quoteVersion: number;
  policyVersion: 'belt_pricing_v0_4';
  currency: 'NGN';
  amountMinor: string;
  expiresAt: string;
};

function parseConfirmation(value: unknown, invitationId: string): DevelopmentCommitmentConfirmation | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const quote = row.commitment;
  if (!quote || typeof quote !== 'object' || Array.isArray(quote)) return null;
  const binding = quote as Record<string, unknown>;
  if (Object.keys(row).sort().join(',') !== 'commitment,invitationId,proposalId,proposalVersion,status'
    || Object.keys(binding).sort().join(',') !== 'amountMinor,currency,expiresAt,policyVersion,quoteId,quoteVersion'
    || row.invitationId !== invitationId || row.status !== 'issued' || !validUuid(row.proposalId)
    || !positiveVersion(row.proposalVersion) || !validUuid(binding.quoteId) || !positiveVersion(binding.quoteVersion)
    || binding.policyVersion !== 'belt_pricing_v0_4' || binding.currency !== 'NGN'
    || typeof binding.amountMinor !== 'string' || !/^[1-9][0-9]{0,18}$/.test(binding.amountMinor)
    || BigInt(binding.amountMinor) > 9_223_372_036_854_775_807n
    || !validCanonicalTimestamp(binding.expiresAt) || binding.expiresAt <= nowCanonicalTimestamp()) return null;
  return {
    invitationId, proposalId: row.proposalId, proposalVersion: row.proposalVersion,
    quoteId: binding.quoteId, quoteVersion: binding.quoteVersion, policyVersion: 'belt_pricing_v0_4',
    currency: 'NGN', amountMinor: binding.amountMinor, expiresAt: binding.expiresAt,
  };
}

function validUuid(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value);
}

function positiveVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647;
}

function validCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value)) return false;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString().slice(0, 19) === value.slice(0, 19);
}

function nowCanonicalTimestamp() {
  return `${new Date().toISOString().slice(0, 23)}000Z`;
}

export function developmentCommitmentEnabled() {
  const url = process.env.EXPO_PUBLIC_SUPABASE_URL;
  return process.env.EXPO_PUBLIC_BELT_ENV === 'development'
    && process.env.EXPO_PUBLIC_BELT_DEVELOPMENT_FINANCIAL === 'belt-v04-producer-v1'
    && (url === origin || url === `${origin}/`);
}

export async function requestDevelopmentCommitment(owner: string, invitationId: string, signal: AbortSignal) {
  if (!developmentCommitmentEnabled() || !uuid.test(invitationId)) throw new Error('Commitment unavailable');
  throwIfReadAborted(signal);
  const { data: { session }, error: sessionError } = await supabase.auth.getSession();
  throwIfReadAborted(signal);
  if (sessionError || session?.user.id !== owner || !session.access_token) throw new Error('Sign in required');
  const { data, error } = await supabase.functions.invoke('dev-fixture-issue-financial-commitment', {
    body: { invitationId },
    headers: { Authorization: `Bearer ${session.access_token}` },
    signal,
    timeout: 18_000,
  });
  throwIfReadAborted(signal);
  const confirmed = parseConfirmation(data, invitationId);
  if (error || !confirmed) {
    throw new Error('Commitment request unconfirmed');
  }
  return confirmed;
}
