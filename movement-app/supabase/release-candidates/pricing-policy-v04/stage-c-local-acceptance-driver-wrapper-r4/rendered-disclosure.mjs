import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { repo, sha256 } from './authorization.mjs';
import { normalizePostgresTimestamp } from '../../../functions/_shared/belt-v04-timestamp.ts';

const require = createRequire(import.meta.url);
const pins = {
  'src/app/funded-invitation.tsx': '1c0a920278f7b8a1fca9719a8a809f63c7d71f3f94568564add3cdf7e245dbd5',
  'src/services/fundedInvitation.ts': 'ba70cadc3e3cbc22f96afb4adad32a19e0254db72a208297126b9d6fd08fa68c',
  'src/services/movementService.ts': '3301a787f6aca8ad286b073781765bd4a0323a4362a7f3e414cc71acccd0037f',
};
export const screenSha256 = pins['src/app/funded-invitation.tsx'];
export function verifyDisclosureSources() {
  for (const [file, digest] of Object.entries(pins)) {
    assert.equal(sha256(fs.readFileSync(path.join(repo, file))), digest, 'Frontend source pin differs');
  }
}

function compile(file, dependencies, tail = '') {
  const bytes = fs.readFileSync(path.join(repo, file));
  assert.equal(sha256(bytes), pins[file], 'Frontend source pin differs');
  const ts = require('typescript');
  const { outputText } = ts.transpileModule(bytes.toString('utf8') + tail, {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInThisContext('(function(exports, require) {\n' + outputText + '\n})', { filename: file })(
    exports, name => {
      assert.ok(Object.hasOwn(dependencies, name), 'Unexpected frontend dependency ' + name);
      return dependencies[name];
    });
  return exports;
}

export function disclosureBinding(runId, confirmation, proposalExpiresAt, role) {
  const { invitationId, proposalId, proposalVersion, commitment } = confirmation;
  return { runId, role, invitationId, proposalId, proposalVersion, quoteId: commitment.quoteId,
    quoteVersion: commitment.quoteVersion, amountMinor: commitment.amountMinor, currency: commitment.currency,
    quoteExpiresAt: commitment.expiresAt, proposalExpiresAt };
}

export function assertDisclosure(observation, expected, { fresh = true } = {}) {
  assert.deepEqual(observation?.binding, expected, 'Rendered disclosure binding differs');
  assert.equal(observation.screenSha256, screenSha256);
  assert.match(observation.markupSha256, /^[a-f0-9]{64}$/);
  const { amountText, expiryText } = visibleTerms(expected);
  assert.equal(observation.amountText, amountText);
  assert.equal(observation.expiryText, expiryText);
  assert.ok(Number.isSafeInteger(observation.renderedAt));
  const quoteExpiry = normalizePostgresTimestamp(expected.quoteExpiresAt);
  const proposalExpiry = normalizePostgresTimestamp(expected.proposalExpiresAt);
  assert.ok(quoteExpiry && proposalExpiry && proposalExpiry.epochMicros <= quoteExpiry.epochMicros);
  assert.ok(BigInt(observation.renderedAt)*1000n < proposalExpiry.epochMicros);
  if (fresh) {
    const now = Date.now();
    assert.ok(observation.renderedAt <= now && now - observation.renderedAt <= 60_000);
    assert.ok(BigInt(now)*1000n < proposalExpiry.epochMicros, 'Rendered disclosure expired');
  }
}

function visibleTerms(binding) {
  const amount = new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN' })
    .format(Number(binding.amountMinor) / 100);
  return { amountText: 'Seat commitment ' + amount,
    expiryText: 'Review valid until ' + new Date(binding.proposalExpiresAt).toLocaleString() };
}

export async function renderFundedDisclosure({ binding, actor, runtime, signal, beforeDispatch }) {
  const expectsRequester = binding.role === 'requester';
  const consentMethod = expectsRequester ? 'accept_my_financial_proposal_as_requester' : 'accept_my_financial_proposal_as_offerer';
  const checkReview = review => {
    assert.ok(review, 'Member proposal review missing');
    assert.equal(review.binding.movement_offer_id, binding.invitationId);
    assert.equal(review.binding.proposal_id, binding.proposalId);
    assert.equal(review.binding.proposal_version, binding.proposalVersion);
    assert.equal(review.binding.caller_role, binding.role);
    assert.equal(String(review.binding.seat_price_minor), binding.amountMinor);
    assert.equal(review.proposal.currency, binding.currency);
    assert.equal(normalizePostgresTimestamp(review.proposal.expiresAt)?.canonical, binding.proposalExpiresAt);
  };
  let dispatched, consentWork, observation;
  const supabase = { rpc: (method, args) => async () => {
    if (method === consentMethod) {
      assert.equal(dispatched, undefined);
      const expectedArgs = { p_financial_proposal_id: binding.proposalId, p_expected_proposal_version: binding.proposalVersion };
      if (!expectsRequester) expectedArgs.p_movement_offer_id = binding.invitationId;
      assert.deepEqual(args, expectedArgs);
      checkReview(await funded.readFundedInvitation(actor, binding.invitationId, signal));
      assertDisclosure(observation, binding);
      dispatched = await beforeDispatch(method, args, observation);
      return { data: dispatched.body, error: dispatched.status !== 200 };
    }
    assert.ok(['get_my_pending_offer_financial_proposal', 'get_my_financial_proposal'].includes(method));
    const response = await runtime.memberRpc(method, actor, args, signal);
    return { data: response.body, error: response.status !== 200 };
  } };
  const authReads = {
    awaitRead: callback => { signal.throwIfAborted(); return callback(); },
    awaitReadSession: callback => { signal.throwIfAborted(); return callback(); },
  };
  const scope = { scopedMovementQuery: callback => callback() };
  const movement = compile('src/services/movementService.ts', {
    './movementRequestScope': scope, './authenticatedRead': authReads, '../lib/supabase': { supabase },
    './offeredPassengerPlaces': {},
  });
  const funded = compile('src/services/fundedInvitation.ts', {
    '../lib/supabase': { supabase }, './authenticatedRead': authReads, './movementRequestScope': scope,
    './authService': { getCurrentSession: async () => ({ user: { id: actor }, access_token: 'stage-c-transport-binding' }) },
    './movementService': movement,
  });
  const review = await funded.readFundedInvitation(actor, binding.invitationId, signal);
  checkReview(review);
  assert.ok(funded.canConsentToFundedInvitation(review));
  const React = require('react');
  const native = require('react-native-web');
  let press, stateIndex = 0, refIndex = 0;
  const screen = compile('src/app/funded-invitation.tsx', {
    'react/jsx-runtime': require('react/jsx-runtime'),
    'expo-router': { useFocusEffect() {} },
    react: { ...React,
      useState: value => [[review, 0, undefined, 'ready'][stateIndex++] ?? value, () => {}],
      useRef: () => ({ current: refIndex++ === 0 ? { signal } : false }),
    },
    'react-native': { ...native, Pressable: props => {
      if (!props.disabled && props.accessibilityRole === 'button') {
        assert.equal(press, undefined);
        press = props.onPress;
      }
      return React.createElement(native.Pressable, props);
    } },
    '../lib/supabase': { supabase },
    '../services/fundedInvitation': { ...funded, consentToFundedInvitation: (...args) => {
      consentWork = funded.consentToFundedInvitation(...args);
      return consentWork;
    } },
    '../services/fundedAgreement': { recordRequesterAgreement: (_owner, _review, materialize) => materialize() },
    '../theme': { colors: { textPrimary: '#000', actionPrimaryText: '#fff', actionPrimary: '#333', surface: '#fff', background: '#fff' } },
  }, '\nexport { Review as StageCReview };\n');
  const markup = require('react-dom/server').renderToStaticMarkup(React.createElement(screen.StageCReview, {
    owner: actor, offerId: binding.invitationId, proposalId: binding.proposalId, proposalVersion: binding.proposalVersion,
  }));
  const visible = markup.replace(/<[^>]*>/g, '').replace(/&#xA0;|&nbsp;/gi, '\u00a0');
  const terms = visibleTerms(binding);
  const action = visible.indexOf(expectsRequester ? 'Accept movement and displayed commitment' : 'Approve displayed commitment');
  const amountAt = visible.indexOf(terms.amountText);
  const expiryAt = visible.indexOf(terms.expiryText);
  assert.ok(amountAt >= 0 && amountAt < action, 'Seat amount absent before rendered action');
  assert.ok(expiryAt >= 0 && expiryAt < action, 'Expiry absent before rendered action');
  assert.equal(typeof press, 'function');
  observation = { binding, amountText: visible.slice(amountAt, amountAt + terms.amountText.length),
    expiryText: visible.slice(expiryAt, expiryAt + terms.expiryText.length),
    screenSha256, markupSha256: sha256(markup), renderedAt: Date.now() };
  assertDisclosure(observation, binding);
  return { observation, press: async () => {
    signal.throwIfAborted();
    assertDisclosure(observation, binding);
    assert.equal(consentWork, undefined, 'Consent action already used');
    press();
    assert.ok(consentWork, 'Rendered action did not enter the frontend consent service');
    assert.equal(await consentWork, binding.role);
    assert.ok(dispatched);
    return dispatched;
  } };
}
