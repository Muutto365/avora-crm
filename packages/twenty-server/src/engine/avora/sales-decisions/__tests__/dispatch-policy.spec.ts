import { type CommercialStateSnapshot } from 'src/engine/avora/commercial-state/commercial-state.types';
import { decideDispatch } from 'src/engine/avora/sales-decisions/dispatch-policy.util';
import { type DispatchInputs } from 'src/engine/avora/sales-decisions/sales.types';

const NOW = new Date('2027-01-04T10:00:00Z');
const EXPIRES_AT = new Date('2027-01-06T10:00:00Z');

const OPEN: CommercialStateSnapshot = {
  schema_version: 1,
  opportunity: 'crm:tenant:opportunity/1',
  version: 0,
  stage: 'PRICE_SEEN',
  owner_id: null,
  deleted: false,
  intent: 'unknown',
  resolution: 'unanswered',
  resolution_until: null,
  resolution_until_reason: null,
  ownership: { type: 'none', subject: null, claimed_at: null },
  contact_restriction: ['none'],
  needs_person: false,
  reply_unsettled: false,
  partner_request: false,
  do_not_contact: false,
  promise_ref: null,
  digest: 'digest',
  evidence_refs: [],
};
const CLAIMED = {
  type: 'human',
  subject: 'person-1',
  claimed_at: '2027-01-04T09:00:00Z',
} as const;
const NOTHING_EARLIER = { inFlightUntil: null, hasBeenSent: false, isOutcomeUnknown: false };

const decide = (
  state: Partial<CommercialStateSnapshot> = {},
  overrides: Partial<Omit<DispatchInputs, 'state'>> = {},
) =>
  decideDispatch({
    kind: 'lead_followup_email',
    now: NOW,
    expiresAt: EXPIRES_AT,
    isSendingEnabled: true,
    earlier: NOTHING_EARLIER,
    assignment: null,
    ...overrides,
    state: { ...OPEN, ...state },
  });

describe('decideDispatch', () => {
  it('sends the email to a lead who has not answered, as today', () => {
    expect(decide()).toEqual({
      action: 'SEND',
      reason: 'eligible',
      templateVariant: null,
      notBefore: null,
    });
  });

  it.each<[string, Partial<CommercialStateSnapshot>, string, string]>([
    ['the customer booked', { stage: 'CUSTOMER' }, 'CANCEL', 'booked'],
    ['the sale is lost', { stage: 'LOST' }, 'CANCEL', 'lost'],
    ['the record is in the trash', { deleted: true }, 'CANCEL', 'closed'],
    ['they may not be contacted', { do_not_contact: true }, 'SUPPRESS', 'do_not_contact'],
    ['they want no contact', { contact_restriction: ['no_contact'] }, 'SUPPRESS', 'contact_restricted'],
    ['they want SMS only', { contact_restriction: ['sms_only'] }, 'SUPPRESS', 'contact_restricted'],
    ['they opted out', { contact_restriction: ['sms_only', 'no_automated'] }, 'SUPPRESS', 'opted_out'],
    ['they opted out and want no contact', { contact_restriction: ['no_automated', 'no_contact'] }, 'SUPPRESS', 'contact_restricted'],
    ['a person has taken them on', { ownership: CLAIMED }, 'SUPPRESS', 'human_claimed'],
    ['somebody has to read their answer', { needs_person: true }, 'SUPPRESS', 'contact_restricted'],
    ['it is a partner’s request', { partner_request: true }, 'SUPPRESS', 'partner'],
    ['nobody has settled their answer', { reply_unsettled: true }, 'SUPPRESS', 'awaiting_us'],
    ['a call was promised', { promise_ref: 'kajo:t:task/1' }, 'SUPPRESS', 'promised_callback'],
    ['an open lead is resolved', { resolution: 'resolved_no_reminder' }, 'SUPPRESS', 'resolved'],
    ['they decide on their own', { resolution: 'independent_decision' }, 'SUPPRESS', 'resolved'],
    ['they declined', { resolution: 'declined' }, 'SUPPRESS', 'resolved'],
    ['they wait for us', { resolution: 'awaiting_us' }, 'SUPPRESS', 'resolved'],
    ['they are not interested', { intent: 'not_interested' }, 'SUPPRESS', 'resolved'],
  ])('does not send when %s', (_, state, action, reason) => {
    expect(decide(state)).toMatchObject({ action, reason, templateVariant: null });
  });

  it('lets the first rule that applies decide', () => {
    const everything: Partial<CommercialStateSnapshot> = {
      stage: 'CUSTOMER',
      do_not_contact: true,
      ownership: CLAIMED,
      promise_ref: 'kajo:t:task/1',
      resolution: 'declined',
    };
    const reasons = [
      decide({ ...everything, partner_request: true }, { isSendingEnabled: false }),
      decide({ ...everything, partner_request: true }),
      decide(everything),
      decide({ ...everything, stage: 'PRICE_SEEN' }),
      decide({ ...everything, stage: 'PRICE_SEEN', do_not_contact: false }),
      decide({ promise_ref: 'kajo:t:task/1', reply_unsettled: true, resolution: 'declined' }),
      decide({ reply_unsettled: true, resolution: 'declined' }),
      decide({ resolution: 'declined' }, { expiresAt: NOW }),
      decide({}, { expiresAt: NOW }),
    ].map(({ reason }) => reason);

    expect(reasons).toEqual([
      'kill_switch',
      'partner',
      'booked',
      'do_not_contact',
      'human_claimed',
      'promised_callback',
      'awaiting_us',
      'resolved',
      'expired',
    ]);
  });

  it('never takes what it does not know for a yes', () => {
    for (const state of [{ stage: null }, { do_not_contact: null }]) {
      expect(decide(state)).toMatchObject({
        action: 'DEFER',
        reason: 'state_unavailable',
        notBefore: new Date('2027-01-04T10:05:00Z'),
      });
    }

    expect(
      decide({ stage: null }, { expiresAt: new Date('2027-01-04T10:01:00Z') }),
    ).toMatchObject({ action: 'SUPPRESS', reason: 'state_unavailable' });
  });

  it('waits until the day the customer named, if the message lives that long', () => {
    expect(
      decide({ resolution: 'awaiting_customer', resolution_until: '2027-01-05' }),
    ).toMatchObject({
      action: 'DEFER',
      reason: 'wait_until',
      notBefore: new Date('2027-01-05T00:00:00Z'),
    });
    expect(decide({ resolution_until: '2027-02-01' })).toMatchObject({
      action: 'SUPPRESS',
      reason: 'wait_until',
    });
    expect(decide({ resolution_until: '2027-01-04' })).toMatchObject({ action: 'SEND' });
  });

  it('sends no second message while the first may be on its way, or went', () => {
    const inFlightUntil = new Date('2027-01-04T10:02:00Z');

    expect(decide({}, { earlier: { ...NOTHING_EARLIER, inFlightUntil } })).toMatchObject({
      action: 'DEFER',
      reason: 'state_unavailable',
      notBefore: inFlightUntil,
    });
    expect(decide({}, { earlier: { ...NOTHING_EARLIER, isOutcomeUnknown: true } })).toMatchObject({
      action: 'SUPPRESS',
      reason: 'state_unavailable',
    });
    expect(decide({}, { earlier: { ...NOTHING_EARLIER, hasBeenSent: true } })).toMatchObject({
      action: 'SUPPRESS',
      reason: 'resolved',
    });
  });

  it('asks no first question of somebody who has answered', () => {
    const scout = {
      kind: 'scout_sms',
      assignment: { arm: 'treatment', variant: 'price' },
    } as const;

    expect(decide({}, scout)).toMatchObject({ action: 'SEND', templateVariant: 'price' });
    expect(decide({ contact_restriction: ['no_calls', 'sms_only'] }, scout)).toMatchObject({
      action: 'SEND',
    });
    expect(decide({ contact_restriction: ['no_automated'] }, scout)).toMatchObject({
      action: 'SUPPRESS',
      reason: 'opted_out',
    });
    expect(decide({ resolution: 'awaiting_customer' }, scout)).toMatchObject({
      action: 'SUPPRESS',
      reason: 'resolved',
    });
    expect(decide({ resolution: 'awaiting_customer' })).toMatchObject({ action: 'SEND' });
  });

  it('suits the email to a customer who compares, outside an experiment on it', () => {
    expect(decide({ intent: 'comparing' })).toEqual({
      action: 'SUBSTITUTE',
      reason: 'eligible',
      templateVariant: 'lead_followup_comparison.v1',
      notBefore: null,
    });
    expect(
      decide({ intent: 'comparing' }, { assignment: { arm: 'control', variant: null } }),
    ).toMatchObject({ action: 'SEND', templateVariant: null });
  });
});
