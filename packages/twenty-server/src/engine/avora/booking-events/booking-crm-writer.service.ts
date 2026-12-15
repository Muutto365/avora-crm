import { Injectable, Logger } from '@nestjs/common';

import { FieldActorSource } from 'twenty-shared/types';
import { isDefined } from 'twenty-shared/utils';
import { v4 } from 'uuid';

import {
  type BookingEvent,
  NOTE_TITLE_FOR_EVENT,
  opportunityIdForBooking,
  opportunityName,
  stableId,
  stageForStatus,
  STATUS_CHANGING_EVENTS,
  stripInvisible,
} from 'src/engine/avora/booking-events/booking-event.util';
import { type BookingView } from 'src/engine/avora/booking-events/booking-view.client';
import { buildSystemAuthContext } from 'src/engine/twenty-orm/utils/build-system-auth-context.util';
import { WorkspaceOrmManager } from 'src/engine/twenty-orm/workspace-orm.manager';
import { NoteTargetWorkspaceEntity } from 'src/modules/note/standard-objects/note-target.workspace-entity';
import { NoteWorkspaceEntity } from 'src/modules/note/standard-objects/note.workspace-entity';
import { OpportunityWorkspaceEntity } from 'src/modules/opportunity/standard-objects/opportunity.workspace-entity';
import { PersonWorkspaceEntity } from 'src/modules/person/standard-objects/person.workspace-entity';

export type BookingWriteResult = {
  opportunityId: string;
  personId: string | null;
  created: boolean;
  stageApplied: boolean;
};

const CREATED_BY = {
  source: FieldActorSource.API,
  workspaceMemberId: null,
  name: 'Booking',
  context: {},
};

const MAXIMUM_NOTE_VALUE_LENGTH = 500;
// The stage booking derived, recorded in each note, so a later event that
// derives the same stage leaves a person's manual change alone.
const STAGE_MARKER = 'Booking stage';
const STAGE_MARKER_PATTERN = new RegExp(`^${STAGE_MARKER}: ([A-Z_]+)$`, 'm');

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

// View strings come from another service and, through it, from customers:
// one line each, control characters removed, markdown inert, bounded.
export const noteValue = (value: string): string =>
  stripInvisible(value)
    // Each value follows "Label: ", so line-start syntax (lists, headings)
    // cannot occur; inline syntax (links, emphasis, code, html) is escaped.
    .replace(/[\\`*_{}[\]()!|<>~]/g, (character) => `\\${character}`)
    // A bare URL must not become a link: break the scheme and www forms.
    .replace(/([a-z][a-z0-9+.-]*):\/\//gi, '$1\\://')
    .replace(/\bwww\./gi, (match) => `${match.slice(0, 3)}\\.`)
    .slice(0, MAXIMUM_NOTE_VALUE_LENGTH);

// The name as the booking service holds it, split at the last space, as
// the previous integration did.
const splitName = (fullName: string | null) => {
  const trimmed = stripInvisible(fullName ?? '');
  const index = trimmed.lastIndexOf(' ');

  return index < 0
    ? { firstName: '', lastName: trimmed }
    : { firstName: trimmed.slice(0, index), lastName: trimmed.slice(index + 1) };
};

const amountMicros = (view: BookingView) => {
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
  view: BookingView,
  personId: string | null,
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

  return fields;
};

// One line per fact, for the timeline: what the opportunity's own fields
// cannot hold until the tenant's data model carries them.
export const noteBody = (
  event: BookingEvent,
  view: BookingView,
  derivedStage?: string,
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
  add('Recorded by', event.actor);
  add('At', event.occurredAt);

  if (isDefined(derivedStage)) {
    lines.push(`${STAGE_MARKER}: ${derivedStage}`);
  }

  return lines.join('\n');
};

@Injectable()
export class BookingCrmWriterService {
  private readonly logger = new Logger(BookingCrmWriterService.name);

  constructor(private readonly workspaceOrmManager: WorkspaceOrmManager) {}

  async write(
    workspaceId: string,
    event: BookingEvent,
    view: BookingView,
  ): Promise<BookingWriteResult> {
    return this.workspaceOrmManager.executeInWorkspaceContext(
      async () => this.writeInWorkspace(event, view),
      buildSystemAuthContext(workspaceId),
    );
  }

  private async writeInWorkspace(
    event: BookingEvent,
    view: BookingView,
  ): Promise<BookingWriteResult> {
    const opportunityRepository = this.workspaceOrmManager.getRepository(
      OpportunityWorkspaceEntity,
      { shouldBypassPermissionChecks: true },
    );
    const opportunityId = opportunityIdForBooking(event.booking.reference);
    const existing = await opportunityRepository.findOne({
      where: { id: opportunityId },
      withDeleted: true,
    });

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

    const personId = await this.ensurePerson(view);

    // From the booking's status now, never from the event's name, and only
    // for an event that changes the status: a reschedule or a completion
    // leaves the stage as people keep it.
    const stage = STATUS_CHANGING_EVENTS.has(event.name)
      ? stageForStatus(view.status)
      : undefined;
    const curated = curatedFieldsToWrite(existing ?? null, view, personId);
    let created = false;
    let stageApplied: boolean;

    if (!isDefined(existing)) {
      const position =
        ((await opportunityRepository.maximum('position', undefined)) ?? 0) + 1;
      const record = {
        id: opportunityId,
        name: opportunityName(
          event.booking.module,
          view.move_date,
          view.contact.name,
        ),
        position,
        createdBy: CREATED_BY,
        ...curated,
      };

      stageApplied = await this.tryWithStage(stage, (stageField) =>
        opportunityRepository.insert({ ...record, ...stageField }),
      );
      created = true;
    } else {
      // The same stage as booking derived last time: a person may have moved
      // the opportunity since, and only a real status change moves it again.
      const previousStage = isDefined(stage)
        ? await this.previousBookingStage(opportunityId)
        : undefined;
      const stageToWrite =
        isDefined(stage) && stage !== previousStage && existing.stage !== stage
          ? stage
          : undefined;

      stageApplied = isDefined(stage) && existing.stage === stage;

      if (isDefined(stageToWrite) || Object.keys(curated).length > 0) {
        const applied = await this.tryWithStage(stageToWrite, async (stageField) => {
          const update = { ...curated, ...stageField };

          if (Object.keys(update).length > 0) {
            await opportunityRepository.update(opportunityId, update);
          }
        });

        stageApplied = stageApplied || applied;
      }
    }

    await this.addNote(event, view, opportunityId, stage);

    return { opportunityId, personId, created, stageApplied };
  }

  private async previousBookingStage(
    opportunityId: string,
  ): Promise<string | undefined> {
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

    for (const target of targets) {
      const markdown = (
        target as { note?: { bodyV2?: { markdown?: unknown } | null } | null }
      ).note?.bodyV2?.markdown;
      const match =
        typeof markdown === 'string' ? STAGE_MARKER_PATTERN.exec(markdown) : null;

      if (match !== null) {
        return match[1];
      }
    }

    return undefined;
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

  private async ensurePerson(view: BookingView): Promise<string | null> {
    const email = view.contact.email?.trim().toLowerCase();

    if (!isDefined(email) || email.length === 0) {
      return null;
    }

    const personRepository = this.workspaceOrmManager.getRepository(
      PersonWorkspaceEntity,
      { shouldBypassPermissionChecks: true },
    );
    // The email's unique index covers trashed people too, so the lookup
    // must see them: an insert beside a trashed match would fail on every
    // redelivery.
    const existing = await personRepository.findOne({
      where: { emails: { primaryEmail: email } },
      withDeleted: true,
    });

    // A person trashed this contact: it is never restored, and the
    // opportunity is written without a point of contact, as a deleted
    // opportunity is left alone.
    if (isDefined(existing) && isDefined(existing.deletedAt)) {
      return null;
    }

    // An existing person is left as people keep it: the CRM is where
    // contact details are curated.
    if (isDefined(existing)) {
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
      position,
      createdBy: CREATED_BY,
    });

    return id;
  }

  private async addNote(
    event: BookingEvent,
    view: BookingView,
    opportunityId: string,
    derivedStage: string | undefined,
  ): Promise<void> {
    const noteRepository = this.workspaceOrmManager.getRepository(
      NoteWorkspaceEntity,
      { shouldBypassPermissionChecks: true },
    );
    const noteTargetRepository = this.workspaceOrmManager.getRepository(
      NoteTargetWorkspaceEntity,
      { shouldBypassPermissionChecks: true },
    );
    // One note per event: a redelivered event finds its note already there.
    const noteId = stableId(`${event.booking.reference}#${event.id}`);

    await noteRepository.insert(
      {
        id: noteId,
        title: NOTE_TITLE_FOR_EVENT[event.name],
        bodyV2: { blocknote: null, markdown: noteBody(event, view, derivedStage) },
        position: 0,
        createdBy: CREATED_BY,
      },
      { onConflictDoNothing: true },
    );
    await noteTargetRepository.insert(
      {
        id: stableId(`${noteId}#target`),
        noteId,
        targetOpportunityId: opportunityId,
      },
      { onConflictDoNothing: true },
    );
  }
}
