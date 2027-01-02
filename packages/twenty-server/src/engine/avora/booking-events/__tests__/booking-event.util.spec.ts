import {
  BOOKING_EVENT_NAMES,
  BOOKING_PIPELINE_STAGES,
  BUSINESS_REQUEST_OPEN_STAGE,
  LEAD_CLOSED_STAGE,
  LEAD_OPEN_STAGE,
  LEAD_QUOTE_SAVED_STAGE,
  NOTE_TITLE_FOR_EVENT,
  NOTE_TITLE_FOR_LEAD_EVENT,
  opportunityIdForBooking,
  opportunityName,
  parseBookingEvent,
  parseBookingReference,
  opportunityIdForLead,
  parseLeadReference,
  readBookingEventTypePrefix,
  readBookingLeadEventTypePrefix,
  assertDistinctTypePrefixes,
  stripInvisible,
  stageForStatus,
} from 'src/engine/avora/booking-events/booking-event.util';

const PREFIX = 'com.example.booking.booking.';
const TENANT = '1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const BOOKING = `booking:${TENANT}:booking/moving/22222222-2222-2222-2222-222222222222`;

const event = (overrides: Record<string, unknown> = {}) => ({
  specversion: '1.0',
  id: '0193a5b2-7c41-7d10-8e2f-4a5b6c7d8e9f',
  source: '/booking',
  type: 'com.example.booking.booking.created',
  subject: BOOKING,
  time: '2026-12-15T10:30:00Z',
  datacontenttype: 'application/json',
  tenantid: TENANT,
  data: {
    booking: BOOKING,
    module: 'moving',
    occurred_at: '2026-12-15T10:29:58Z',
    actor: 'system:booking/funnel',
  },
  ...overrides,
});

describe('parseBookingEvent', () => {
  it('reads a booking event', () => {
    expect(parseBookingEvent(event(), PREFIX)).toEqual({
      kind: 'booking',
      event: {
        id: '0193a5b2-7c41-7d10-8e2f-4a5b6c7d8e9f',
        name: 'created',
        booking: {
          reference: BOOKING,
          tenantId: TENANT,
          module: 'moving',
          bookingId: '22222222-2222-2222-2222-222222222222',
        },
        occurredAt: '2026-12-15T10:29:58Z',
        actor: 'system:booking/funnel',
      },
    });
  });

  it('ignores other sources and booking events it does not act on', () => {
    expect(parseBookingEvent(event({ source: '/other' }), PREFIX).kind).toBe('ignored');
    expect(
      parseBookingEvent(event({ type: 'com.example.booking.booking.something_new' }), PREFIX).kind,
    ).toBe('ignored');
  });

  it('refuses a subject of another tenant than tenantid', () => {
    expect(
      parseBookingEvent(event({ tenantid: '0b6f7c3e-2a59-4d8e-9a43-1f2e3d4c5b6a' }), PREFIX),
    ).toEqual({ kind: 'invalid', reason: 'tenantid does not match the subject' });
  });

  it('refuses malformed envelopes, subjects and data', () => {
    for (const overrides of [
      { specversion: '0.3' },
      { id: 'not-a-uuid' },
      { subject: `booking:${TENANT}:agreement/1` },
      { subject: `booking:${TENANT}:booking/garbage/1` },
      { subject: `booking:${TENANT}:booking/moving/a@b` },
      { subject: `booking:${TENANT}:booking/moving/.` },
      { subject: `booking:${TENANT}:booking/moving/..` },
      { subject: `booking:${TENANT}:booking/moving/a/b` },
      { data: { booking: 'booking:x' } },
      { data: { booking: BOOKING, occurred_at: 'soon', actor: 'system:booking' } },
      { data: { booking: BOOKING, occurred_at: '2026-12-15T10:29:58Z', actor: 'me' } },
    ]) {
      expect(parseBookingEvent(event(overrides), PREFIX).kind).toBe('invalid');
    }
    expect(parseBookingEvent('text', PREFIX).kind).toBe('invalid');
  });

  it('reads removal references', () => {
    expect(parseBookingReference(`booking:${TENANT}:booking/removal/9`)).toEqual({
      reference: `booking:${TENANT}:booking/removal/9`,
      tenantId: TENANT,
      module: 'removal',
      bookingId: '9',
    });
  });
});

describe('the opportunity of a booking', () => {
  it('has an id derived from the reference alone', () => {
    expect(opportunityIdForBooking(BOOKING)).toBe(opportunityIdForBooking(BOOKING));
    expect(opportunityIdForBooking(BOOKING)).not.toBe(
      opportunityIdForBooking(BOOKING.replace('moving', 'removal')),
    );
    expect(opportunityIdForBooking(BOOKING)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('has a note title for every event', () => {
    for (const name of BOOKING_EVENT_NAMES) {
      expect(NOTE_TITLE_FOR_EVENT[name].length).toBeGreaterThan(0);
    }
  });

  it("takes its stage from the booking's status, not from the event", () => {
    expect(stageForStatus('reserved')).toBe('QUOTE_SENT');
    expect(stageForStatus('pending_review')).toBe('MANUAL_REVIEW');
    expect(stageForStatus('confirmed')).toBe('CUSTOMER');
    expect(stageForStatus('completed')).toBe('CUSTOMER');
    expect(stageForStatus('cancelled')).toBe('FOLLOW_UP');
    expect(stageForStatus('no_show')).toBe('LOST');
    expect(stageForStatus('dropped')).toBe('LOST');
    expect(stageForStatus('something_new')).toBeUndefined();
    expect(stageForStatus('toString')).toBeUndefined();
    expect(stageForStatus(null)).toBeUndefined();
  });

  it('derives only stages a provisioned workspace has', () => {
    const provisioned = [
      'CUSTOMER',
      ...BOOKING_PIPELINE_STAGES.map(({ value }) => value),
    ];
    const statuses = [
      'reserved',
      'pending_review',
      'pending',
      'confirmed',
      'in_progress',
      'completed',
      'cancelled',
      'no_show',
      'dropped',
    ];

    for (const stage of [
      ...statuses.map(stageForStatus),
      LEAD_OPEN_STAGE,
      LEAD_QUOTE_SAVED_STAGE,
      BUSINESS_REQUEST_OPEN_STAGE,
      LEAD_CLOSED_STAGE,
    ]) {
      expect(provisioned).toContain(stage);
    }
  });

  it('is named by module, date and customer', () => {
    expect(opportunityName('moving', '2027-03-01', 'Testi Asiakas')).toBe(
      'Moving – 2027-03-01 – Testi Asiakas',
    );
    expect(opportunityName('removal', null, null)).toBe('Removal');
  });
});

describe('the event type prefix', () => {
  it('is required and must be a dotted prefix, with no default', () => {
    expect(() => readBookingEventTypePrefix({})).toThrow('is required');
    expect(() => readBookingEventTypePrefix({ AVORA_BOOKING_EVENT_TYPE_PREFIX: 'com.example' })).toThrow();
    expect(() => readBookingEventTypePrefix({ AVORA_BOOKING_EVENT_TYPE_PREFIX: 'Com.Example.' })).toThrow();
    expect(readBookingEventTypePrefix({ AVORA_BOOKING_EVENT_TYPE_PREFIX: PREFIX })).toBe(PREFIX);
  });

  it('reads only events under the configured prefix', () => {
    expect(parseBookingEvent(event(), 'org.example.other.booking.').kind).toBe('ignored');
  });
});

describe('invisible characters', () => {
  // Written as escapes: no raw control or formatting character in source.
  it.each([
    ['C0 controls', '\u0000\u0007\u001f'],
    ['DEL and C1 controls', '\u007f\u0085\u009f'],
    ['line and paragraph separators', '\u2028\u2029'],
    ['bidi embeddings and overrides', '\u202a\u202b\u202c\u202d\u202e'],
    ['bidi isolates', '\u2066\u2067\u2068\u2069'],
    ['directional marks', '\u200e\u200f\u061c'],
    ['zero-width characters', '\u200b\u200c\u200d\ufeff'],
  ])('strips %s', (_label, characters) => {
    expect(stripInvisible(`Testi${characters}Asiakas`)).toBe('Testi Asiakas');
  });

  it('are stripped from the customer name in the opportunity name', () => {
    expect(opportunityName('moving', '2027-03-01', 'Testi\u202eAsiakas\u200b')).toBe(
      'Moving – 2027-03-01 – Testi Asiakas',
    );
  });
});

describe('lead events', () => {
  const LEAD_PREFIX = 'com.example.booking.lead.';
  const LEAD = `booking:${TENANT}:lead/moving/3f0c7a52-9d1e-4b6a-8c2f-5e7d9a1b4c30`;
  const leadEvent = (overrides: Record<string, unknown> = {}) =>
    event({
      type: 'com.example.booking.lead.agreement_opened',
      subject: LEAD,
      data: { lead: LEAD, module: 'moving', occurred_at: '2026-12-15T10:29:58Z', actor: 'system:booking/funnel' },
      ...overrides,
    });

  it('reads a lead event under the lead prefix', () => {
    expect(parseBookingEvent(leadEvent(), PREFIX, LEAD_PREFIX)).toEqual({
      kind: 'lead',
      event: {
        id: '0193a5b2-7c41-7d10-8e2f-4a5b6c7d8e9f',
        name: 'agreement_opened',
        isPartnerRequest: false,
        lead: {
          reference: LEAD,
          tenantId: TENANT,
          module: 'moving',
          leadId: '3f0c7a52-9d1e-4b6a-8c2f-5e7d9a1b4c30',
        },
        occurredAt: '2026-12-15T10:29:58Z',
        actor: 'system:booking/funnel',
      },
    });
  });

  it.each(['closed', 'reopened'])('reads a lead that a person %s', (name) => {
    const parsed = parseBookingEvent(
      leadEvent({ type: `com.example.booking.lead.${name}` }),
      PREFIX,
      LEAD_PREFIX,
    );

    expect(parsed.kind === 'lead' && parsed.event.name).toBe(name);
  });

  it.each([
    ['closed', 'lost', 'lost'],
    ['closed', 'handled', 'handled'],
    ['closed', 'something_new', undefined],
    ['reopened', 'lost', undefined],
  ])('reads the outcome of a %s lead: %s', (name, outcome, expected) => {
    const parsed = parseBookingEvent(
      leadEvent({
        type: `com.example.booking.lead.${name}`,
        data: {
          lead: LEAD,
          module: 'moving',
          occurred_at: '2026-12-15T10:29:58Z',
          actor: 'human:staff',
          outcome,
        },
      }),
      PREFIX,
      LEAD_PREFIX,
    );

    expect(parsed.kind === 'lead' && parsed.event.outcome).toBe(expected);
  });

  it('ignores lead events when no lead prefix is configured, and unknown lead events', () => {
    expect(parseBookingEvent(leadEvent(), PREFIX).kind).toBe('ignored');
    expect(
      parseBookingEvent(leadEvent({ type: 'com.example.booking.lead.something_new' }), PREFIX, LEAD_PREFIX).kind,
    ).toBe('ignored');
  });

  it('refuses a lead named by anything but a random id, or another tenant', () => {
    const digest = `booking:${TENANT}:lead/moving/${'ab'.repeat(32)}`;

    expect(parseLeadReference(digest)).toBeUndefined();
    expect(parseBookingEvent(leadEvent({ subject: digest }), PREFIX, LEAD_PREFIX).kind).toBe('invalid');
    expect(
      parseBookingEvent(leadEvent({ tenantid: '0b6f7c3e-2a59-4d8e-9a43-1f2e3d4c5b6a' }), PREFIX, LEAD_PREFIX).kind,
    ).toBe('invalid');
    expect(
      parseBookingEvent(leadEvent({ data: { lead: LEAD, module: 'moving' } }), PREFIX, LEAD_PREFIX).kind,
    ).toBe('invalid');
  });

  it("reads the lead a booking event names, in the booking's tenant and module only", () => {
    const withLead = (lead: unknown) =>
      parseBookingEvent(
        event({
          data: {
            booking: BOOKING,
            module: 'moving',
            occurred_at: '2026-12-15T10:29:58Z',
            actor: 'system:booking/funnel',
            lead,
          },
        }),
        PREFIX,
        LEAD_PREFIX,
      );
    const parsed = withLead(LEAD);

    expect(parsed.kind === 'booking' && parsed.event.lead?.reference).toBe(LEAD);
    expect(withLead(null).kind).toBe('booking');
    expect(withLead(LEAD.replace('/moving/', '/removal/')).kind).toBe('invalid');
    expect(withLead(LEAD.replace(TENANT, '0b6f7c3e-2a59-4d8e-9a43-1f2e3d4c5b6a')).kind).toBe('invalid');
    expect(withLead('lead-key-digest').kind).toBe('invalid');
  });

  it('refuses a lead event whose data names another lead, with everything else valid', () => {
    const other = LEAD.replace('3f0c7a52', '4a1d8b63');
    const parsed = parseBookingEvent(
      leadEvent({
        data: { lead: other, module: 'moving', occurred_at: '2026-12-15T10:29:58Z', actor: 'system:booking/funnel' },
      }),
      PREFIX,
      LEAD_PREFIX,
    );

    expect(parsed).toEqual({ kind: 'invalid', reason: 'data' });
    // The same document with the subject's lead is valid: only the lead differs.
    expect(parseBookingEvent(leadEvent(), PREFIX, LEAD_PREFIX).kind).toBe('lead');
  });

  it('refuses lead and booking prefixes that overlap', () => {
    expect(() => assertDistinctTypePrefixes(PREFIX, PREFIX)).toThrow('must not overlap');
    expect(() => assertDistinctTypePrefixes('com.example.booking.', 'com.example.booking.lead.')).toThrow(
      'must not overlap',
    );
    expect(() => assertDistinctTypePrefixes(PREFIX, 'com.example.')).toThrow('must not overlap');
    expect(() => assertDistinctTypePrefixes(PREFIX, LEAD_PREFIX)).not.toThrow();
    expect(() => assertDistinctTypePrefixes(PREFIX, undefined)).not.toThrow();
  });

  it('carries the type of an event it ignores, for the log', () => {
    expect(parseBookingEvent(event({ type: 'org.other.thing' }), PREFIX, LEAD_PREFIX)).toMatchObject({
      kind: 'ignored',
      type: 'org.other.thing',
    });
  });

  it('has its own opportunity id and an optional, checked prefix setting', () => {
    expect(opportunityIdForLead(LEAD)).not.toBe(opportunityIdForBooking(BOOKING));
    expect(opportunityIdForLead(LEAD)).toBe(opportunityIdForLead(LEAD));
    expect(readBookingLeadEventTypePrefix({})).toBeUndefined();
    expect(readBookingLeadEventTypePrefix({ AVORA_BOOKING_LEAD_EVENT_TYPE_PREFIX: LEAD_PREFIX })).toBe(LEAD_PREFIX);
    expect(() =>
      readBookingLeadEventTypePrefix({ AVORA_BOOKING_LEAD_EVENT_TYPE_PREFIX: 'Not A Prefix' }),
    ).toThrow('AVORA_BOOKING_LEAD_EVENT_TYPE_PREFIX');
  });
});

describe('partner move request events', () => {
  const lead = `booking:${TENANT}:lead/moving/7c2e9a10-4b3d-4f6e-9a1b-2c3d4e5f6a7b`;
  const companyId = '5b1f0c7e-2a3d-4e5f-8a9b-0c1d2e3f4a5b';
  const customer = `crm:${TENANT}:company/${companyId}`;
  const parse = (data: Record<string, unknown>, name = 'partner_requested') =>
    parseBookingEvent(
      event({
        type: `com.example.booking.lead.${name}`,
        subject: lead,
        data: {
          lead,
          module: 'moving',
          occurred_at: '2026-12-16T09:00:00Z',
          actor: 'human:partner-1',
          recipient: { role: 'service_recipient', marketing: false },
          ...data,
        },
      }),
      PREFIX,
      'com.example.booking.lead.',
    );

  it('read the partner company as the customer', () => {
    expect(parse({ customer })).toMatchObject({
      kind: 'lead',
      event: {
        name: 'partner_requested',
        isPartnerRequest: true,
        customer: { reference: customer, tenantId: TENANT, companyId },
      },
    });
  });

  it('know any other event of such a request by its flag, read strictly', () => {
    const closed = (partner_request: unknown) =>
      parse({ partner_request, outcome: 'lost' }, 'closed');

    expect(closed(true)).toMatchObject({ event: { name: 'closed', isPartnerRequest: true } });
    expect(closed(false)).toMatchObject({ event: { isPartnerRequest: false } });
    expect(closed(undefined)).toMatchObject({ event: { isPartnerRequest: false } });
    expect(closed('true')).toEqual({ kind: 'invalid', reason: 'partner_request' });
    expect(parse({ customer, partner_request: false })).toMatchObject({
      event: { isPartnerRequest: true },
    });
  });

  it.each([
    ['none', undefined],
    ['a person', `crm:${TENANT}:person/${companyId}`],
    ['another tenant’s company', `crm:7a8b9c0d-1e2f-4a3b-9c5d-6e7f8a9b0c1d:company/${companyId}`],
    ['a name', 'Testi Oy'],
  ])('are refused when the customer is %s', (_, value) => {
    expect(parse({ customer: value })).toEqual({ kind: 'invalid', reason: 'customer' });
  });
});

describe('business removal request events', () => {
  it('reads lead.b2b_requested under the lead prefix', () => {
    const lead = `booking:${TENANT}:lead/removal/7c2e9a10-4b3d-4f6e-9a1b-2c3d4e5f6a7b`;
    const parsed = parseBookingEvent(
      event({
        type: 'com.example.booking.lead.b2b_requested',
        subject: lead,
        data: { lead, module: 'removal', occurred_at: '2026-12-16T09:00:00Z', actor: 'system:booking/funnel' },
      }),
      PREFIX,
      'com.example.booking.lead.',
    );

    expect(parsed.kind === 'lead' && parsed.event.name).toBe('b2b_requested');
    expect(NOTE_TITLE_FOR_LEAD_EVENT.b2b_requested).toBe('Business removal request');
  });
});

describe('the first lead of a move', () => {
  const LEAD_PREFIX = 'com.example.booking.lead.';
  const ROOT = `booking:${TENANT}:lead/moving/3f0c7a52-9d1e-4b6a-8c2f-5e7d9a1b4c30`;
  const CONTINUED = `booking:${TENANT}:lead/moving/5e0d2c1b-3a49-4f68-8b7c-6d5e4f3a2b1c`;
  const OTHER_TENANT = '0b6f7c3e-2a59-4d8e-9a43-1f2e3d4c5b6a';
  const occurrence = { occurred_at: '2026-12-15T10:29:58Z', actor: 'system:booking/funnel' };
  const lead = (name: string, root: unknown) =>
    event({
      type: `${LEAD_PREFIX}${name}`,
      subject: CONTINUED,
      data: { lead: CONTINUED, opportunity_lead: root, ...occurrence },
    });
  const booking = (name: string, root: unknown) =>
    event({
      type: `${PREFIX}${name}`,
      data: { booking: BOOKING, lead: CONTINUED, opportunity_lead: root, ...occurrence },
    });
  const read = (document: unknown, isJoined = true) =>
    parseBookingEvent(document, PREFIX, LEAD_PREFIX, (tenantId) => isJoined && tenantId === TENANT);

  it.each(['agreement_opened', 'quote_saved', 'closed', 'reopened'])('is read on %s', (name) => {
    expect(read(lead(name, ROOT))).toMatchObject({
      event: { lead: { reference: CONTINUED }, opportunityLead: { reference: ROOT } },
    });
  });

  it.each(['reserved', 'created', 'cancelled', 'completed'])('is read on a %s booking', (name) => {
    expect(read(booking(name, ROOT))).toMatchObject({
      event: { lead: { reference: CONTINUED }, opportunityLead: { reference: ROOT } },
    });
  });

  it.each([
    ['another tenant', ROOT.replace(TENANT, OTHER_TENANT)],
    ['another module', ROOT.replace('moving', 'removal')],
    ['something else', BOOKING],
  ])('is refused when it is of %s, and not looked at while off', (_, root) => {
    for (const document of [lead('closed', root), booking('created', root)]) {
      expect(read(document)).toEqual({ kind: 'invalid', reason: 'data' });
      expect(read(document, false)).not.toMatchObject({ kind: 'invalid' });
    }
  });

  const ending = (isOpen: unknown) => [
    ...['cancelled', 'no_show', 'dropped'].map((name) => booking(name, ROOT)),
    lead('closed', ROOT),
  ].map((document) => ({
    ...document,
    data: { ...(document.data as Record<string, unknown>), opportunity_open: isOpen },
  }));

  it('comes with whether the move lives on, when something of it ends', () => {
    for (const isOpen of [true, false]) {
      for (const document of ending(isOpen)) {
        expect(read(document)).toMatchObject({ event: { isOpportunityOpen: isOpen } });
        expect(read(document, false)).not.toHaveProperty('event.isOpportunityOpen');
      }
    }

    for (const document of ending(undefined)) {
      expect(read(document)).not.toHaveProperty('event.isOpportunityOpen');
    }

    for (const document of ending('false')) {
      expect(read(document)).toEqual({ kind: 'invalid', reason: 'data' });
      expect(read(document, false)).not.toMatchObject({ kind: 'invalid' });
    }

    const created = booking('created', ROOT);

    expect(
      read({ ...created, data: { ...(created.data as Record<string, unknown>), opportunity_open: true } }),
    ).not.toHaveProperty('event.isOpportunityOpen');
  });

  it('leaves the event as it was while off, or when none is given', () => {
    for (const make of [lead, booking]) {
      const plain = read(make('created', undefined), false);

      expect(read(make('created', ROOT), false)).toEqual(plain);
      expect(read(make('created', null))).toEqual(plain);
    }
  });
});
