import { Injectable, Logger } from '@nestjs/common';

import { FieldActorSource, FieldMetadataType } from 'twenty-shared/types';
import { isDefined } from 'twenty-shared/utils';
import { ILike, In } from 'typeorm';
import { v4 } from 'uuid';

import {
  type BookingEvent,
  type BookingModule,
  BUSINESS_REQUEST_OPEN_STAGE,
  BUSINESS_REQUEST_TASK_TITLE,
  BOOKING_REVIEW_STAGE,
  CLOSING_NOTE_TITLE,
  ENDING_EVENTS,
  isQuoteStep,
  LEAD_CLOSED_STAGE,
  LEAD_OPEN_STAGE,
  LEAD_QUOTE_SAVED_STAGE,
  MOVE_REOPENED_NOTE_TITLE,
  type LeadEvent,
  type LeadOutcome,
  NOTE_TITLE_FOR_EVENT,
  NOTE_TITLE_FOR_LEAD_EVENT,
  opportunityIdForBooking,
  opportunityIdForLead,
  opportunityName,
  PARTNER_REQUEST_OPEN_STAGE,
  parseBookingReference,
  parseCompanyReference,
  parseLeadReference,
  stableId,
  stageForStatus,
  STATUS_CHANGING_EVENTS,
  stripInvisible,
  WON_STAGE,
} from 'src/engine/avora/booking-events/booking-event.util';
import {
  newestStageMarker,
  parseStageBeforeBooking,
  parseStageMarker,
  stageBeforeClosingLine,
  stageBeforeBookingLine,
  type StageMarker,
  stageNotAvailableLine,
  stageSetLine,
} from 'src/engine/avora/booking-events/booking-stage-marker.util';
import {
  type BookingView,
  type LeadClosing,
  type LeadView,
  withoutRecipient,
} from 'src/engine/avora/booking-events/booking-view.client';
import {
  isPartnerOpportunity,
  OPPORTUNITY_PARTNER_REQUEST_FIELD,
  PARTNER_REQUEST_FIELDS,
  PERSON_DO_NOT_CONTACT_FIELD,
  SalesFieldsService,
} from 'src/engine/avora/provisioning/sales-fields.service';
import { buildFieldMapsFromFlatObjectMetadata } from 'src/engine/metadata-modules/flat-field-metadata/utils/build-field-maps-from-flat-object-metadata.util';
import { findFlatEntityByIdInFlatEntityMaps } from 'src/engine/metadata-modules/flat-entity/utils/find-flat-entity-by-id-in-flat-entity-maps.util';
import { buildSystemAuthContext } from 'src/engine/twenty-orm/utils/build-system-auth-context.util';
import { type WorkspaceRepository } from 'src/engine/twenty-orm/repository/workspace-repository';
import { WorkspaceOrmManager } from 'src/engine/twenty-orm/workspace-orm.manager';
import { CompanyWorkspaceEntity } from 'src/modules/company/standard-objects/company.workspace-entity';
import { NoteTargetWorkspaceEntity } from 'src/modules/note/standard-objects/note-target.workspace-entity';
import { NoteWorkspaceEntity } from 'src/modules/note/standard-objects/note.workspace-entity';
import { OpportunityWorkspaceEntity } from 'src/modules/opportunity/standard-objects/opportunity.workspace-entity';
import { PersonWorkspaceEntity } from 'src/modules/person/standard-objects/person.workspace-entity';
import { TaskTargetWorkspaceEntity } from 'src/modules/task/standard-objects/task-target.workspace-entity';
import { TaskWorkspaceEntity } from 'src/modules/task/standard-objects/task.workspace-entity';

export type BookingWriteResult = {
  opportunityId: string;
  personId: string | null;
  created: boolean;
  stageApplied: boolean;
};

export const CREATED_BY = {
  source: FieldActorSource.API,
  workspaceMemberId: null,
  name: 'Booking',
  context: {},
};

const MAXIMUM_NOTE_VALUE_LENGTH = 500;
// Far above what the booking service takes, so a note is never cut short.
const MAXIMUM_CLOSING_NOTE_LENGTH = 10_000;
// A closing older than this is history: only its note and mark are written.
const SETTLED_CLOSING_AGE_MILLISECONDS = 24 * 60 * 60 * 1000;

// The company's business ID: a custom field of the workspace.
const COMPANY_BUSINESS_ID_FIELD = 'businessId';

// A select field refuses a value it has no option for; PostgreSQL reports it
// as an invalid enum input. Only that error falls back to a write without
// the stage; anything else propagates, so the producer retries.
export const isUnknownSelectOptionError = (error: unknown): boolean => {
  const messages: string[] = [];
  let current: unknown = error;

  for (let depth = 0; depth < 3 && current instanceof Error; depth++) {
    messages.push(current.message);
    current = (current as Error & { cause?: unknown }).cause;
  }

  return messages.some((message) => /invalid input value for enum/i.test(message));
};

const inertLine = (value: string): string =>
  stripInvisible(value)
    // Each value follows "Label: ", so line-start syntax (lists, headings)
    // cannot occur; inline syntax (links, emphasis, code, html) is escaped.
    .replace(/[\\`*_{}[\]()!|<>~]/g, (character) => `\\${character}`)
    // A bare URL must not become a link: break the scheme and www forms.
    .replace(/([a-z][a-z0-9+.-]*):\/\//gi, '$1\\://')
    .replace(/\bwww\./gi, (match) => `${match.slice(0, 3)}\\.`);

// View strings come from another service and, through it, from customers:
// one line each, control characters removed, markdown inert, bounded.
export const noteValue = (value: string): string =>
  inertLine(value).slice(0, MAXIMUM_NOTE_VALUE_LENGTH);

// Text a person wrote on several lines, as a quotation. The quote mark on
// every line keeps its line breaks safe: no line of it can be read as one of
// the lines that carry data here ("Booking stage set: …", "Lead: …").
export const quotedText = (value: string): string =>
  value
    .slice(0, MAXIMUM_CLOSING_NOTE_LENGTH)
    .trim()
    .split(/\r\n|[\n\r]/)
    .map((line) =>
      inertLine(line)
        // Here line-start syntax can occur: headings, lists and rules.
        .replace(/^([#+=-])/, '\\$1')
        .replace(/^(\d+)\./, '$1\\.'),
    )
    // Two spaces: a line break in markdown, not one flowing paragraph.
    .map((line) => (line.length > 0 ? `> ${line}  ` : '>'))
    .join('\n');

// The name as the booking service holds it, split at the last space, as
// the previous integration did.
const splitName = (fullName: string | null) => {
  const trimmed = stripInvisible(fullName ?? '');
  const index = trimmed.lastIndexOf(' ');

  return index < 0
    ? { firstName: '', lastName: trimmed }
    : { firstName: trimmed.slice(0, index), lastName: trimmed.slice(index + 1) };
};

// What a booking view and a lead view share: the contact and the deal.
type DealView = Pick<BookingView, 'quoted_price' | 'move_date'> & {
  contact: { name: string | null; email: string | null; phone: string | null };
};

const amountMicros = (view: DealView) => {
  if (view.quoted_price === null) {
    return null;
  }

  const amount = Number(view.quoted_price.amount);

  return Number.isFinite(amount)
    ? {
        amountMicros: Math.round(amount * 1_000_000),
        currencyCode: view.quoted_price.currency,
      }
    : null;
};

const isAmountEmpty = (amount: unknown): boolean =>
  !isDefined(amount) ||
  !isDefined((amount as { amountMicros?: unknown }).amountMicros);

// Fields people curate in the CRM: set when the opportunity is created, or
// later only while still empty. A person's edit is never overwritten, and a
// missing value never clears one.
export const curatedFieldsToWrite = (
  existing: Partial<OpportunityWorkspaceEntity> | null,
  view: DealView,
  personId: string | null,
  companyId: string | null = null,
): Record<string, unknown> => {
  const fields: Record<string, unknown> = {};
  const amount = amountMicros(view);

  if (amount !== null && (existing === null || isAmountEmpty(existing.amount))) {
    fields.amount = amount;
  }

  if (isDefined(view.move_date) && (existing === null || !isDefined(existing.closeDate))) {
    fields.closeDate = new Date(view.move_date);
  }

  if (isDefined(personId) && (existing === null || !isDefined(existing.pointOfContactId))) {
    fields.pointOfContactId = personId;
  }

  if (isDefined(companyId) && (existing === null || !isDefined(existing.companyId))) {
    fields.companyId = companyId;
  }

  return fields;
};

const CUSTOMER_LABEL = 'Contracting customer';
const PARTNER_NOT_FOUND_LINE =
  'The partner company is not in the CRM any more: link the right one by hand.';

// One line per fact, for the timeline: what the opportunity's own fields
// cannot hold until the tenant's data model carries them.
export const noteBody = (
  event: BookingEvent,
  view: BookingView,
  stageLine?: string,
): string => {
  const lines: string[] = [`Booking: ${noteValue(event.booking.reference)}`];
  const add = (label: string, value: string | null | undefined) => {
    if (isDefined(value) && value.trim().length > 0) {
      lines.push(`${label}: ${noteValue(value)}`);
    }
  };

  add('Status', view.status);
  add('Date', view.move_date);
  add('Arrival', view.arrival);

  if (view.route !== null) {
    add('Route', `${view.route.from_city ?? '?'} → ${view.route.to_city ?? '?'}`);
  }

  add('Size', view.size);

  if (view.has_additional_details !== null) {
    add('Additional details', view.has_additional_details ? 'yes' : 'no');
  }

  add('Source', view.source);

  if (event.name === 'cancelled') {
    add('Cancellation reason', view.cancellation_reason);
  }

  add('Phone as typed', view.contact.phone === null ? view.contact.phone_as_typed : null);
  // Already checked against the tenant's allowed admin hosts; not escaped,
  // so it stays a link.
  if (isDefined(view.admin_url)) {
    lines.push(`Details: <${view.admin_url}>`);
  }
  add(CUSTOMER_LABEL, view.customer);
  add('Lead', view.lead);
  add('Recorded by', event.actor);
  add('At', event.occurredAt);

  if (isDefined(stageLine)) {
    lines.push(stageLine);
  }

  return lines.join('\n');
};

const MOVE_OPEN_LINE =
  'Another lead or booking of this move is open: it is not closed.';

// A line of a note written above, by its label.
const noteLine = (markdown: string, label: string): string | undefined =>
  markdown
    .split('\n')
    .find((line) => line.startsWith(`${label}: `))
    ?.slice(label.length + 2);

const BOOKING_NOTE_TITLES: ReadonlySet<string> = new Set(Object.values(NOTE_TITLE_FOR_EVENT));
const EVENT_NOTE_TITLES: ReadonlySet<string> = new Set([
  ...BOOKING_NOTE_TITLES,
  MOVE_REOPENED_NOTE_TITLE,
  ...Object.values(NOTE_TITLE_FOR_LEAD_EVENT),
]);

const ENDED_STATUSES: ReadonlySet<string> = new Set(ENDING_EVENTS);

// Stages a move can go on from. Not the review: it was of the booking that
// ended, and there is nothing left to review.
const isOpenStage = (stage: string): boolean =>
  ![WON_STAGE, LEAD_CLOSED_STAGE, BOOKING_REVIEW_STAGE].includes(stage);

// A business request's own facts, for its note and its task: who to contact
// and what they asked for. Values go through noteValue like every other.
const businessLines = (view: LeadView): [string, string | null][] => {
  if (view.kind !== 'b2b_request') {
    return [];
  }

  const company =
    view.company === null
      ? null
      : [view.company.name, view.company.business_id].filter(isDefined).join(', ');
  const range =
    view.price_range === null
      ? null
      : `${view.price_range.low}–${view.price_range.high} ${view.price_range.currency}` +
        (view.price_range.vat_included ? '' : ', VAT excluded');
  const inspection =
    view.inspection === null
      ? null
      : [view.inspection.date, view.inspection.window].filter(isDefined).join(', ');

  return [
    ['Company', company],
    ['Contact', view.contact.name],
    ['Email', view.contact.email],
    ['Phone', view.contact.phone],
    ['Price range', range],
    ['Inspection requested', inspection],
  ];
};

export const businessTaskBody = (event: LeadEvent, view: LeadView): string => {
  const lines: string[] = [`Lead: ${noteValue(event.lead.reference)}`];

  businessLines(view).forEach(([label, value]) => {
    if (isDefined(value) && value.trim().length > 0) {
      lines.push(`${label}: ${noteValue(value)}`);
    }
  });

  return lines.join('\n');
};

// The company as businessTaskBody wrote it: "Company: <name>, <business ID>",
// either part possibly missing.
export const companyInTaskBody = (markdown: unknown): LeadView['company'] => {
  const line = typeof markdown === 'string' ? /^Company: (.+)$/m.exec(markdown)?.[1] : undefined;

  if (!isDefined(line)) {
    return null;
  }

  const text = line.replace(/\\(.)/g, '$1').trim();
  const businessId = /(?:^|, )(\d{6,7}-\d)$/.exec(text);

  return businessId === null
    ? { name: text, business_id: null }
    : { name: text.slice(0, businessId.index) || null, business_id: businessId[1] };
};

const MARKETING_CONSENT_LABEL: Record<NonNullable<LeadView['marketing_consent']>, string> = {
  granted: 'granted',
  denied: 'denied',
  not_asked: 'not asked',
};

export const leadNoteBody = (
  event: LeadEvent,
  view: LeadView,
  stageLine?: string,
): string => {
  const lines: string[] = [`Lead: ${noteValue(event.lead.reference)}`];
  const add = (label: string, value: string | null | undefined) => {
    if (isDefined(value) && value.trim().length > 0) {
      lines.push(`${label}: ${noteValue(value)}`);
    }
  };

  add('Status', view.status);
  add('Outcome', event.outcome);
  add(CUSTOMER_LABEL, view.customer);
  businessLines(view).forEach(([label, value]) => add(label, value));
  add('Date', view.move_date);

  // What the opportunity's amount is compared with when a newer lead comes.
  if (isDefined(event.opportunityLead) && view.quoted_price !== null) {
    add('Price', `${view.quoted_price.amount} ${view.quoted_price.currency}`);
  }

  if (view.route !== null) {
    add('Route', `${view.route.from_city ?? '?'} → ${view.route.to_city ?? '?'}`);
  }

  add('Size', view.size);

  if (view.has_additional_details !== null) {
    add('Additional details', view.has_additional_details ? 'yes' : 'no');
  }

  if (view.open_count !== null) {
    add('Opened', String(view.open_count));
  }

  if (view.marketing_consent !== null) {
    add('Marketing consent', MARKETING_CONSENT_LABEL[view.marketing_consent]);
  }

  add('Booking', view.booking);
  add('Recorded by', event.actor);
  add('At', event.occurredAt);

  if (isDefined(stageLine)) {
    lines.push(stageLine);
  }

  return lines.join('\n');
};

// Whether the customer's request not to be contacted is on their record.
type DoNotContactMark = 'marked' | 'no_contact' | 'no_field';

const DO_NOT_CONTACT_LINE: Record<DoNotContactMark, string> = {
  marked: 'The customer asked not to be contacted. The contact is marked "Do not contact".',
  no_contact:
    'The customer asked not to be contacted. There is no contact record to mark: keep to it by hand.',
  no_field:
    'The customer asked not to be contacted. The contact could not be marked: keep to it by hand.',
};

const hasText = (value: string | null): value is string =>
  isDefined(value) && stripInvisible(value).length > 0;

const STAGE_LEFT_LINE =
  'The lead was closed as lost, but this arrived more than a day later. The stage was not changed: move it by hand if it still applies.';

export const closingNoteBody = (
  { note, closed_at: closedAt }: LeadClosing,
  mark: DoNotContactMark | undefined,
  isStageLeft: boolean,
): string =>
  [
    ...(hasText(note) ? [quotedText(note)] : []),
    ...(isDefined(mark) ? [DO_NOT_CONTACT_LINE[mark]] : []),
    ...(isStageLeft ? [STAGE_LEFT_LINE] : []),
    `Closed at: ${closedAt}`,
  ].join('\n\n');

// The stage of an open lead. An agreement lead has seen its price; one whose
// quote was saved is where a reserved booking is; a business request waits for
// a person to call.
const openLeadStage = (event: LeadEvent, view: LeadView): string => {
  if (view.kind === 'b2b_request') {
    return BUSINESS_REQUEST_OPEN_STAGE;
  }

  if (view.kind === 'partner_request') {
    return PARTNER_REQUEST_OPEN_STAGE;
  }

  return event.name === 'quote_saved' ? LEAD_QUOTE_SAVED_STAGE : LEAD_OPEN_STAGE;
};

// The stage a lead starts in when its opportunity does not exist yet. A
// business can decline its own request, which no closed event reports; a
// partner's may have been declined before its event came.
const newLeadStage = (event: LeadEvent, view: LeadView): string | undefined => {
  if (view.status === 'converted') {
    return undefined;
  }

  if (event.isOpportunityOpen === true) {
    return openLeadStage(event, view);
  }

  return view.status === 'closed' &&
    (event.outcome === 'lost' ||
      event.name === 'b2b_requested' ||
      event.name === 'partner_requested')
    ? LEAD_CLOSED_STAGE
    : openLeadStage(event, view);
};

// What a person decided about the lead, while the view still agrees: a late
// event must not undo a newer decision.
const leadDecision = (
  event: LeadEvent,
  view: LeadView,
): LeadDecision | undefined => {
  if (event.name === 'closed' && view.status === 'closed') {
    return event.outcome === 'lost' && event.isOpportunityOpen === true
      ? undefined
      : event.outcome;
  }

  return event.name === 'reopened' && view.status === 'open' ? 'reopened' : undefined;
};

type LeadDecision = LeadOutcome | 'reopened';

// The stage to write, and the marker its note ends with.
type StageChange = { stage?: string; line?: string };

type PartnerCompany = { id: string; name: string | null };

// What one event writes to one opportunity.
type OpportunityWrite = {
  opportunityId: string;
  module: BookingModule;
  view: DealView;
  // Whose the opportunity is, for its name beside the module and the date; by
  // default the contact.
  namedAfter?: string | null;
  // The business that asked, for a business request: its contact and its
  // opportunity belong to a company record.
  company?: LeadView['company'];
  // A partner's company, which the CRM has: null when it is gone or not named.
  // Set, nobody is made a contact.
  partner?: PartnerCompany | null;
  // undefined: this event leaves the stage alone.
  stage: string | undefined;
  // The stage of an opportunity this event creates, when it is another one.
  stageWhenNew?: string;
  // Only a person's decision closes a lead or opens it again.
  decision?: { kind: LeadDecision; openStage: string };
  // A lead of a move whose leads are one opportunity, and the first of them.
  joined?: { lead: string; firstLead: string; occurredAt: string };
  reopensLost?: boolean;
  // Whether this event leaves the stage it finds alone. The write then holds
  // only while the opportunity is still in the stage that was asked about.
  keepsStage?: (current: string) => boolean | Promise<boolean>;
  noteId: string;
  noteTitle: string;
  noteBody: (stageLine: string | undefined) => string;
};

const partnerWrite = (
  partner: PartnerCompany | null,
): Pick<OpportunityWrite, 'namedAfter' | 'partner'> => ({
  namedAfter: partner?.name ?? null,
  partner,
});

const nameOn = (
  { module, view, namedAfter }: OpportunityWrite,
  date: string | null,
): string =>
  opportunityName(module, date, namedAfter === undefined ? view.contact.name : namedAfter);

const isSameAmount = (left: unknown, right: unknown): boolean => {
  const [one, other] = [left, right] as ({ amountMicros?: unknown; currencyCode?: unknown } | null)[];

  return (
    isDefined(one) &&
    isDefined(other) &&
    Number(one.amountMicros) === Number(other.amountMicros) &&
    one.currencyCode === other.currencyCode
  );
};

@Injectable()
export class BookingCrmWriterService {
  private readonly logger = new Logger(BookingCrmWriterService.name);

  constructor(
    private readonly workspaceOrmManager: WorkspaceOrmManager,
    private readonly salesFieldsService: SalesFieldsService,
  ) {}

  async write(
    workspaceId: string,
    event: BookingEvent,
    view: BookingView,
  ): Promise<BookingWriteResult> {
    // Before the workspace context, which reads the fields once.
    if (isDefined(view.customer)) {
      await this.salesFieldsService.ensureForWorkspace(workspaceId, PARTNER_REQUEST_FIELDS);
    }

    return this.workspaceOrmManager.executeInWorkspaceContext(
      async () => this.writeInWorkspace(event, view),
      buildSystemAuthContext(workspaceId),
    );
  }

  async writeLead(
    workspaceId: string,
    event: LeadEvent,
    view: LeadView,
  ): Promise<BookingWriteResult> {
    // A workspace provisioned before the mark existed gets it now: the
    // customer's request is not lost for want of a field. Before the workspace
    // context, which reads the fields once.
    if (event.name === 'closed' && view.closing?.do_not_contact === true) {
      await this.salesFieldsService.ensureForWorkspace(workspaceId);
    }

    if (event.isPartnerRequest || view.kind === 'partner_request') {
      await this.salesFieldsService.ensureForWorkspace(workspaceId, PARTNER_REQUEST_FIELDS);
    }

    return this.workspaceOrmManager.executeInWorkspaceContext(
      async () => this.writeLeadInWorkspace(event, view),
      buildSystemAuthContext(workspaceId),
    );
  }

  private opportunities() {
    return this.workspaceOrmManager.getRepository(OpportunityWorkspaceEntity, {
      shouldBypassPermissionChecks: true,
    });
  }

  private findOpportunity(id: string) {
    return this.opportunities().findOne({ where: { id }, withDeleted: true });
  }

  // The opportunity a booking event writes to. The booking's own, if it has
  // one; otherwise that of the lead it converted from (found or to be
  // created), so a lead and its booking stay one record; otherwise its own.
  // The lead comes from the booking view only: the event's data.lead is a
  // cross-check (the controller refuses a mismatch), never the link itself.
  // Which lead began the move only the event says.
  // A lead opportunity a person trashed is not followed: the booking goes to
  // the one its own lead has, or falls back to its own, rather than
  // disappearing into the trash with it.
  private async opportunityForBooking(
    event: BookingEvent,
    view: BookingView,
  ): Promise<string> {
    const bookingOpportunityId = opportunityIdForBooking(event.booking.reference);
    const lead = parseLeadReference(view.lead);

    if (
      !isDefined(lead) ||
      lead.tenantId !== event.booking.tenantId ||
      lead.module !== event.booking.module
    ) {
      return bookingOpportunityId;
    }

    if (isDefined(await this.findOpportunity(bookingOpportunityId))) {
      return bookingOpportunityId;
    }

    const leadOpportunityId = opportunityIdForLead(
      (event.opportunityLead ?? lead).reference,
    );

    if (!(await this.isTrashed(leadOpportunityId))) {
      return leadOpportunityId;
    }

    const ownLeadOpportunityId = opportunityIdForLead(lead.reference);
    const ownLeadOpportunity = await this.findOpportunity(ownLeadOpportunityId);

    return isDefined(ownLeadOpportunity) && !isDefined(ownLeadOpportunity.deletedAt)
      ? ownLeadOpportunityId
      : bookingOpportunityId;
  }

  // That of the move's first lead. When a person trashed it, a lead that
  // continues the move gets its own: a customer who comes back is not lost in
  // the trash.
  private async opportunityForLead({ lead, opportunityLead }: LeadEvent): Promise<string> {
    const ownId = opportunityIdForLead(lead.reference);
    const firstId = opportunityIdForLead((opportunityLead ?? lead).reference);

    return firstId !== ownId && (await this.isTrashed(firstId)) ? ownId : firstId;
  }

  private async isTrashed(opportunityId: string): Promise<boolean> {
    return isDefined((await this.findOpportunity(opportunityId))?.deletedAt);
  }

  // By what was stored when it was written here, also on one in the trash.
  private async isStoredAsPartnerRequest(opportunityIds: string[]): Promise<boolean> {
    for (const id of new Set(opportunityIds)) {
      if (isPartnerOpportunity(await this.findOpportunity(id))) {
        return true;
      }
    }

    return false;
  }

  // By its id only, and never made: a partner's company is set up by people.
  private async findPartnerCompany(
    customer: string | null | undefined,
    tenantId: string,
  ): Promise<PartnerCompany | null> {
    const reference = parseCompanyReference(customer);

    if (!isDefined(reference)) {
      return null;
    }

    const company =
      reference.tenantId === tenantId
        ? await this.companies().findOne({ where: { id: reference.companyId } })
        : null;

    if (!isDefined(company)) {
      this.logger.warn(`Partner company ${reference.companyId} is not in the CRM`);

      return null;
    }

    return { id: company.id, name: company.name ?? null };
  }

  private async writeInWorkspace(
    event: BookingEvent,
    bookingView: BookingView,
  ): Promise<BookingWriteResult> {
    const opportunityId = await this.opportunityForBooking(event, bookingView);
    const isPartnerRequest =
      isDefined(bookingView.customer) ||
      (await this.isStoredAsPartnerRequest([
        opportunityId,
        ...(isDefined(bookingView.lead) ? [opportunityIdForLead(bookingView.lead)] : []),
        ...(isDefined(event.opportunityLead)
          ? [opportunityIdForLead(event.opportunityLead.reference)]
          : []),
      ]));
    const view = isPartnerRequest ? withoutRecipient.booking(bookingView) : bookingView;
    const partner = isPartnerRequest
      ? await this.findPartnerCompany(view.customer, event.booking.tenantId)
      : undefined;
    // From the booking's status now, never from the event's name, and only
    // for an event that changes the status: a reschedule or a completion
    // leaves the stage as people keep it.
    const derivedStage = STATUS_CHANGING_EVENTS.has(event.name)
      ? stageForStatus(view.status)
      : undefined;
    const isMoveOpen = event.isOpportunityOpen === true;
    const hasEnded = ENDED_STATUSES.has(view.status ?? '');
    // Of a move, an older event of a booking that has ended decides nothing:
    // only the event of its end says whether the move lives on.
    const isLeftToItsEnd =
      isDefined(event.opportunityLead) && hasEnded && !ENDING_EVENTS.has(event.name);
    // One note per event: a redelivered event finds its note already there.
    const noteId = stableId(`${event.booking.reference}#${event.id}`);

    const result = await this.writeOpportunity({
      opportunityId,
      module: event.booking.module,
      view,
      ...(partner === undefined ? {} : partnerWrite(partner)),
      stage: isMoveOpen || isLeftToItsEnd ? undefined : derivedStage,
      stageWhenNew: hasEnded && (isMoveOpen || isLeftToItsEnd) ? LEAD_OPEN_STAGE : derivedStage,
      // Another booking of the move won it, and this one does not end it.
      ...(isDefined(event.opportunityLead) && !ENDING_EVENTS.has(event.name)
        ? {
            keepsStage: async (current: string) =>
              current === WON_STAGE &&
              derivedStage !== WON_STAGE &&
              (await this.isWonByAnother(opportunityId, event.booking.reference)),
          }
        : {}),
      noteId,
      noteTitle: NOTE_TITLE_FOR_EVENT[event.name],
      noteBody: (stageLine) =>
        [
          noteBody(event, view, stageLine),
          ...(isMoveOpen ? [MOVE_OPEN_LINE] : []),
          ...(partner === null && isDefined(view.customer) ? [PARTNER_NOT_FOUND_LINE] : []),
        ].join('\n'),
    });

    return isMoveOpen && hasEnded && (await this.reopenUnbookedMove(opportunityId, event, noteId))
      ? { ...result, stageApplied: true }
      : result;
  }

  // A move whose only booking ended is not won, though a lead of it is open;
  // nor does it wait for the review of that booking.
  // After the event's own note: of two bookings that end at once, the later
  // one to ask then sees that both have.
  private async reopenUnbookedMove(
    opportunityId: string,
    event: BookingEvent,
    eventNoteId: string,
  ): Promise<boolean> {
    const noteId = stableId(`${eventNoteId}#reopened`);
    const opportunity = await this.findOpportunity(opportunityId);

    if (
      !isDefined(opportunity) ||
      isDefined(opportunity.deletedAt) ||
      ![WON_STAGE, BOOKING_REVIEW_STAGE].includes(opportunity.stage) ||
      // Not set by a booking, or by a person since.
      (await this.previousBookingStage(opportunityId))?.stage !== opportunity.stage ||
      (await this.hasNote(noteId))
    ) {
      return false;
    }

    const notes = await this.eventNotes(opportunityId);
    const statuses = new Map<string, string | undefined>();

    for (const { title, markdown } of notes) {
      const booking = noteLine(markdown, 'Booking');

      // The newest note of each has its status of now.
      if (BOOKING_NOTE_TITLES.has(title) && isDefined(booking) && !statuses.has(booking)) {
        statuses.set(booking, noteLine(markdown, 'Status')?.replace(/\\(.)/g, '$1'));
      }
    }

    statuses.delete(noteValue(event.booking.reference));

    const others = [...statuses.values()].map((status) => stageForStatus(status ?? null));

    // What another booking is, if there is one: a win, or waiting for staff.
    const stage =
      [WON_STAGE, BOOKING_REVIEW_STAGE].find((booked) => others.includes(booked)) ??
      this.stageBeforeBooking(notes);

    if (stage === opportunity.stage) {
      return false;
    }

    return this.tryWithStage(stage, (stageField) =>
      this.workspaceOrmManager.runInWorkspaceTransaction(async (transactionScope) => {
        if (isDefined(stageField.stage)) {
          const { affected } = await transactionScope
            .getRepository<OpportunityWorkspaceEntity>('opportunity', {
              shouldBypassPermissionChecks: true,
            })
            .update({ id: opportunityId, stage: opportunity.stage }, stageField);

          if (affected === 0) {
            throw new Error('The opportunity was moved while its booking was being ended');
          }
        }

        await this.addNote(
          {
            opportunityId,
            noteId,
            noteTitle: MOVE_REOPENED_NOTE_TITLE,
            noteBody: (stageLine) =>
              ['The booking this stage came from ended, and the move is still open.', stageLine]
                .filter(isDefined)
                .join('\n'),
          },
          isDefined(stageField.stage)
            ? stageSetLine(stage)
            : stageNotAvailableLine(stage, opportunity.stage),
          {
            notes: transactionScope.getRepository<NoteWorkspaceEntity>('note', {
              shouldBypassPermissionChecks: true,
            }),
            noteTargets: transactionScope.getRepository<NoteTargetWorkspaceEntity>('noteTarget', {
              shouldBypassPermissionChecks: true,
            }),
          },
        );
      }),
    );
  }

  // As the note of the booking tells, or else the last open one before it.
  private stageBeforeBooking(notes: { markdown: string }[]): string {
    for (const { markdown } of notes) {
      const stage = parseStageBeforeBooking(markdown) ?? parseStageMarker(markdown)?.stage;

      if (isDefined(stage) && isOpenStage(stage)) {
        return stage;
      }
    }

    return LEAD_OPEN_STAGE;
  }

  private async writeLeadInWorkspace(
    event: LeadEvent,
    leadView: LeadView,
  ): Promise<BookingWriteResult> {
    const opportunityLead = (event.opportunityLead ?? event.lead).reference;
    let opportunityId = await this.opportunityForLead(event);
    const converted = parseBookingReference(leadView.booking);

    // A lead whose booking already has an opportunity of its own (the
    // booking came first): the lead's events go there, never to a second one.
    if (
      isDefined(converted) &&
      converted.tenantId === event.lead.tenantId &&
      converted.module === event.lead.module &&
      !isDefined(await this.findOpportunity(opportunityId))
    ) {
      const bookingOpportunityId = opportunityIdForBooking(converted.reference);

      if (isDefined(await this.findOpportunity(bookingOpportunityId))) {
        opportunityId = bookingOpportunityId;
      }
    }

    const view =
      event.isPartnerRequest ||
      leadView.kind === 'partner_request' ||
      (await this.isStoredAsPartnerRequest([opportunityId, opportunityIdForLead(opportunityLead)]))
        ? withoutRecipient.lead(leadView, leadView.customer ?? event.customer?.reference ?? null)
        : leadView;

    if (event.name === 'closed' && isDefined(view.closing)) {
      // An old closing, or the same one sent again as a new event: its stage is
      // settled, and people may have moved, trashed or purged the opportunity
      // since. An old one may have left no trace here to tell it by.
      const isOld =
        Date.now() - Date.parse(view.closing.closed_at) > SETTLED_CLOSING_AGE_MILLISECONDS;
      const isHandled = await this.isClosingHandled(opportunityId, event, view.closing);
      const result = isOld || isHandled
        ? { opportunityId, personId: null, created: false, stageApplied: false }
        : await this.writeLeadEvent(opportunityId, event, view);

      await this.recordClosing(opportunityId, event, view, view.closing, {
        isOld,
        isLossSkipped: isOld && !isHandled && leadDecision(event, view) === 'lost',
      });

      return result;
    }

    if (event.name === 'closed' && view.closing === null) {
      this.logger.warn(
        `Lead event ${event.id}: the booking service no longer has the closing; no closing note`,
      );
    }

    return this.writeLeadEvent(opportunityId, event, view);
  }

  private async writeLeadEvent(
    opportunityId: string,
    event: LeadEvent,
    view: LeadView,
  ): Promise<BookingWriteResult> {
    const isBusinessRequest = event.name === 'b2b_requested' && view.kind === 'b2b_request';
    const isDecision = event.name === 'closed' || event.name === 'reopened';
    const decision = leadDecision(event, view);
    const isContinued =
      isDefined(event.opportunityLead) &&
      event.opportunityLead.reference !== event.lead.reference;
    const partner =
      view.kind === 'partner_request'
        ? await this.findPartnerCompany(view.customer, event.lead.tenantId)
        : undefined;
    const result = await this.writeOpportunity({
      opportunityId,
      module: event.lead.module,
      view,
      ...(isBusinessRequest
        ? { namedAfter: view.company?.name ?? view.contact.name }
        : {}),
      // Whatever the event: the company belongs to the request.
      ...(view.kind === 'b2b_request' ? { company: view.company } : {}),
      ...(partner === undefined ? {} : partnerWrite(partner)),
      ...(isDefined(event.opportunityLead)
        ? {
            joined: {
              lead: event.lead.reference,
              firstLead: event.opportunityLead.reference,
              occurredAt: event.occurredAt,
            },
          }
        : {}),
      // Somebody gave the sale up, and then the customer went on with it.
      reopensLost:
        isContinued && (event.name === 'agreement_opened' || event.name === 'quote_saved'),
      // Booked from another of its leads: this one being looked at again does
      // not undo that.
      ...(isDefined(event.opportunityLead)
        ? {
            keepsStage: (current: string) =>
              current === WON_STAGE || current === BOOKING_REVIEW_STAGE,
          }
        : {}),
      // A partner's request sets it only at the start: read from its event alone
      // it is always open, and sent again it would undo a decline.
      stage:
        view.status === 'open' && !isDecision && event.name !== 'partner_requested'
          ? openLeadStage(event, view)
          : undefined,
      stageWhenNew: newLeadStage(event, view),
      ...(isDefined(decision)
        ? { decision: { kind: decision, openStage: openLeadStage(event, view) } }
        : {}),
      noteId: stableId(`${event.lead.reference}#${event.id}`),
      noteTitle: NOTE_TITLE_FOR_LEAD_EVENT[event.name],
      noteBody: (stageLine) =>
        [
          leadNoteBody(event, view, stageLine),
          ...(event.isOpportunityOpen === true && event.outcome === 'lost' ? [MOVE_OPEN_LINE] : []),
          ...(partner === null && isDefined(view.customer) ? [PARTNER_NOT_FOUND_LINE] : []),
        ].join('\n'),
    });

    if (isBusinessRequest) {
      await this.ensureBusinessTask(event, view, result.opportunityId);
    }

    return result;
  }

  // The notes of the opportunity's events, the newest first. Also trashed ones:
  // what they tell of happened.
  private async eventNotes(
    opportunityId: string,
  ): Promise<{ title: string; markdown: string }[]> {
    const targets = await this.workspaceOrmManager
      .getRepository(NoteTargetWorkspaceEntity, { shouldBypassPermissionChecks: true })
      .find({
        where: { targetOpportunityId: opportunityId },
        relations: ['note'],
        order: { createdAt: 'DESC' },
        withDeleted: true,
      });

    return targets.flatMap((target) => {
      const { note } = target as {
        note?: { title?: string | null; bodyV2?: { markdown?: unknown } | null } | null;
      };
      const title = note?.title;
      const markdown = note?.bodyV2?.markdown;

      return isDefined(title) && EVENT_NOTE_TITLES.has(title) && typeof markdown === 'string'
        ? [{ title, markdown }]
        : [];
    });
  }

  // Whether an event told of this closing before. The time of a closing's own
  // event is the time of the closing, and its note carries it. Two leads of a
  // move can be closed at once.
  private async isClosingHandled(
    opportunityId: string,
    { lead }: LeadEvent,
    closing: LeadClosing,
  ): Promise<boolean> {
    return (await this.eventNotes(opportunityId)).some(
      ({ title, markdown }) =>
        title === NOTE_TITLE_FOR_LEAD_EVENT.closed &&
        noteLine(markdown, 'Lead') === lead.reference &&
        Date.parse(noteLine(markdown, 'At') ?? '') === Date.parse(closing.closed_at),
    );
  }

  private async isWonByAnother(opportunityId: string, booking: string): Promise<boolean> {
    const won = (await this.eventNotes(opportunityId)).find(
      ({ markdown }) => parseStageMarker(markdown)?.stage === WON_STAGE,
    );
    const winner = isDefined(won) ? noteLine(won.markdown, 'Booking') : undefined;

    return isDefined(winner) && winner !== noteValue(booking);
  }

  // The date, the name and the price of the newest lead, each only while the
  // opportunity still has one that an event brought: what a person wrote stays.
  private async fieldsOfNewestLead(
    write: OpportunityWrite,
    { lead, firstLead, occurredAt }: NonNullable<OpportunityWrite['joined']>,
    existing: OpportunityWorkspaceEntity,
  ): Promise<Record<string, unknown>> {
    const stated = (await this.eventNotes(write.opportunityId)).map(({ markdown }) => ({
      lead: noteLine(markdown, 'Lead'),
      at: Date.parse(noteLine(markdown, 'At') ?? ''),
      date: noteLine(markdown, 'Date'),
      price: noteLine(markdown, 'Price')?.split(' '),
    }));
    const beganAt = (reference: string): number =>
      Math.min(
        ...stated.filter((note) => note.lead === reference && !Number.isNaN(note.at)).map(({ at }) => at),
        ...(reference === lead ? [Date.parse(occurredAt)] : []),
      );
    const others = new Set(
      stated.map((note) => note.lead).filter(isDefined).filter((other) => other !== lead),
    );

    // The first is the oldest, whichever was heard of first.
    if (
      [...others].some(
        (other) => lead === firstLead || (other !== firstLead && beganAt(other) > beganAt(lead)),
      )
    ) {
      return {};
    }

    const fields: Record<string, unknown> = {};
    const { view } = write;
    const dates = stated.map(({ date }) => date ?? null);
    const closesAt = isDefined(existing.closeDate) ? new Date(existing.closeDate).getTime() : null;
    const name = nameOn(write, view.move_date);
    const amount = amountMicros(view);

    if (name !== existing.name && dates.some((date) => nameOn(write, date) === existing.name)) {
      fields.name = name;
    }

    if (
      isDefined(view.move_date) &&
      closesAt !== null &&
      dates.some((date) => date !== null && Date.parse(date) === closesAt) &&
      Date.parse(view.move_date) !== closesAt
    ) {
      fields.closeDate = new Date(view.move_date);
    }

    if (
      amount !== null &&
      !isSameAmount(existing.amount, amount) &&
      stated.some(
        ({ price }) =>
          isDefined(price) &&
          isSameAmount(existing.amount, {
            amountMicros: Math.round(Number(price[0]) * 1_000_000),
            currencyCode: price[1],
          }),
      )
    ) {
      fields.amount = amount;
    }

    return fields;
  }

  // What staff wrote when they closed the lead, once per closing whatever
  // event told of it. The note is written last: once it is there the closing
  // is done with, and a later event never marks a contact again that a person
  // has cleared. The booking service lets go of the closing once the event has
  // succeeded, so whatever could not be written must fail here.
  private async recordClosing(
    opportunityId: string,
    event: LeadEvent,
    view: LeadView,
    closing: LeadClosing,
    { isOld, isLossSkipped }: { isOld: boolean; isLossSkipped: boolean },
  ): Promise<void> {
    const hasContent = hasText(closing.note) || closing.do_not_contact;

    if (!hasContent && !isLossSkipped) {
      return;
    }

    const noteId = stableId(`${event.lead.reference}#closing#${closing.closed_at}`);

    if (await this.hasNote(noteId)) {
      return;
    }

    const opportunity = await this.findOpportunity(opportunityId);

    // An old closing makes no opportunity: the lead never had one, or a person
    // purged it.
    if (!isDefined(opportunity) && !isOld) {
      throw new Error('The opportunity went away while its closing was being written');
    }

    const isVisible = isDefined(opportunity) && !isDefined(opportunity.deletedAt);
    // Still open though its lead was lost: said in the note, or nobody would
    // know.
    const isStageLeft =
      isLossSkipped &&
      isVisible &&
      opportunity.stage !== LEAD_CLOSED_STAGE &&
      opportunity.stage !== WON_STAGE;

    if (!hasContent && !isStageLeft) {
      return;
    }

    if (isStageLeft) {
      this.logger.warn(
        `Lead event ${event.id}: lead ${event.lead.leadId} was closed as lost more than a day ago; the stage of opportunity ${opportunityId} was not changed`,
      );
    }

    // The opportunity's contact, and the lead's own customer when people made
    // somebody else the contact. Also from the trash: a person restored later
    // still asked not to be contacted.
    // A partner's people did not ask it: whoever did is not in the CRM.
    const people = [
      isDefined(opportunity?.pointOfContactId) && view.kind !== 'partner_request'
        ? await this.people().findOne({
            where: { id: opportunity.pointOfContactId },
            withDeleted: true,
          })
        : null,
      await this.findPersonByEmail(view.contact.email),
    ].filter(isDefined);
    const mark = closing.do_not_contact
      ? await this.markDoNotContact([...new Set(people.map(({ id }) => id))])
      : undefined;
    const liveContact = people.find(({ deletedAt }) => !isDefined(deletedAt));
    // Without an opportunity people see, the note is on the contact too; with
    // none at all, on a trashed contact rather than nowhere.
    const contact = isVisible
      ? undefined
      : (liveContact ?? (isDefined(opportunity) ? undefined : people[0]));

    if (!isDefined(opportunity) && !isDefined(contact)) {
      this.logger.error(
        `Lead event ${event.id}: the closing of lead ${event.lead.leadId} was not written: opportunity ${opportunityId} and its contact are gone`,
      );

      return;
    }

    if (!isVisible && !isDefined(liveContact)) {
      this.logger.warn(
        `Lead event ${event.id}: the closing of lead ${event.lead.leadId} is on no record people see (opportunity ${opportunityId})`,
      );
    }

    // Both or neither: a note without its record would count as written.
    await this.workspaceOrmManager.runInWorkspaceTransaction(async (transactionScope) => {
      const noteTargets = transactionScope.getRepository<NoteTargetWorkspaceEntity>('noteTarget', {
        shouldBypassPermissionChecks: true,
      });

      await transactionScope
        .getRepository<NoteWorkspaceEntity>('note', { shouldBypassPermissionChecks: true })
        .insert(
          {
            id: noteId,
            title: CLOSING_NOTE_TITLE,
            bodyV2: { blocknote: null, markdown: closingNoteBody(closing, mark, isStageLeft) },
            position: 0,
            createdBy: CREATED_BY,
          },
          { onConflictDoNothing: true },
        );

      if (isDefined(opportunity)) {
        await noteTargets.insert(
          { id: stableId(`${noteId}#target`), noteId, targetOpportunityId: opportunityId },
          { onConflictDoNothing: true },
        );
      }

      if (isDefined(contact)) {
        await noteTargets.insert(
          { id: stableId(`${noteId}#person`), noteId, targetPersonId: contact.id },
          { onConflictDoNothing: true },
        );
      }
    });
  }

  // Only ever sets the mark: a person clears it.
  private async markDoNotContact(personIds: string[]): Promise<DoNotContactMark> {
    if (personIds.length === 0) {
      return 'no_contact';
    }

    const personRepository = this.people();
    const type = this.fieldType(personRepository, 'person', PERSON_DO_NOT_CONTACT_FIELD);

    // It was added a moment ago: the metadata read here is older. Tried again.
    if (!isDefined(type)) {
      throw new Error(`person.${PERSON_DO_NOT_CONTACT_FIELD} is not there yet`);
    }

    // Trying again would not help: a person has to settle the field.
    if (type !== FieldMetadataType.BOOLEAN) {
      this.logger.error(
        `A contact could not be marked: person.${PERSON_DO_NOT_CONTACT_FIELD} is ${type}, not a yes/no field`,
      );

      return 'no_field';
    }

    for (const personId of personIds) {
      const { affected } = await personRepository.update(personId, {
        [PERSON_DO_NOT_CONTACT_FIELD]: true,
      });

      if (affected === 0) {
        throw new Error('A contact could not be marked');
      }
    }

    return 'marked';
  }

  // One follow-up task per business request: its id is derived from the
  // lead, so a replay finds it (also once done or trashed: never a second).
  // None for an opportunity a person trashed.
  private async ensureBusinessTask(
    event: LeadEvent,
    view: LeadView,
    opportunityId: string,
  ): Promise<void> {
    const opportunity = await this.findOpportunity(opportunityId);

    if (!isDefined(opportunity) || isDefined(opportunity.deletedAt)) {
      return;
    }

    const taskRepository = this.workspaceOrmManager.getRepository(TaskWorkspaceEntity, {
      shouldBypassPermissionChecks: true,
    });
    const taskTargetRepository = this.workspaceOrmManager.getRepository(
      TaskTargetWorkspaceEntity,
      { shouldBypassPermissionChecks: true },
    );
    const taskId = stableId(`${event.lead.reference}#task`);
    const position = ((await taskRepository.maximum('position', undefined)) ?? 0) + 1;

    await taskRepository.insert(
      {
        id: taskId,
        title: BUSINESS_REQUEST_TASK_TITLE,
        bodyV2: { blocknote: null, markdown: businessTaskBody(event, view) },
        status: 'TODO',
        position,
        createdBy: CREATED_BY,
      },
      { onConflictDoNothing: true },
    );
    await taskTargetRepository.insert(
      {
        id: stableId(`${taskId}#target`),
        taskId,
        targetOpportunityId: opportunityId,
      },
      { onConflictDoNothing: true },
    );
  }

  private async writeOpportunity(
    write: OpportunityWrite,
  ): Promise<BookingWriteResult> {
    const { opportunityId, view } = write;
    const opportunityRepository = this.opportunities();
    const existing = await this.findOpportunity(opportunityId);

    // A person deleted this opportunity: the booking keeps its history, but
    // nothing is put back here, and no Person is created for it either.
    if (isDefined(existing) && isDefined(existing.deletedAt)) {
      return {
        opportunityId,
        personId: null,
        created: false,
        stageApplied: false,
      };
    }

    const isPartner = write.partner !== undefined;
    const companyId = isPartner
      ? (write.partner?.id ?? null)
      : await this.ensureCompany(write.company ?? null);
    const personId = isPartner ? null : await this.ensurePerson(view, companyId);
    const curated = {
      ...curatedFieldsToWrite(existing ?? null, view, personId, companyId),
      ...(isPartner && !isPartnerOpportunity(existing) ? this.partnerRequestField() : {}),
      ...(isDefined(existing) && isDefined(write.joined) && !isDefined(write.decision)
        ? await this.fieldsOfNewestLead(write, write.joined, existing)
        : {}),
    };
    let created = false;
    let stageApplied: boolean;
    let stageLine: string | undefined;

    if (!isDefined(existing)) {
      const stage = write.stage ?? write.stageWhenNew;
      const position =
        ((await opportunityRepository.maximum('position', undefined)) ?? 0) + 1;
      const record = {
        id: opportunityId,
        name: nameOn(write, view.move_date),
        position,
        createdBy: CREATED_BY,
        ...curated,
      };

      stageApplied = await this.tryWithStage(stage, (stageField) =>
        opportunityRepository.insert({ ...record, ...stageField }),
      );
      created = true;

      if (isDefined(stage)) {
        stageLine = stageApplied
          ? stageSetLine(stage)
          : // The stage the database gave it instead.
            stageNotAvailableLine(stage, (await this.findOpportunity(opportunityId))?.stage);
      }
    } else {
      const change = isDefined(write.decision)
        ? await this.decisionStageChange(write, write.decision, existing.stage)
        : await this.eventStageChange(write, existing);

      stageLine = change.line;

      if (write.decision?.kind === 'lost' && isDefined(change.stage)) {
        stageApplied = await this.closeAsLost(write, change, curated, existing.stage);

        return { opportunityId, personId, created, stageApplied };
      }

      stageApplied = isDefined(write.stage) && existing.stage === write.stage;

      if (isDefined(change.stage) || Object.keys(curated).length > 0) {
        // What was decided holds for the stage that was read. One that changed
        // meanwhile may be a win: the event is then tried again.
        const isConditional = isDefined(change.stage) && isDefined(write.keepsStage);
        const applied = await this.tryWithStage(change.stage, async (stageField) => {
          const update = { ...curated, ...stageField };

          if (Object.keys(update).length > 0) {
            const { affected } = await opportunityRepository.update(
              isConditional ? { id: opportunityId, stage: existing.stage } : opportunityId,
              update,
            );

            if (isConditional && affected === 0) {
              throw new Error('The opportunity was moved while its event was being written');
            }
          }
        });

        stageApplied = stageApplied || applied;

        if (isDefined(change.stage) && !applied) {
          stageLine = stageNotAvailableLine(change.stage, existing.stage);
        }
      }
    }

    await this.addNote(write, stageLine);

    return { opportunityId, personId, created, stageApplied };
  }

  private async eventStageChange(
    write: OpportunityWrite,
    { stage: currentStage, updatedAt }: OpportunityWorkspaceEntity,
  ): Promise<StageChange> {
    // The record was last changed when somebody gave it up, or later: what the
    // customer did after that is new for certain.
    const isNewActivity =
      isDefined(write.joined) &&
      Date.parse(write.joined.occurredAt) > new Date(updatedAt).getTime();
    const { opportunityId, stage } = write;

    if (!isDefined(stage) || (await write.keepsStage?.(currentStage))) {
      return {};
    }

    // A person gave it up, unless the last event closed it.
    if (
      write.reopensLost === true &&
      currentStage === LEAD_CLOSED_STAGE &&
      (await this.previousBookingStage(opportunityId))?.stage !== LEAD_CLOSED_STAGE
    ) {
      return isNewActivity && !(await this.hasNote(write.noteId))
        ? { stage, line: stageSetLine(stage) }
        : {};
    }

    const change = await this.bookingStageChange(opportunityId, stage, currentStage);

    // Of a move only: it can outlive its booking.
    return isDefined(write.keepsStage) &&
      (change.stage === WON_STAGE || change.stage === BOOKING_REVIEW_STAGE)
      ? { ...change, line: `${change.line}\n${stageBeforeBookingLine(currentStage)}` }
      : change;
  }

  private async bookingStageChange(
    opportunityId: string,
    stage: string | undefined,
    currentStage: string,
  ): Promise<StageChange> {
    if (!isDefined(stage)) {
      return {};
    }

    // The same stage as booking derived last time: a person may have moved
    // the opportunity since, and only a real status change moves it again.
    // Unless last time the workspace could not take it and nobody has moved
    // the opportunity from where it stayed: then it is still owed. A quote
    // step moves it only from where booking left it.
    const previous = await this.previousBookingStage(opportunityId);
    const isAlreadyHandled =
      isDefined(previous) &&
      previous.keptStage !== currentStage &&
      (previous.stage === stage ||
        (previous.stage !== currentStage && isQuoteStep(previous.stage, stage)));

    return {
      line: stageSetLine(stage),
      ...(isAlreadyHandled || currentStage === stage ? {} : { stage }),
    };
  }

  // Closing as lost moves the opportunity from any stage but a won one, also
  // when booking's last stage was already the lost one. Reopening returns it
  // to where it was, only while it still stands where the closing left it, and
  // so does correcting the outcome to handled, which otherwise leaves the
  // stage alone.
  private async decisionStageChange(
    write: OpportunityWrite,
    { kind, openStage }: { kind: LeadDecision; openStage: string },
    currentStage: string,
  ): Promise<StageChange> {
    if (await this.hasNote(write.noteId)) {
      return {};
    }

    const previous = await this.previousBookingStage(write.opportunityId);
    const wasLost = previous?.stage === LEAD_CLOSED_STAGE;

    if (kind === 'lost') {
      // No marker either: booking's last stage stays the one before.
      if (currentStage === WON_STAGE) {
        return {};
      }

      const isLost = currentStage === LEAD_CLOSED_STAGE;
      const stageBefore = isLost
        ? wasLost
          ? previous?.stageBeforeClosing
          : undefined
        : currentStage;

      return {
        line: [
          stageSetLine(LEAD_CLOSED_STAGE),
          ...(isDefined(stageBefore) ? [stageBeforeClosingLine(stageBefore)] : []),
        ].join('\n'),
        ...(isLost ? {} : { stage: LEAD_CLOSED_STAGE }),
      };
    }

    if (!wasLost || (kind === 'handled' && !isDefined(previous?.stageBeforeClosing))) {
      return {};
    }

    return {
      line: stageSetLine(openStage),
      ...(currentStage === LEAD_CLOSED_STAGE
        ? { stage: previous?.stageBeforeClosing ?? openStage }
        : {}),
    };
  }

  // The stage and its note in one transaction: a retry after half of it would
  // no longer know the stage to return to. Only from the stage that was read,
  // so a win recorded meanwhile stays; the event is then tried again.
  private async closeAsLost(
    write: OpportunityWrite,
    { stage, line }: StageChange,
    curated: Record<string, unknown>,
    currentStage: string,
  ): Promise<boolean> {
    return this.tryWithStage(stage, (stageField) =>
      this.workspaceOrmManager.runInWorkspaceTransaction(async (transactionScope) => {
        const update = { ...curated, ...stageField };

        if (Object.keys(update).length > 0) {
          const { affected } = await transactionScope
            .getRepository<OpportunityWorkspaceEntity>('opportunity', {
              shouldBypassPermissionChecks: true,
            })
            .update({ id: write.opportunityId, stage: currentStage }, update);

          if (affected === 0) {
            throw new Error('The opportunity was moved while its lead was being closed');
          }
        }

        await this.addNote(
          write,
          isDefined(stageField.stage)
            ? line
            : stageNotAvailableLine(LEAD_CLOSED_STAGE, currentStage),
          {
            notes: transactionScope.getRepository<NoteWorkspaceEntity>('note', {
              shouldBypassPermissionChecks: true,
            }),
            noteTargets: transactionScope.getRepository<NoteTargetWorkspaceEntity>('noteTarget', {
              shouldBypassPermissionChecks: true,
            }),
          },
        );
      }),
    );
  }

  private async hasNote(noteId: string): Promise<boolean> {
    const note = await this.workspaceOrmManager
      .getRepository(NoteWorkspaceEntity, { shouldBypassPermissionChecks: true })
      .findOne({ where: { id: noteId }, withDeleted: true });

    return isDefined(note);
  }

  private async previousBookingStage(
    opportunityId: string,
  ): Promise<StageMarker | undefined> {
    const noteTargetRepository = this.workspaceOrmManager.getRepository(
      NoteTargetWorkspaceEntity,
      { shouldBypassPermissionChecks: true },
    );
    const targets = await noteTargetRepository.find({
      where: { targetOpportunityId: opportunityId },
      relations: ['note'],
      order: { createdAt: 'DESC' },
      take: 50,
    });

    return newestStageMarker(
      targets.map((target) => {
        const { note } = target as {
          note?: { title?: string | null; bodyV2?: { markdown?: unknown } | null } | null;
        };

        return { title: note?.title, markdown: note?.bodyV2?.markdown };
      }),
    )?.marker;
  }

  private async tryWithStage(
    stage: string | undefined,
    write: (stageField: { stage?: string }) => Promise<unknown>,
  ): Promise<boolean> {
    if (!isDefined(stage)) {
      await write({});

      return false;
    }

    try {
      await write({ stage });

      return true;
    } catch (error) {
      if (!isUnknownSelectOptionError(error)) {
        throw error;
      }

      this.logger.warn(`Stage ${stage} is not an option in this workspace; writing without it`);
      await write({});

      return false;
    }
  }

  // Business requests written before their company was linked: the company is
  // read from the request's follow-up task. Only empty links are filled in,
  // so it can run any number of times.
  async linkCompaniesOfBusinessRequests(workspaceId: string): Promise<number> {
    return this.workspaceOrmManager.executeInWorkspaceContext(async () => {
      const tasks = await this.workspaceOrmManager
        .getRepository(TaskWorkspaceEntity, { shouldBypassPermissionChecks: true })
        .find({
          where: {
            title: BUSINESS_REQUEST_TASK_TITLE,
            createdBy: { source: CREATED_BY.source, name: CREATED_BY.name },
          },
          withDeleted: true,
        });

      if (tasks.length === 0) {
        return 0;
      }

      const targets = await this.workspaceOrmManager
        .getRepository(TaskTargetWorkspaceEntity, { shouldBypassPermissionChecks: true })
        .find({ where: { taskId: In(tasks.map(({ id }) => id)) }, withDeleted: true });
      let linked = 0;

      for (const task of tasks) {
        const opportunityId = targets.find(({ taskId }) => taskId === task.id)?.targetOpportunityId;
        const company = companyInTaskBody(task.bodyV2?.markdown);
        const opportunity = isDefined(opportunityId)
          ? await this.findOpportunity(opportunityId)
          : null;

        if (
          !isDefined(company) ||
          !isDefined(opportunity) ||
          isDefined(opportunity.deletedAt) ||
          isDefined(opportunity.companyId)
        ) {
          continue;
        }

        const companyId = await this.ensureCompany(company);

        if (!isDefined(companyId)) {
          continue;
        }

        await this.opportunities().update(opportunity.id, { companyId });
        await this.linkPersonToCompany(opportunity.pointOfContactId, companyId);
        linked += 1;
      }

      return linked;
    }, buildSystemAuthContext(workspaceId));
  }

  private async linkPersonToCompany(personId: string | null, companyId: string): Promise<void> {
    if (!isDefined(personId)) {
      return;
    }

    const personRepository = this.people();
    const person = await personRepository.findOne({ where: { id: personId } });

    if (isDefined(person) && !isDefined(person.companyId)) {
      await personRepository.update(person.id, { companyId });
    }
  }

  // The type of a custom field, which a workspace may not have yet.
  private fieldType(
    { internalContext }: Pick<WorkspaceRepository<CompanyWorkspaceEntity>, 'internalContext'>,
    objectName: 'company' | 'person' | 'opportunity',
    fieldName: string,
  ): FieldMetadataType | undefined {
    const { flatObjectMetadataMaps, flatFieldMetadataMaps, objectIdByNameSingular } =
      internalContext;
    const objectMetadata = findFlatEntityByIdInFlatEntityMaps({
      flatEntityId: objectIdByNameSingular[objectName],
      flatEntityMaps: flatObjectMetadataMaps,
    });

    if (!isDefined(objectMetadata)) {
      return undefined;
    }

    const fieldId = buildFieldMapsFromFlatObjectMetadata(flatFieldMetadataMaps, objectMetadata)
      .fieldIdByName[fieldName];

    return isDefined(fieldId)
      ? findFlatEntityByIdInFlatEntityMaps({
          flatEntityId: fieldId,
          flatEntityMaps: flatFieldMetadataMaps,
        })?.type
      : undefined;
  }

  // Not written without it: nothing else tells later that the person moved is
  // not the customer.
  private partnerRequestField(): Record<string, unknown> {
    const type = this.fieldType(
      this.opportunities(),
      'opportunity',
      OPPORTUNITY_PARTNER_REQUEST_FIELD,
    );

    if (type !== FieldMetadataType.BOOLEAN) {
      throw new Error(
        `opportunity.${OPPORTUNITY_PARTNER_REQUEST_FIELD} is ${type ?? 'not there yet'}, not a yes/no field`,
      );
    }

    return { [OPPORTUNITY_PARTNER_REQUEST_FIELD]: true };
  }

  private companiesHaveBusinessId(): boolean {
    return isDefined(this.fieldType(this.companies(), 'company', COMPANY_BUSINESS_ID_FIELD));
  }

  private people() {
    return this.workspaceOrmManager.getRepository(PersonWorkspaceEntity, {
      shouldBypassPermissionChecks: true,
    });
  }

  // Also one in the trash: the email's unique index covers trashed people too,
  // so an insert beside a trashed match would fail on every redelivery.
  private async findPersonByEmail(value: string | null) {
    const email = value?.trim().toLowerCase();

    return isDefined(email) && email.length > 0
      ? this.people().findOne({
          where: { emails: { primaryEmail: email } },
          withDeleted: true,
        })
      : null;
  }

  private companies() {
    return this.workspaceOrmManager.getRepository(CompanyWorkspaceEntity, {
      shouldBypassPermissionChecks: true,
    });
  }

  // The company record of the business that asked: the one with its business
  // ID, else one of the same name that has no other business ID, else a new
  // one. An existing company is left as people keep it, except that a missing
  // business ID is filled in: a second business of that name is then told
  // apart. One a person trashed is neither restored nor made again.
  private async ensureCompany(company: LeadView['company']): Promise<string | null> {
    const businessId = stripInvisible(company?.business_id ?? '').toUpperCase();
    const name = stripInvisible(company?.name ?? '').slice(0, 200) || businessId;

    if (name.length === 0) {
      return null;
    }

    const companyRepository = this.companies();
    const hasBusinessId = businessId.length > 0 && this.companiesHaveBusinessId();

    if (hasBusinessId) {
      const known = await companyRepository.find({
        where: { [COMPANY_BUSINESS_ID_FIELD]: businessId },
        order: { createdAt: 'ASC' },
        withDeleted: true,
      });

      if (known.length > 0) {
        return known.find((record) => !isDefined(record.deletedAt))?.id ?? null;
      }
    }

    const namesakes = await companyRepository.find({
      where: { name: ILike(name.replace(/[\\%_]/g, (character) => `\\${character}`)) },
      order: { createdAt: 'ASC' },
      withDeleted: true,
    });
    const sameBusiness = namesakes.filter((record) => {
      const other = (record as { businessId?: string | null }).businessId;

      return !isDefined(other) || other === '' || businessId === '' || other === businessId;
    });

    if (sameBusiness.length > 0) {
      const namesake = sameBusiness.find((record) => !isDefined(record.deletedAt));

      if (!isDefined(namesake)) {
        return null;
      }

      if (hasBusinessId && !(namesake as { businessId?: string | null }).businessId) {
        await companyRepository.update(namesake.id, { [COMPANY_BUSINESS_ID_FIELD]: businessId });
      }

      return namesake.id;
    }

    // Derived from who it is, so two requests at once make one company.
    const id = stableId(`company:${businessId || name.toLowerCase()}`);
    const existing = await companyRepository.findOne({ where: { id }, withDeleted: true });

    if (isDefined(existing)) {
      return isDefined(existing.deletedAt) ? null : existing.id;
    }

    const position = ((await companyRepository.maximum('position', undefined)) ?? 0) + 1;

    await companyRepository.insert(
      {
        id,
        name,
        ...(hasBusinessId ? { [COMPANY_BUSINESS_ID_FIELD]: businessId } : {}),
        position,
        createdBy: CREATED_BY,
      },
      { onConflictDoNothing: true },
    );

    return id;
  }

  private async ensurePerson(
    view: DealView,
    companyId: string | null,
  ): Promise<string | null> {
    const email = view.contact.email?.trim().toLowerCase();

    if (!isDefined(email) || email.length === 0) {
      return null;
    }

    const personRepository = this.people();
    const existing = await this.findPersonByEmail(email);

    // A person trashed this contact: it is never restored, and the
    // opportunity is written without a point of contact, as a deleted
    // opportunity is left alone.
    if (isDefined(existing) && isDefined(existing.deletedAt)) {
      return null;
    }

    // An existing person is left as people keep it: the CRM is where
    // contact details are curated. Only a missing company is filled in.
    if (isDefined(existing)) {
      if (isDefined(companyId) && !isDefined(existing.companyId)) {
        await personRepository.update(existing.id, { companyId });
      }

      return existing.id;
    }

    const id = v4();
    const position =
      ((await personRepository.maximum('position', undefined)) ?? 0) + 1;

    await personRepository.insert({
      id,
      name: splitName(view.contact.name),
      emails: { primaryEmail: email, additionalEmails: null },
      ...(isDefined(view.contact.phone)
        ? {
            phones: {
              primaryPhoneNumber: view.contact.phone,
              primaryPhoneCountryCode: '',
              primaryPhoneCallingCode: '',
              additionalPhones: null,
            },
          }
        : {}),
      ...(isDefined(companyId) ? { companyId } : {}),
      position,
      createdBy: CREATED_BY,
    });

    return id;
  }

  private async addNote(
    write: Pick<OpportunityWrite, 'opportunityId' | 'noteId' | 'noteTitle' | 'noteBody'>,
    stageLine: string | undefined,
    repositories: {
      notes: Pick<WorkspaceRepository<NoteWorkspaceEntity>, 'insert'>;
      noteTargets: Pick<WorkspaceRepository<NoteTargetWorkspaceEntity>, 'insert'>;
    } = {
      notes: this.workspaceOrmManager.getRepository(NoteWorkspaceEntity, {
        shouldBypassPermissionChecks: true,
      }),
      noteTargets: this.workspaceOrmManager.getRepository(NoteTargetWorkspaceEntity, {
        shouldBypassPermissionChecks: true,
      }),
    },
  ): Promise<void> {
    const { noteId, opportunityId } = write;

    await repositories.notes.insert(
      {
        id: noteId,
        title: write.noteTitle,
        bodyV2: { blocknote: null, markdown: write.noteBody(stageLine) },
        position: 0,
        createdBy: CREATED_BY,
      },
      { onConflictDoNothing: true },
    );
    await repositories.noteTargets.insert(
      {
        id: stableId(`${noteId}#target`),
        noteId,
        targetOpportunityId: opportunityId,
      },
      { onConflictDoNothing: true },
    );
  }
}
