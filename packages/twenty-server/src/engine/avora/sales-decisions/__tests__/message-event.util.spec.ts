import {
  parseMessageEvent,
  readMessageEventTypePrefix,
} from 'src/engine/avora/sales-decisions/message-event.util';

const TENANT = '1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const OTHER_TENANT = '7a8b9c0d-1e2f-4a3b-9c5d-6e7f8a9b0c1d';
const MESSAGE_ID = '2e7a1b4f-63c8-4d9a-b2f5-8091a2b3c4d5';
const LEAD = `booking:${TENANT}:lead/moving/5e0d2c1b-3a49-4f68-8b7c-6d5e4f3a2b1c`;
const PREFIX = 'com.example.messages.message.';

const event = (name: string, data: Record<string, unknown> = {}, envelope = {}) => ({
  specversion: '1.0',
  id: '0194261f-0000-7000-8000-000000000015',
  source: '/messages',
  type: `${PREFIX}${name}`,
  subject: `messages:${TENANT}:message/${MESSAGE_ID}`,
  // Later than what happened: the event was passed on.
  time: '2027-01-04T12:00:00Z',
  tenantid: TENANT,
  data: {
    occurred_at: '2027-01-04T09:30:00Z',
    channel: 'sms',
    correlation: 'matched',
    caller_ref: LEAD,
    forwarded_event_id: '0194261f-0000-7000-8000-000000000004',
    ...data,
  },
  ...envelope,
});

describe('parseMessageEvent', () => {
  it('reads an answer, at the time it was given', () => {
    expect(parseMessageEvent(event('received'), PREFIX)).toMatchObject({
      kind: 'message',
      event: {
        name: 'received',
        messageId: MESSAGE_ID,
        occurredAt: new Date('2027-01-04T09:30:00Z'),
        lead: { reference: LEAD },
        isPossibleOptOut: false,
      },
    });
    expect(
      parseMessageEvent(event('received', { possible_opt_out: true }), PREFIX),
    ).toMatchObject({ event: { isPossibleOptOut: true } });
    expect(parseMessageEvent(event('opted_out'), PREFIX)).toMatchObject({
      event: { name: 'opted_out', lead: { reference: LEAD } },
    });
    // A delivery is of a message, whoever it was to.
    expect(parseMessageEvent(event('delivered', { correlation: undefined }), PREFIX)).toMatchObject(
      { event: { name: 'delivered', lead: { reference: LEAD } } },
    );
    expect(
      parseMessageEvent(event('delivered', { caller_ref: 'kajo:task/1' }), PREFIX),
    ).toMatchObject({ event: { name: 'delivered', lead: undefined } });
  });

  it.each([
    ['unmatched', { correlation: 'none', caller_ref: null }],
    ['ambiguous between none of ours', { correlation: 'ambiguous', candidates: ['kajo:task/1'] }],
    ['unmatched, whatever else it names', { correlation: 'none', candidates: [LEAD] }],
    ['of something that is no lead', { caller_ref: 'kajo:task/1' }],
    ['of another channel', { channel: 'email' }],
    ['of no channel', { channel: undefined }],
  ])('leaves alone a message that is %s', (_, data) => {
    expect(parseMessageEvent(event('received', data), PREFIX)).toMatchObject({ kind: 'ignored' });
    expect(parseMessageEvent(event('opted_out', data), PREFIX)).toMatchObject({ kind: 'ignored' });
  });

  it('reads every candidate of an ambiguous one, and takes none of them for the sender', () => {
    const other = LEAD.replace('5e0d2c1b', '6f1e3d2c');
    const ambiguous = {
      correlation: 'ambiguous',
      candidates: [LEAD, other, LEAD.replace(TENANT, OTHER_TENANT), 7],
    };

    for (const name of ['received', 'opted_out']) {
      const parsed = parseMessageEvent(event(name, ambiguous), PREFIX);

      expect(parsed).toMatchObject({
        event: { name: 'ambiguous', candidates: [{ reference: LEAD }, { reference: other }] },
      });
      expect(parsed).not.toHaveProperty('event.lead');
    }

    expect(
      parseMessageEvent(event('received', { ...ambiguous, candidates: [LEAD] }), PREFIX),
    ).toMatchObject({ event: { name: 'ambiguous' } });
  });

  it('says which of them should have named a lead', () => {
    expect(parseMessageEvent(event('opted_out', { caller_ref: null }), PREFIX)).toMatchObject({
      kind: 'ignored',
      isFault: true,
    });
    expect(
      parseMessageEvent(event('opted_out', { correlation: 'none' }), PREFIX),
    ).not.toHaveProperty('isFault');
  });

  it('leaves alone what it does not act on', () => {
    expect(parseMessageEvent(event('sent'), PREFIX)).toMatchObject({ kind: 'ignored' });
  });

  it.each([
    ['the id', {}, { id: 'x' }],
    ['the subject', {}, { subject: 'message/x' }],
    ['the tenant', {}, { tenantid: OTHER_TENANT }],
    ['the time', { occurred_at: 'yesterday' }, {}],
    ['a lead of another tenant', { caller_ref: LEAD.replace(TENANT, OTHER_TENANT) }, {}],
  ])('refuses one malformed in %s', (_, data, envelope) => {
    expect(parseMessageEvent(event('received', data, envelope), PREFIX)).toMatchObject({
      kind: 'invalid',
    });
  });

  it('is for another reader while it is not configured, or of another type', () => {
    expect(parseMessageEvent(event('received'), undefined)).toBeUndefined();
    expect(
      parseMessageEvent(event('received', {}, { type: 'com.example.booking.created' }), PREFIX),
    ).toBeUndefined();
  });
});

describe('readMessageEventTypePrefix', () => {
  it('has no default, and stops a malformed one', () => {
    expect(readMessageEventTypePrefix({})).toBeUndefined();
    expect(readMessageEventTypePrefix({ AVORA_MESSAGE_EVENT_TYPE_PREFIX: PREFIX })).toBe(PREFIX);
    expect(() =>
      readMessageEventTypePrefix({ AVORA_MESSAGE_EVENT_TYPE_PREFIX: 'Messages' }),
    ).toThrow();
  });
});
