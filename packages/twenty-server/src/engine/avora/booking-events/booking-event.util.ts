import { isDefined } from 'twenty-shared/utils';
import { v5 } from 'uuid';

// A booking event as the booking service publishes it: a CloudEvents 1.0
// document in structured mode, about one booking, carrying references only.
// Contact details and the sales summary are read from the booking service
// afterwards, with this server's own token (booking-view.client.ts).

export class BookingEventConfigError extends Error {}

export const TYPE_PREFIX_PATTERN = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*\.$/;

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

// The producer's lead type namespace (for example `com.example.booking.lead.`):
// optional, with no default in code. Unset, lead events are acknowledged and
// dropped, as any type this server does not act on.
export const readBookingLeadEventTypePrefix = (
  env: Record<string, string | undefined>,
): string | undefined => {
  const configured = env.AVORA_BOOKING_LEAD_EVENT_TYPE_PREFIX?.trim();

  if (configured === undefined || configured.length === 0) {
    return undefined;
  }

  if (!TYPE_PREFIX_PATTERN.test(configured)) {
    throw new BookingEventConfigError(
      'AVORA_BOOKING_LEAD_EVENT_TYPE_PREFIX must be dot-separated lowercase segments ending in a dot',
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

// The two namespaces must not overlap: an event type would otherwise match
// both, and which reading wins would depend on the order of the checks.
export const assertDistinctTypePrefixes = (
  bookingPrefix: string,
  leadPrefix: string | undefined,
): void => {
  if (
    isDefined(leadPrefix) &&
    (leadPrefix.startsWith(bookingPrefix) || bookingPrefix.startsWith(leadPrefix))
  ) {
    throw new BookingEventConfigError(
      'AVORA_BOOKING_LEAD_EVENT_TYPE_PREFIX and AVORA_BOOKING_EVENT_TYPE_PREFIX must not overlap',
    );
  }
};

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

// A lead: a customer's intent to book before any booking exists (they priced
// a move and opened or saved the agreement).
// A business's removal request is a lead too: it asks for an inspection
// before any booking exists.
// A partner company's move request is a lead as well: it waits for staff to
// accept it, and the person moved is not the customer.
// A person can close an open lead without a booking, and open it again.
export const LEAD_EVENT_NAMES = [
  'agreement_opened',
  'quote_saved',
  'b2b_requested',
  'partner_requested',
  'closed',
  'reopened',
] as const;

export type LeadEventName = (typeof LEAD_EVENT_NAMES)[number];

export type BookingReference = {
  reference: string;
  tenantId: string;
  module: BookingModule;
  bookingId: string;
};

export type LeadReference = {
  reference: string;
  tenantId: string;
  module: BookingModule;
  leadId: string;
};

export type CompanyReference = {
  reference: string;
  tenantId: string;
  companyId: string;
};

export type BookingEvent = {
  id: string;
  name: BookingEventName;
  booking: BookingReference;
  // The lead the booking converted from, when the event names one.
  lead?: LeadReference;
  // The first lead of the move, where the lead's date was changed since and
  // the booking service began another: both are one opportunity.
  opportunityLead?: LeadReference;
  // Of an event that ends the booking: whether the move lives on, by its
  // newest lead or by another booking.
  isOpportunityOpen?: boolean;
  occurredAt: string;
  actor: string;
};

// Why a person closed a lead without a booking: dealt with some other way, or
// the customer was lost.
export type LeadOutcome = 'handled' | 'lost';

export type LeadEvent = {
  id: string;
  name: LeadEventName;
  lead: LeadReference;
  opportunityLead?: LeadReference;
  // Of a closed lead: whether the move lives on, as of a booking.
  isOpportunityOpen?: boolean;
  // Of a closed lead, when the event gives one this server knows.
  outcome?: LeadOutcome;
  // A partner company's request, of which the person moved is not the customer.
  isPartnerRequest: boolean;
  // The CRM company that is the customer, where the event names it.
  customer?: CompanyReference;
  occurredAt: string;
  actor: string;
};

export type ParsedEvent =
  | { kind: 'booking'; event: BookingEvent }
  | { kind: 'lead'; event: LeadEvent }
  | { kind: 'ignored'; reason: string; type?: string }
  // A closed lead, on a server with no lead event prefix.
  | { kind: 'not_configured' }
  | { kind: 'invalid'; reason: string };

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BOOKING_REFERENCE_PATTERN =
  /^booking:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):booking\/(moving|removal)\/([A-Za-z0-9][A-Za-z0-9._-]{0,199})$/;
// A lead's id is a random UUID, never anything derived from a person.
const LEAD_REFERENCE_PATTERN =
  /^booking:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):lead\/(moving|removal)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const COMPANY_REFERENCE_PATTERN =
  /^crm:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):company\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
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

export const parseLeadReference = (value: unknown): LeadReference | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }

  const match = LEAD_REFERENCE_PATTERN.exec(value);

  if (match === null) {
    return undefined;
  }

  return {
    reference: value,
    tenantId: match[1],
    module: match[2] as BookingModule,
    leadId: match[3],
  };
};

export const parseCompanyReference = (value: unknown): CompanyReference | undefined => {
  const match = typeof value === 'string' ? COMPANY_REFERENCE_PATTERN.exec(value) : null;

  return match === null
    ? undefined
    : { reference: match[0], tenantId: match[1], companyId: match[2] };
};

const isBookingEventName = (value: string): value is BookingEventName =>
  (BOOKING_EVENT_NAMES as readonly string[]).includes(value);

const isLeadEventName = (value: string): value is LeadEventName =>
  (LEAD_EVENT_NAMES as readonly string[]).includes(value);

const readOccurrence = (
  data: Record<string, unknown>,
): { occurredAt: string; actor: string } | undefined => {
  const occurredAt =
    typeof data.occurred_at === 'string' &&
    !Number.isNaN(Date.parse(data.occurred_at))
      ? data.occurred_at
      : undefined;
  const actor =
    typeof data.actor === 'string' && ACTOR_PATTERN.test(data.actor)
      ? data.actor
      : undefined;

  return occurredAt === undefined || actor === undefined
    ? undefined
    : { occurredAt, actor };
};

// undefined: none is given. null: it is no lead of this tenant and module.
const readOpportunityLead = (
  data: Record<string, unknown>,
  { tenantId, module }: { tenantId: string; module: BookingModule },
): LeadReference | null | undefined => {
  if (!isDefined(data.opportunity_lead)) {
    return undefined;
  }

  const lead = parseLeadReference(data.opportunity_lead);

  return lead?.tenantId === tenantId && lead.module === module ? lead : null;
};

// Booking events that end a booking, and with it the sale if nothing else of
// the move is open.
export const ENDING_EVENTS: ReadonlySet<BookingEventName> = new Set([
  'cancelled',
  'no_show',
  'dropped',
]);

// undefined: none is given. null: it is no answer.
const readOpportunityOpen = (data: Record<string, unknown>): boolean | null | undefined => {
  const isOpen = data.opportunity_open;

  return isDefined(isOpen) ? (typeof isOpen === 'boolean' ? isOpen : null) : undefined;
};

const parseLeadEvent = (
  id: string,
  type: string,
  name: string,
  subject: unknown,
  tenantid: unknown,
  data: unknown,
  isMoveJoined: (tenantId: string) => boolean,
): ParsedEvent => {
  if (!isLeadEventName(name)) {
    return { kind: 'ignored', reason: 'lead event this server does not act on', type };
  }

  const lead = parseLeadReference(subject);

  if (lead === undefined) {
    return { kind: 'invalid', reason: 'subject' };
  }

  if (tenantid !== lead.tenantId) {
    return { kind: 'invalid', reason: 'tenantid does not match the subject' };
  }

  if (!isRecord(data) || data.lead !== lead.reference) {
    return { kind: 'invalid', reason: 'data' };
  }

  const occurrence = readOccurrence(data);

  if (occurrence === undefined) {
    return { kind: 'invalid', reason: 'data' };
  }

  const isJoined = isMoveJoined(lead.tenantId);
  const opportunityLead = isJoined ? readOpportunityLead(data, lead) : undefined;
  const isOpportunityOpen = isJoined && name === 'closed' ? readOpportunityOpen(data) : undefined;

  if (opportunityLead === null || isOpportunityOpen === null) {
    return { kind: 'invalid', reason: 'data' };
  }

  const outcome =
    name === 'closed' && (data.outcome === 'handled' || data.outcome === 'lost')
      ? data.outcome
      : undefined;

  // Read strictly: taken for an ordinary lead's, the person moved would become
  // the customer.
  if (isDefined(data.partner_request) && typeof data.partner_request !== 'boolean') {
    return { kind: 'invalid', reason: 'partner_request' };
  }

  const customer = name === 'partner_requested' ? parseCompanyReference(data.customer) : undefined;

  if (name === 'partner_requested' && customer?.tenantId !== lead.tenantId) {
    return { kind: 'invalid', reason: 'customer' };
  }

  return {
    kind: 'lead',
    event: {
      id,
      name,
      lead,
      ...(isDefined(opportunityLead) ? { opportunityLead } : {}),
      ...(isDefined(isOpportunityOpen) ? { isOpportunityOpen } : {}),
      isPartnerRequest: name === 'partner_requested' || data.partner_request === true,
      ...(isDefined(outcome) ? { outcome } : {}),
      ...(isDefined(customer) ? { customer } : {}),
      ...occurrence,
    },
  };
};

// Checks the envelope and reads the booking part. An event of another
// source or type is ignored (accepted and dropped), so a producer can send
// this server more than it acts on; a malformed one is refused.
export const parseBookingEvent = (
  document: unknown,
  typePrefix: string,
  leadTypePrefix?: string,
  // Whether the tenant's leads of one move are one opportunity; otherwise the
  // event is read as if it did not say so.
  isMoveJoined: (tenantId: string) => boolean = () => false,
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

  if (source !== BOOKING_EVENT_SOURCE) {
    return { kind: 'ignored', reason: 'not a booking event', type };
  }

  if (isDefined(leadTypePrefix) && type.startsWith(leadTypePrefix)) {
    return parseLeadEvent(id, type, type.slice(leadTypePrefix.length), subject, tenantid, data, isMoveJoined);
  }

  // Not dropped as other lead events are: the sender takes a delivered closing
  // for written.
  if (!isDefined(leadTypePrefix) && type.endsWith('.lead.closed')) {
    return { kind: 'not_configured' };
  }

  if (!type.startsWith(typePrefix)) {
    return { kind: 'ignored', reason: 'not a booking event', type };
  }

  const name = type.slice(typePrefix.length);

  if (!isBookingEventName(name)) {
    return { kind: 'ignored', reason: 'booking event this server does not act on', type };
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

  const occurrence = readOccurrence(data);

  if (occurrence === undefined) {
    return { kind: 'invalid', reason: 'data' };
  }

  // Optional: the lead the booking converted from, in the same tenant and
  // module. Anything else in its place is refused, not silently dropped.
  let lead: LeadReference | undefined;

  if (data.lead !== undefined && data.lead !== null) {
    lead = parseLeadReference(data.lead);

    if (
      lead === undefined ||
      lead.tenantId !== booking.tenantId ||
      lead.module !== booking.module
    ) {
      return { kind: 'invalid', reason: 'data' };
    }
  }

  const isJoined = isMoveJoined(booking.tenantId);
  const opportunityLead = isJoined ? readOpportunityLead(data, booking) : undefined;
  const isOpportunityOpen =
    isJoined && ENDING_EVENTS.has(name) ? readOpportunityOpen(data) : undefined;

  if (opportunityLead === null || isOpportunityOpen === null) {
    return { kind: 'invalid', reason: 'data' };
  }

  return {
    kind: 'booking',
    event: {
      id,
      name,
      booking,
      ...(lead !== undefined ? { lead } : {}),
      ...(isDefined(opportunityLead) ? { opportunityLead } : {}),
      ...(isDefined(isOpportunityOpen) ? { isOpportunityOpen } : {}),
      ...occurrence,
    },
  };
};

// The opportunity of a booking has an id derived from the booking's
// reference, so any service holding the reference can find it, and a
// repeated or replayed event lands on the same record.
const OPPORTUNITY_NAMESPACE = 'a3d1f0c2-6b7e-5f48-9c2d-1e0f3a4b5c6d';

export const stableId = (name: string): string =>
  v5(name, OPPORTUNITY_NAMESPACE);

export const opportunityIdForBooking = (reference: string): string =>
  stableId(reference);

// A lead's opportunity, the same way: the booking it converts to then finds
// it from the lead's reference and writes there, so a deal has one record.
export const opportunityIdForLead = (reference: string): string =>
  stableId(reference);

export const NOTE_TITLE_FOR_LEAD_EVENT: Record<LeadEventName, string> = {
  agreement_opened: 'Agreement opened',
  quote_saved: 'Quote saved',
  b2b_requested: 'Business removal request',
  partner_requested: 'Partner move request',
  closed: 'Lead closed',
  reopened: 'Lead reopened',
};

// What staff wrote when they closed a lead, on a note of its own.
export const CLOSING_NOTE_TITLE = 'Closing note';
// The booking that won a move ended, and the move is open again.
export const MOVE_REOPENED_NOTE_TITLE = 'Move open again';

// A business request needs a person to contact the business and arrange the
// inspection: a stage the pipeline already uses for work waiting on a call.
export const BUSINESS_REQUEST_OPEN_STAGE = 'FOLLOW_UP';
// A partner's request waits for staff to accept or decline it.
export const PARTNER_REQUEST_OPEN_STAGE = 'MANUAL_REVIEW';
// Where a booking waits for staff before it is confirmed.
export const BOOKING_REVIEW_STAGE = 'MANUAL_REVIEW';
// A lead closed as lost, or a business request declined or cancelled.
export const LEAD_CLOSED_STAGE = 'LOST';
// The stage of a deal that is won; closing its lead never takes it back.
export const WON_STAGE = 'CUSTOMER';

export const BUSINESS_REQUEST_TASK_TITLE =
  'Contact business customer / arrange inspection';

// The stage an open lead derives: its customer has seen the price in the
// agreement and has neither saved the quote nor booked. A converted lead
// leaves the stage to its booking's events; a saved quote is a reserved
// booking.
export const LEAD_OPEN_STAGE = 'PRICE_SEEN';
// The stage of a lead whose quote was saved, the same as a reserved booking's.
export const LEAD_QUOTE_SAVED_STAGE = 'QUOTE_SENT';
// What an open lead derived before PRICE_SEEN existed.
export const LEGACY_LEAD_OPEN_STAGE = 'QUOTE_SENT';

// A step between seeing the price and saving the quote. It does not override
// a stage a person chose, as it did not while the two shared one stage.
export const isQuoteStep = (from: string, to: string): boolean =>
  from !== to &&
  [LEAD_OPEN_STAGE, LEAD_QUOTE_SAVED_STAGE].includes(from) &&
  [LEAD_OPEN_STAGE, LEAD_QUOTE_SAVED_STAGE].includes(to);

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

// The stages above that the standard pipeline does not have. A workspace
// whose tenant has a booking service gets them when it is provisioned.
export const BOOKING_PIPELINE_STAGES = [
  { value: 'PRICE_SEEN', label: 'Price seen', color: 'sky' },
  { value: 'QUOTE_SENT', label: 'Quote sent', color: 'blue' },
  { value: 'MANUAL_REVIEW', label: 'Manual review', color: 'orange' },
  { value: 'FOLLOW_UP', label: 'Follow up', color: 'pink' },
  { value: 'LOST', label: 'Lost', color: 'gray' },
] as const;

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
