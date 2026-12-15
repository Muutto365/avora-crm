import { v5 } from 'uuid';

// A booking event as the booking service publishes it: a CloudEvents 1.0
// document in structured mode, about one booking, carrying references only.
// Contact details and the sales summary are read from the booking service
// afterwards, with this server's own token (booking-view.client.ts).

export class BookingEventConfigError extends Error {}

const TYPE_PREFIX_PATTERN = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*\.$/;

// The producer's type namespace (for example `com.example.booking.booking.`):
// an operator setting, required, with no default in code.
export const readBookingEventTypePrefix = (
  env: Record<string, string | undefined>,
): string => {
  const configured = env.AVORA_BOOKING_EVENT_TYPE_PREFIX?.trim();

  if (configured === undefined || configured.length === 0) {
    throw new BookingEventConfigError('AVORA_BOOKING_EVENT_TYPE_PREFIX is required');
  }

  if (!TYPE_PREFIX_PATTERN.test(configured)) {
    throw new BookingEventConfigError(
      'AVORA_BOOKING_EVENT_TYPE_PREFIX must be dot-separated lowercase segments ending in a dot',
    );
  }

  return configured;
};

// Characters that change how text reads without being visible: C0 and C1
// controls, DEL, line and paragraph separators, bidirectional controls and
// zero-width characters. Built from a string of escapes: a raw separator in
// a regular-expression literal ends the literal once transpiled.
export const INVISIBLE_CHARACTERS = new RegExp(
  '[\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069\\ufeff]+',
  'g',
);

export const stripInvisible = (value: string): string =>
  value.replace(INVISIBLE_CHARACTERS, ' ').replace(/ {2,}/g, ' ').trim();

// The producer's CloudEvents source: the booking system, `/booking`.
export const BOOKING_EVENT_SOURCE = '/booking';
export const MAXIMUM_EVENT_BYTES = 64 * 1024;

export const BOOKING_MODULES = ['moving', 'removal'] as const;

export type BookingModule = (typeof BOOKING_MODULES)[number];

export const BOOKING_EVENT_NAMES = [
  'reserved',
  'created',
  'confirmed',
  'review_requested',
  'call_requested',
  'rescheduled',
  'cancelled',
  'no_show',
  'completed',
  'dropped',
] as const;

export type BookingEventName = (typeof BOOKING_EVENT_NAMES)[number];

export type BookingReference = {
  reference: string;
  tenantId: string;
  module: BookingModule;
  bookingId: string;
};

export type BookingEvent = {
  id: string;
  name: BookingEventName;
  booking: BookingReference;
  occurredAt: string;
  actor: string;
};

export type ParsedEvent =
  | { kind: 'booking'; event: BookingEvent }
  | { kind: 'ignored'; reason: string }
  | { kind: 'invalid'; reason: string };

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BOOKING_REFERENCE_PATTERN =
  /^booking:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):booking\/(moving|removal)\/([A-Za-z0-9][A-Za-z0-9._-]{0,199})$/;
const ACTOR_PATTERN = /^(human|agent|system):[A-Za-z0-9._/-]{1,200}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const parseBookingReference = (
  value: unknown,
): BookingReference | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }

  const match = BOOKING_REFERENCE_PATTERN.exec(value);

  if (match === null) {
    return undefined;
  }

  return {
    reference: value,
    tenantId: match[1],
    module: match[2] as BookingModule,
    bookingId: match[3],
  };
};

const isBookingEventName = (value: string): value is BookingEventName =>
  (BOOKING_EVENT_NAMES as readonly string[]).includes(value);

// Checks the envelope and reads the booking part. An event of another
// source or type is ignored (accepted and dropped), so a producer can send
// this server more than it acts on; a malformed one is refused.
export const parseBookingEvent = (
  document: unknown,
  typePrefix: string,
): ParsedEvent => {
  if (!isRecord(document)) {
    return { kind: 'invalid', reason: 'not a JSON object' };
  }

  const { specversion, id, source, type, subject, tenantid, data } = document;

  if (specversion !== '1.0') {
    return { kind: 'invalid', reason: 'specversion' };
  }

  if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
    return { kind: 'invalid', reason: 'id' };
  }

  if (typeof type !== 'string' || typeof source !== 'string') {
    return { kind: 'invalid', reason: 'type or source' };
  }

  if (
    source !== BOOKING_EVENT_SOURCE ||
    !type.startsWith(typePrefix)
  ) {
    return { kind: 'ignored', reason: 'not a booking event' };
  }

  const name = type.slice(typePrefix.length);

  if (!isBookingEventName(name)) {
    return { kind: 'ignored', reason: 'booking event this server does not act on' };
  }

  const booking = parseBookingReference(subject);

  if (booking === undefined) {
    return { kind: 'invalid', reason: 'subject' };
  }

  if (tenantid !== booking.tenantId) {
    return { kind: 'invalid', reason: 'tenantid does not match the subject' };
  }

  if (!isRecord(data) || data.booking !== booking.reference) {
    return { kind: 'invalid', reason: 'data' };
  }

  const occurredAt =
    typeof data.occurred_at === 'string' &&
    !Number.isNaN(Date.parse(data.occurred_at))
      ? data.occurred_at
      : undefined;
  const actor =
    typeof data.actor === 'string' && ACTOR_PATTERN.test(data.actor)
      ? data.actor
      : undefined;

  if (occurredAt === undefined || actor === undefined) {
    return { kind: 'invalid', reason: 'data' };
  }

  return { kind: 'booking', event: { id, name, booking, occurredAt, actor } };
};

// The opportunity of a booking has an id derived from the booking's
// reference, so any service holding the reference can find it, and a
// repeated or replayed event lands on the same record.
const OPPORTUNITY_NAMESPACE = 'a3d1f0c2-6b7e-5f48-9c2d-1e0f3a4b5c6d';

export const stableId = (name: string): string =>
  v5(name, OPPORTUNITY_NAMESPACE);

export const opportunityIdForBooking = (reference: string): string =>
  stableId(reference);

// Stage values of the business-to-consumer pipeline, from the booking's
// status as the booking service reports it when the event is processed, not
// from the event's name: a late or repeated event then cannot move the
// opportunity back (a late `reserved` after `created`, a late `created`
// after `cancelled`). An unknown status keeps the current stage.
const STAGE_FOR_STATUS: Record<string, string> = {
  reserved: 'QUOTE_SENT',
  pending_review: 'MANUAL_REVIEW',
  pending: 'CUSTOMER',
  confirmed: 'CUSTOMER',
  in_progress: 'CUSTOMER',
  completed: 'CUSTOMER',
  cancelled: 'FOLLOW_UP',
  no_show: 'LOST',
  dropped: 'LOST',
};

// Events that change the booking's status. Only these re-apply the stage:
// a reschedule or a completion leaves a person's stage alone.
export const STATUS_CHANGING_EVENTS: ReadonlySet<BookingEventName> = new Set([
  'reserved',
  'created',
  'confirmed',
  'review_requested',
  'call_requested',
  'cancelled',
  'no_show',
  'dropped',
]);

export const stageForStatus = (status: string | null): string | undefined =>
  status !== null && Object.prototype.hasOwnProperty.call(STAGE_FOR_STATUS, status)
    ? STAGE_FOR_STATUS[status]
    : undefined;

export const NOTE_TITLE_FOR_EVENT: Record<BookingEventName, string> = {
  reserved: 'Booking saved for later',
  created: 'Booking created',
  confirmed: 'Booking confirmed',
  review_requested: 'Booking waits for review',
  call_requested: 'Customer asked for a call',
  rescheduled: 'Booking rescheduled',
  cancelled: 'Booking cancelled',
  no_show: 'Customer did not show up',
  completed: 'Booking completed',
  dropped: 'Booking dropped',
};

const MODULE_LABEL: Record<BookingModule, string> = {
  moving: 'Moving',
  removal: 'Removal',
};

export const opportunityName = (
  module: BookingModule,
  date: string | null,
  customerName: string | null,
): string =>
  [MODULE_LABEL[module], date, customerName === null ? null : stripInvisible(customerName)]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(' – ')
    .slice(0, 200);

export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && UUID_PATTERN.test(value);
