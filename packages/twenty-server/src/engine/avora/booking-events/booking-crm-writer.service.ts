import { Injectable, Logger } from '@nestjs/common';

import { FieldActorSource } from 'twenty-shared/types';
import { isDefined } from 'twenty-shared/utils';
import { v4 } from 'uuid';

import {
  type BookingEvent,
  NOTE_TITLE_FOR_EVENT,
  opportunityIdForBooking,
  opportunityName,
  STAGE_FOR_EVENT,
  stableId,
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

// The name as the booking service holds it, split at the last space, as
// the previous integration did.
const splitName = (fullName: string | null) => {
  const trimmed = (fullName ?? '').trim();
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

// One line per fact, for the timeline: what the opportunity's own fields
// cannot hold until the tenant's data model carries them.
export const noteBody = (event: BookingEvent, view: BookingView): string => {
  const lines: string[] = [`Booking: ${event.booking.reference}`];
  const add = (label: string, value: string | null | undefined) => {
    if (isDefined(value) && value.length > 0) {
      lines.push(`${label}: ${value}`);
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
  add('Session', view.ux_session);
  add('Details', view.admin_url);
  add('Recorded by', event.actor);
  add('At', event.occurredAt);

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
    const personId = await this.ensurePerson(view);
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
    // nothing is put back here.
    if (isDefined(existing) && isDefined(existing.deletedAt)) {
      return { opportunityId, personId, created: false, stageApplied: false };
    }

    const stage = STAGE_FOR_EVENT[event.name];
    const facts = {
      amount: amountMicros(view),
      closeDate: isDefined(view.move_date) ? new Date(view.move_date) : null,
      ...(isDefined(personId) ? { pointOfContactId: personId } : {}),
    };

    let created = false;
    let stageApplied = false;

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
        ...facts,
      };

      stageApplied = await this.tryWithStage(stage, (stageField) =>
        opportunityRepository.insert({ ...record, ...stageField }),
      );
      created = true;
    } else {
      stageApplied = await this.tryWithStage(stage, (stageField) =>
        opportunityRepository.update(opportunityId, { ...facts, ...stageField }),
      );
    }

    await this.addNote(event, view, opportunityId);

    return { opportunityId, personId, created, stageApplied };
  }

  // Stage values belong to the tenant's data model. When the workspace has
  // no such option, the write is repeated without the stage: the record and
  // its timeline still follow the booking.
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
      this.logger.warn(
        `Stage ${stage} not applied (${error instanceof Error ? error.name : 'error'}); writing without it`,
      );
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
    const existing = await personRepository.findOne({
      where: { emails: { primaryEmail: email } },
    });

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
  ): Promise<void> {
    const noteRepository = this.workspaceOrmManager.getRepository(
      NoteWorkspaceEntity,
      { shouldBypassPermissionChecks: true },
    );
    const noteTargetRepository = this.workspaceOrmManager.getRepository(
      NoteTargetWorkspaceEntity,
      { shouldBypassPermissionChecks: true },
    );
    // One note per event: a redelivered event writes over its own note
    // instead of adding a second one.
    const noteId = stableId(`${event.booking.reference}#${event.id}`);
    const body = noteBody(event, view);

    await noteRepository.insert(
      {
        id: noteId,
        title: NOTE_TITLE_FOR_EVENT[event.name],
        bodyV2: { blocknote: null, markdown: body },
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
