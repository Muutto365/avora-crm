import {
  BOOKING_EVENT_NAMES,
  NOTE_TITLE_FOR_EVENT,
  opportunityIdForBooking,
  opportunityName,
  parseBookingEvent,
  parseBookingReference,
  STAGE_FOR_EVENT,
} from 'src/engine/avora/booking-events/booking-event.util';

const TENANT = '6f6e0995-6be4-4f29-baa6-10dd3010f867';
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

  it('maps every event to a stage or none, and a note title', () => {
    for (const name of BOOKING_EVENT_NAMES) {
      expect(name in STAGE_FOR_EVENT).toBe(true);
      expect(NOTE_TITLE_FOR_EVENT[name].length).toBeGreaterThan(0);
    }
    expect(STAGE_FOR_EVENT.created).toBe('CUSTOMER');
    expect(STAGE_FOR_EVENT.review_requested).toBe('MANUAL_REVIEW');
    expect(STAGE_FOR_EVENT.no_show).toBe('LOST');
    expect(STAGE_FOR_EVENT.rescheduled).toBeUndefined();
  });

  it('is named by module, date and customer', () => {
    expect(opportunityName('moving', '2027-03-01', 'Testi Asiakas')).toBe(
      'Moving – 2027-03-01 – Testi Asiakas',
    );
    expect(opportunityName('removal', null, null)).toBe('Removal');
  });
});
