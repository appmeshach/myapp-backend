import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { supabase } from '../lib/supabase';
import { recordRequesterAgreement } from '../services/fundedAgreement';
import { canConsentToFundedInvitation, consentToFundedInvitation, readFundedInvitation, validFundedOfferId,
  type FundedInvitationReview } from '../services/fundedInvitation';
import { colors } from '../theme';

const money = new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN' });
function formatted(minor: number) {
  const integer = BigInt(minor);
  const fraction = (integer % 100n).toString().padStart(2, '0');
  return money.formatToParts(Number(integer / 100n))
    .map(part => part.type === 'fraction' ? fraction : part.value).join('');
}

export default function FundedInvitationScreen() {
  const { offerId, proposalId, proposalVersion } = useLocalSearchParams<{
    offerId?: string | string[]; proposalId?: string | string[]; proposalVersion?: string | string[];
  }>();
  const version = typeof proposalVersion === 'string' && /^\d+$/.test(proposalVersion) ? Number(proposalVersion) : NaN;
  const fixedProposal = proposalId !== undefined || proposalVersion !== undefined;
  const validProposal = validFundedOfferId(proposalId) && Number.isSafeInteger(version) && version > 0;
  const [account, setAccount] = useState<{ id: string | null; revision: number }>();
  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      const id = session?.user.id ?? null;
      setAccount(previous => previous?.id === id ? previous : { id, revision: (previous?.revision ?? 0) + 1 });
    });
    return () => data.subscription.unsubscribe();
  }, []);

  return <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
    <Stack.Screen options={{ title: 'Review commitment' }} />
    {!validFundedOfferId(offerId) || (fixedProposal && !validProposal) ? <Text style={styles.text}>This invitation is unavailable.</Text>
      : !account ? <Text style={styles.text}>Checking sign in…</Text>
        : !account.id ? <Text style={styles.text}>Sign in to review this invitation.</Text>
          : <Review key={`${account.revision}:${offerId}:${proposalId ?? ''}:${proposalVersion ?? ''}`}
              owner={account.id} offerId={offerId} proposalId={validProposal ? proposalId : undefined}
              proposalVersion={validProposal ? version : undefined} />}
  </ScrollView>;
}

function Review({ owner, offerId, proposalId, proposalVersion }: {
  owner: string; offerId: string; proposalId?: string; proposalVersion?: number;
}) {
  const [review, setReview] = useState<FundedInvitationReview | null>(null);
  const [revision, reload] = useState(0);
  const [continuationNeed, setContinuationNeed] = useState<string>();
  const [status, setStatus] = useState<'loading' | 'empty' | 'error' | 'changed' | 'ready' | 'recording' | 'recorded' | 'accepted'>('loading');
  const request = useRef<AbortController | null>(null);
  const saving = useRef(false);

  useFocusEffect(useCallback(() => {
    const controller = new AbortController();
    request.current = controller;
    saving.current = false;
    setReview(null);
    setStatus('loading');
    void readFundedInvitation(owner, offerId, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      if (proposalId && (!value || value.binding.proposal_id !== proposalId || value.binding.proposal_version !== proposalVersion)) {
        setStatus('changed');
        return;
      }
      setReview(value);
      setStatus(value ? 'ready' : 'empty');
    }).catch(() => {
      if (!controller.signal.aborted) setStatus('error');
    });
    return () => {
      controller.abort();
      request.current = null;
    };
  }, [owner, offerId, proposalId, proposalVersion, revision]));

  async function consent() {
    const controller = request.current;
    if (!review || !controller || controller.signal.aborted || saving.current || status !== 'ready') return;
    saving.current = true;
    setStatus('recording');
    try {
      const role = await consentToFundedInvitation(owner, review, controller.signal, (current, materialize) => {
        setContinuationNeed(current.binding.movement_need_id);
        return recordRequesterAgreement(owner, current, materialize);
      });
      if (controller.signal.aborted) return;
      setReview(null);
      setStatus(role === 'offerer' ? 'recorded' : 'accepted');
    } catch {
      if (controller.signal.aborted) return;
      setReview(null);
      setStatus('error');
    } finally {
      if (request.current === controller) saving.current = false;
    }
  }

  if (!review) {
    const message = {
      loading: 'Loading the invitation commitment…',
      empty: 'No current commitment is available for this pending invitation.',
      error: 'The commitment could not be confirmed. Reload before trying to consent again.',
      changed: 'This commitment changed or is no longer available. Return to the invitation to review its current status.',
      recorded: 'Your consent was recorded. The requester can now review and accept the same proposal.',
      accepted: 'The movement agreement is recorded. Funding and movement activation are separate steps.',
    }[status as 'loading' | 'empty' | 'error' | 'changed' | 'recorded' | 'accepted'];
    return <View style={styles.section}>
      <Text accessibilityLiveRegion="polite" style={styles.text}>{message}</Text>
      {continuationNeed && (status === 'accepted' || status === 'error') && <Action
        label={status === 'accepted' ? 'Continue to funding and verification' : 'Check for a recorded agreement'}
        onPress={() => router.push({ pathname: '/movement-verification', params: { movementNeedId: continuationNeed } })} />}
      {(status === 'empty' || status === 'error') && <Action label="Reload commitment" onPress={() => reload(value => value + 1)} />}
    </View>;
  }

  const { binding: b, proposal: p } = review;
  const canConsent = canConsentToFundedInvitation(review);
  return <View style={styles.section}>
    <Text style={styles.heading}>Commitment to review before acceptance</Text>
    <Text style={styles.text}>From {p.originArea}</Text>
    <Text style={styles.text}>To {p.destinationArea}</Text>
    <Text style={styles.text}>Earliest departure {new Date(p.earliestDepartureAt).toLocaleString()}</Text>
    {p.latestDepartureAt && <Text style={styles.text}>Latest departure {new Date(p.latestDepartureAt).toLocaleString()}</Text>}
    {p.proposedPickupArea && <Text style={styles.text}>Proposed pickup {p.proposedPickupArea}</Text>}
    {p.proposedDropoffArea && <Text style={styles.text}>Proposed drop-off {p.proposedDropoffArea}</Text>}
    {p.estimatedArrivalMinutes !== null && <Text style={styles.text}>Estimated arrival in {p.estimatedArrivalMinutes} minutes</Text>}
    <Text style={styles.text}>Travellers {p.peopleCount} · Offered places {p.seatsOffered}</Text>
    <Text style={styles.text}>Seat commitment {formatted(b.seat_price_minor)}</Text>
    <Text style={styles.text}>Total requester commitment {formatted(b.requester_total_minor)}</Text>
    <Text style={styles.text}>Total platform fee included in the commitment {formatted(p.quotedPlatformFeeTotalMinor)}</Text>
    <Text style={styles.text}>Requester platform share {formatted(b.requester_platform_share_minor)}</Text>
    <Text style={styles.text}>Offerer platform share {formatted(b.offering_platform_share_minor)}</Text>
    <Text style={styles.text}>Movement contribution {formatted(p.quotedMovementContributionMinor)}</Text>
    <Text style={styles.text}>Offerer amount after both fee shares {formatted(b.offering_final_net_minor)}</Text>
    <Text style={styles.text}>Review valid until {new Date(p.expiresAt).toLocaleString()}</Text>
    <Text style={styles.text}>Funding and movement activation are separate steps after acceptance.</Text>
    {canConsent ? <Action disabled={status === 'recording'}
      label={status === 'recording' ? 'Recording consent…' : p.callerRole === 'offerer' ? 'Approve displayed commitment' : 'Accept movement and displayed commitment'}
      onPress={() => { void consent(); }} />
      : <>
        <Text style={styles.text}>{p.callerRole === 'offerer' ? 'Your consent is recorded.' : 'Waiting for the offerer to approve this proposal.'}</Text>
        <Action label="Reload commitment" onPress={() => reload(value => value + 1)} />
      </>}
  </View>;
}

function Action({ label, disabled = false, onPress }: { label: string; disabled?: boolean; onPress: () => void }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled}
    onPress={onPress} style={styles.action}><Text style={styles.actionText}>{label}</Text></Pressable>;
}

const styles = StyleSheet.create({
  screen: { backgroundColor: colors.background },
  content: { padding: 20 },
  section: { padding: 16, borderRadius: 16, backgroundColor: colors.surface, gap: 10 },
  heading: { color: colors.textPrimary, fontSize: 18, fontWeight: '700' },
  text: { color: colors.textPrimary, fontSize: 15 },
  action: { padding: 14, borderRadius: 10, alignItems: 'center', backgroundColor: colors.actionPrimary },
  actionText: { color: colors.actionPrimaryText, fontSize: 15, fontWeight: '700' },
});
