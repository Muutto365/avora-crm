import {
  type DecisionAction,
  type DecisionReason,
  type DispatchInputs,
  type Verdict,
} from 'src/engine/avora/sales-decisions/sales.types';

// A change of any rule below is a new version: a logged decision is read
// against the rules it was made by.
export const DISPATCH_POLICY_VERSION = 'sales-dispatch.v1';

const RETRY_MILLISECONDS = 5 * 60 * 1000;
const WON_STAGE = 'CUSTOMER';
const LOST_STAGE = 'LOST';
const COMPARISON_TEMPLATE = 'lead_followup_comparison.v1';

const verdict = (
  action: DecisionAction,
  reason: DecisionReason,
  { templateVariant = null, notBefore = null }: Partial<Verdict> = {},
): Verdict => ({ action, reason, templateVariant, notBefore });

const suppress = (reason: DecisionReason): Verdict => verdict('SUPPRESS', reason);
const cancel = (reason: DecisionReason): Verdict => verdict('CANCEL', reason);

// Never past the message's own expiry: waiting does not make it longer.
const defer = (reason: DecisionReason, notBefore: Date, expiresAt: Date): Verdict =>
  notBefore < expiresAt ? verdict('DEFER', reason, { notBefore }) : suppress(reason);

// Whether a message may go now, from what this server knows of the sale. The
// first rule that applies decides. What is not known is never a yes.
export const decideDispatch = ({
  kind,
  now,
  expiresAt,
  isSendingEnabled,
  state,
  earlier,
  assignment,
}: DispatchInputs): Verdict => {
  const retryAt = new Date(now.getTime() + RETRY_MILLISECONDS);

  if (!isSendingEnabled) {
    return suppress('kill_switch');
  }

  if (state.partner_request) {
    return suppress('partner');
  }

  if (state.stage === WON_STAGE) {
    return cancel('booked');
  }

  if (state.deleted) {
    return cancel('closed');
  }

  if (state.stage === LOST_STAGE) {
    return cancel('lost');
  }

  if (state.do_not_contact === true) {
    return suppress('do_not_contact');
  }

  const restrictions = new Set<string>(state.contact_restriction);

  if (restrictions.has('no_contact')) {
    return suppress('contact_restricted');
  }

  if (restrictions.has('no_automated')) {
    return suppress('opted_out');
  }

  if (state.needs_person) {
    return suppress('contact_restricted');
  }

  if (restrictions.has('sms_only') && kind !== 'scout_sms') {
    return suppress('contact_restricted');
  }

  if (state.ownership.type === 'human') {
    return suppress('human_claimed');
  }

  if (state.promise_ref !== null) {
    return suppress('promised_callback');
  }

  if (state.reply_unsettled) {
    return suppress('awaiting_us');
  }

  // Somebody is talking with them already: whoever owes the next word, it is
  // not an automatic message, and a first question least of all.
  if (
    state.intent === 'not_interested' ||
    !['unanswered', 'awaiting_customer'].includes(state.resolution) ||
    (state.resolution === 'awaiting_customer' && kind === 'scout_sms') ||
    earlier.hasBeenSent
  ) {
    return suppress('resolved');
  }

  if (now >= expiresAt) {
    return suppress('expired');
  }

  // No record of the sale or its contact yet, so no answer to whether they may
  // be contacted.
  if (state.stage === null || state.do_not_contact === null) {
    return defer('state_unavailable', retryAt, expiresAt);
  }

  if (earlier.isOutcomeUnknown) {
    return suppress('state_unavailable');
  }

  if (earlier.inFlightUntil !== null && earlier.inFlightUntil > now) {
    return defer('state_unavailable', earlier.inFlightUntil, expiresAt);
  }

  if (state.resolution_until !== null) {
    // The start of the day in UTC is night in Finland; the sender's contact
    // hours move it to the morning.
    const waitUntil = new Date(`${state.resolution_until}T00:00:00Z`);

    if (waitUntil > now) {
      return defer('wait_until', waitUntil, expiresAt);
    }
  }

  if (assignment !== null) {
    return verdict('SEND', 'eligible', { templateVariant: assignment.variant });
  }

  return kind === 'lead_followup_email' && state.intent === 'comparing'
    ? verdict('SUBSTITUTE', 'eligible', { templateVariant: COMPARISON_TEMPLATE })
    : verdict('SEND', 'eligible');
};
