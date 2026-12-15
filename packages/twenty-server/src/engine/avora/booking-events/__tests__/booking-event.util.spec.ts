import {
  BOOKING_EVENT_NAMES,
  NOTE_TITLE_FOR_EVENT,
  opportunityIdForBooking,
  opportunityName,
  parseBookingEvent,
  parseBookingReference,
  readBookingEventTypePrefix,
  stageForStatus,
} from 'src/engine/avora/booking-events/booking-event.util';

const TENANT = '1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const BOOKING = `booking:${TENANT}:booking/moving/22222222-2222-2222-2222-222222222222`;

const event = (overrides: Record<string, unknown> = {}) => ({
  specversion: '1.0',
  id: '0193a5b2-7c41-7d10-8e2f-4a5b6c7d8e9f',
  source: '/booking',
  type: 'fi.muutto365.booking.booking.created',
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
    expect(parseBookingEvent(event())).toEqual({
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
    expect(parseBookingEvent(event({ source: '/other' })).kind).toBe('ignored');
    expect(
      parseBookingEvent(event({ type: 'fi.muutto365.booking.booking.something_new' })).kind,
    ).toBe('ignored');
  });

  it('refuses a subject of another tenant than tenantid', () => {
    expect(
      parseBookingEvent(event({ tenantid: '0b6f7c3e-2a59-4d8e-9a43-1f2e3d4c5b6a' })),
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
      expect(parseBookingEvent(event(overrides)).kind).toBe('invalid');
    }
    expect(parseBookingEvent('text').kind).toBe('invalid');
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

  it('is named by module, date and customer', () => {
    expect(opportunityName('moving', '2027-03-01', 'Testi Asiakas')).toBe(
      'Moving – 2027-03-01 – Testi Asiakas',
    );
    expect(opportunityName('removal', null, null)).toBe('Removal');
  });
});

describe('the event type prefix', () => {
  it('defaults to the booking service namespace and can be configured', () => {
    expect(readBookingEventTypePrefix({})).toBe('fi.muutto365.booking.booking.');
    expect(
      readBookingEventTypePrefix({ AVORA_BOOKING_EVENT_TYPE_PREFIX: 'com.example.booking.booking.' }),
    ).toBe('com.example.booking.booking.');
    // Without the trailing dot it is not a prefix, so the default stays.
    expect(readBookingEventTypePrefix({ AVORA_BOOKING_EVENT_TYPE_PREFIX: 'com.example' })).toBe(
      'fi.muutto365.booking.booking.',
    );
  });

  it('reads events under a configured prefix', () => {
    expect(
      parseBookingEvent(event({ type: 'com.example.booking.booking.created' }), 'com.example.booking.booking.')
        .kind,
    ).toBe('booking');
    expect(parseBookingEvent(event(), 'com.example.booking.booking.').kind).toBe('ignored');
  });
});
