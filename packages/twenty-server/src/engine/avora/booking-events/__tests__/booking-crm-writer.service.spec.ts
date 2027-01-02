import { Logger } from '@nestjs/common';

import { isDefined } from 'twenty-shared/utils';

import {
  BookingCrmWriterService,
  businessTaskBody,
  companyInTaskBody,
  isUnknownSelectOptionError,
  noteBody,
  noteValue,
  quotedText,
} from 'src/engine/avora/booking-events/booking-crm-writer.service';
import {
  type BookingEvent,
  type LeadEvent,
  opportunityIdForBooking,
  opportunityIdForLead,
} from 'src/engine/avora/booking-events/booking-event.util';
import {
  type BookingView,
  type LeadClosing,
  type LeadView,
} from 'src/engine/avora/booking-events/booking-view.client';
import { newestStageMarker } from 'src/engine/avora/booking-events/booking-stage-marker.util';
import {
  PARTNER_REQUEST_FIELDS,
  type SalesFieldsService,
} from 'src/engine/avora/provisioning/sales-fields.service';
import { type WorkspaceOrmManager } from 'src/engine/twenty-orm/workspace-orm.manager';
import { CompanyWorkspaceEntity } from 'src/modules/company/standard-objects/company.workspace-entity';
import { NoteTargetWorkspaceEntity } from 'src/modules/note/standard-objects/note-target.workspace-entity';
import { NoteWorkspaceEntity } from 'src/modules/note/standard-objects/note.workspace-entity';
import { OpportunityWorkspaceEntity } from 'src/modules/opportunity/standard-objects/opportunity.workspace-entity';
import { PersonWorkspaceEntity } from 'src/modules/person/standard-objects/person.workspace-entity';
import { TaskTargetWorkspaceEntity } from 'src/modules/task/standard-objects/task-target.workspace-entity';
import { TaskWorkspaceEntity } from 'src/modules/task/standard-objects/task.workspace-entity';

const TENANT = '1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const REFERENCE = `booking:${TENANT}:booking/moving/22222222-2222-2222-2222-222222222222`;
const WORKSPACE_ID = '20202020-1111-4222-8333-444455556666';
const OPPORTUNITY_ID = opportunityIdForBooking(REFERENCE);
const LEAD_REFERENCE = `booking:${TENANT}:lead/moving/3f0c7a52-9d1e-4b6a-8c2f-5e7d9a1b4c30`;
const LEAD_OPPORTUNITY_ID = opportunityIdForLead(LEAD_REFERENCE);

const leadEvent = (
  name: LeadEvent['name'] = 'agreement_opened',
  id = '0193a5b2-0000-7000-8000-000000000010',
): LeadEvent => ({
  id,
  name,
  lead: {
    reference: LEAD_REFERENCE,
    tenantId: TENANT,
    module: 'moving',
    leadId: '3f0c7a52-9d1e-4b6a-8c2f-5e7d9a1b4c30',
  },
  isPartnerRequest: name === 'partner_requested',
  occurredAt: '2026-12-14T09:00:00Z',
  actor: 'system:booking/funnel',
});

const makeLeadView = (overrides: Partial<LeadView> = {}): LeadView => ({
  lead: LEAD_REFERENCE,
  module: 'moving',
  status: 'open',
  booking: null,
  contact: { name: 'Testi Asiakas', email: 'asiakas@example.test', phone: '+358401234567' },
  move_date: '2027-03-01',
  quoted_price: { amount: '420.5', currency: 'EUR' },
  route: { from_city: 'Jyväskylä', to_city: 'Tampere' },
  size: '2 rooms · 48 m²',
  has_additional_details: true,
  open_count: 2,
  marketing_consent: 'not_asked',
  kind: 'agreement',
  company: null,
  price_range: null,
  inspection: null,
  ...overrides,
});

const bookingEvent = (
  name: BookingEvent['name'],
  id = '0193a5b2-7c41-7d10-8e2f-4a5b6c7d8e9f',
): BookingEvent => ({
  id,
  name,
  booking: {
    reference: REFERENCE,
    tenantId: TENANT,
    module: 'moving',
    bookingId: '22222222-2222-2222-2222-222222222222',
  },
  occurredAt: '2026-12-15T10:29:58Z',
  actor: 'system:booking/funnel',
});

const makeView = (overrides: Partial<BookingView> = {}): BookingView => ({
  booking: REFERENCE,
  module: 'moving',
  status: 'confirmed',
  contact: {
    name: 'Testi Asiakas',
    email: 'asiakas@example.test',
    phone: '+358401234567',
    phone_as_typed: '040 123 4567',
  },
  move_date: '2027-03-01',
  arrival: '08-10',
  quoted_price: { amount: '420.5', currency: 'EUR' },
  route: { from_city: 'Jyväskylä', to_city: 'Tampere' },
  size: '2 rooms · 48 m²',
  has_additional_details: true,
  source: 'google_ads',
  cancellation_reason: 'Not ready yet',
  admin_url: 'https://admin.example.test/bookings/1',
  lead: null,
  ...overrides,
});

type FakeRepository = {
  find: jest.Mock;
  findOne: jest.Mock;
  insert: jest.Mock;
  update: jest.Mock;
  maximum: jest.Mock;
};

const fakeRepository = (): FakeRepository => ({
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn().mockResolvedValue(null),
  insert: jest.fn().mockResolvedValue({ raw: [] }),
  update: jest.fn().mockResolvedValue({ affected: 1 }),
  maximum: jest.fn().mockResolvedValue(3),
});

// In-memory opportunities by id, so events can be replayed in any order;
// `stored.record` is the booking's own.
const setUp = () => {
  const opportunities = fakeRepository();
  const records = new Map<string, Record<string, unknown>>();
  const stored = {
    get record(): Record<string, unknown> | null {
      return records.get(OPPORTUNITY_ID) ?? null;
    },
    set record(value: Record<string, unknown> | null) {
      if (value === null) {
        records.delete(OPPORTUNITY_ID);
      } else {
        records.set(OPPORTUNITY_ID, value);
      }
    },
  };

  opportunities.findOne.mockImplementation(
    async (options: { where: { id: string } }) => records.get(options.where.id) ?? null,
  );
  opportunities.insert.mockImplementation(async (record: Record<string, unknown>) => {
    records.set(record.id as string, { deletedAt: null, ...record });

    return { raw: [] };
  });
  opportunities.update.mockImplementation(
    async (
      criteria: string | { id: string; stage: string },
      partial: Record<string, unknown>,
    ) => {
      const id = typeof criteria === 'string' ? criteria : criteria.id;

      if (typeof criteria !== 'string' && records.get(id)?.stage !== criteria.stage) {
        return { affected: 0 };
      }

      records.set(id, { ...(records.get(id) ?? {}), ...partial });

      return { affected: 1 };
    },
  );

  // Notes in memory too, newest first, as the writer reads them back.
  const notes = fakeRepository();
  const noteTargets = fakeRepository();
  type StoredNote = { title: string; bodyV2: { markdown: string }; deletedAt?: string };
  const storedNotes = new Map<string, StoredNote>();
  // Trashed records only for a read that asks for them, as the ORM does it.
  const found = (note: StoredNote | undefined, withDeleted = false) =>
    withDeleted || !isDefined(note?.deletedAt) ? note : undefined;
  const targets: { noteId: string }[] = [];

  notes.insert.mockImplementation(async (note: { id: string; title: string; bodyV2: { markdown: string } }) => {
    // As onConflictDoNothing does it.
    if (!storedNotes.has(note.id)) {
      storedNotes.set(note.id, { title: note.title, bodyV2: note.bodyV2 });
    }

    return { raw: [] };
  });
  notes.findOne.mockImplementation(
    async ({ where, withDeleted }: { where: { id: string }; withDeleted?: boolean }) =>
      found(storedNotes.get(where.id), withDeleted) ?? null,
  );
  noteTargets.insert.mockImplementation(async (target: { noteId: string }) => {
    if (!targets.some(({ noteId }) => noteId === target.noteId)) {
      targets.unshift(target);
    }

    return { raw: [] };
  });
  noteTargets.find.mockImplementation(async ({ withDeleted }: { withDeleted?: boolean }) =>
    targets.map(({ noteId }) => ({ noteId, note: found(storedNotes.get(noteId), withDeleted) })),
  );

  // Tasks by id, refusing a second insert of an id as the database's
  // primary key would (onConflictDoNothing: nothing written).
  const tasks = fakeRepository();
  const taskTargets = fakeRepository();
  const taskRecords = new Map<string, Record<string, unknown>>();

  tasks.insert.mockImplementation(async (task: Record<string, unknown>) => {
    if (!taskRecords.has(task.id as string)) {
      taskRecords.set(task.id as string, task);
    }

    return { raw: [] };
  });

  // No business ID field unless a test gives the workspace one.
  const companies = Object.assign(fakeRepository(), {
    internalContext: {
      objectIdByNameSingular: {},
      flatObjectMetadataMaps: { byUniversalIdentifier: {}, universalIdentifierById: {}, universalIdentifiersByApplicationId: {} },
      flatFieldMetadataMaps: { byUniversalIdentifier: {}, universalIdentifierById: {}, universalIdentifiersByApplicationId: {} },
    },
  });

  const repositories = new Map<unknown, FakeRepository>([
    [CompanyWorkspaceEntity, companies],
    [PersonWorkspaceEntity, fakeRepository()],
    [TaskWorkspaceEntity, tasks],
    [TaskTargetWorkspaceEntity, taskTargets],
    [OpportunityWorkspaceEntity, opportunities],
    [NoteWorkspaceEntity, notes],
    [NoteTargetWorkspaceEntity, noteTargets],
  ]);
  const manager = {
    executeInWorkspaceContext: jest.fn(async (work: () => unknown) => work()),
    getRepository: jest.fn((entity: unknown) => repositories.get(entity)),
    // All or nothing, as the database does it.
    runInWorkspaceTransaction: jest.fn(
      async (work: (scope: { getRepository: (name: string) => unknown }) => unknown) => {
        const recordsBefore = [...records];

        try {
          return await work({
            getRepository: (name) =>
              ({ opportunity: opportunities, note: notes, noteTarget: noteTargets })[name],
          });
        } catch (error) {
          records.clear();
          recordsBefore.forEach(([id, record]) => records.set(id, record));
          throw error;
        }
      },
    ),
  };
  const salesFields = { ensureForWorkspace: jest.fn<Promise<void>, unknown[]>() };
  const writer = new BookingCrmWriterService(
    manager as unknown as WorkspaceOrmManager,
    salesFields as unknown as SalesFieldsService,
  );
  const repository = (entity: unknown) => repositories.get(entity) as FakeRepository;

  return { writer, manager, repository, stored, records, storedNotes, taskRecords, salesFields };
};

const enumError = () =>
  Object.assign(new Error('Invalid input'), {
    cause: new Error('invalid input value for enum "opportunity_stage_enum": "LOST"'),
  });

describe('BookingCrmWriterService', () => {
  it('creates the person and the opportunity, in the stage of the current status, with a note', async () => {
    const { writer, manager, repository } = setUp();

    const result = await writer.write(WORKSPACE_ID, bookingEvent('created'), makeView());

    expect(manager.executeInWorkspaceContext).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ created: true, stageApplied: true, opportunityId: OPPORTUNITY_ID });

    const person = repository(PersonWorkspaceEntity).insert.mock.calls[0][0];

    expect(person.emails).toEqual({ primaryEmail: 'asiakas@example.test', additionalEmails: null });
    expect(person.name).toEqual({ firstName: 'Testi', lastName: 'Asiakas' });
    expect(repository(OpportunityWorkspaceEntity).insert.mock.calls[0][0]).toMatchObject({
      id: OPPORTUNITY_ID,
      name: 'Moving – 2027-03-01 – Testi Asiakas',
      stage: 'CUSTOMER',
      pointOfContactId: person.id,
      amount: { amountMicros: 420_500_000, currencyCode: 'EUR' },
      position: 4,
    });

    const note = repository(NoteWorkspaceEntity).insert.mock.calls[0][0];

    expect(note.title).toBe('Booking created');
    expect(repository(NoteTargetWorkspaceEntity).insert.mock.calls[0][0]).toMatchObject({
      noteId: note.id,
      targetOpportunityId: OPPORTUNITY_ID,
    });
  });

  it('a late reserved after created does not move the stage back', async () => {
    const { writer, stored } = setUp();

    await writer.write(WORKSPACE_ID, bookingEvent('created'), makeView({ status: 'confirmed' }));
    // Delivered late; the booking is confirmed by the time it is processed.
    await writer.write(WORKSPACE_ID, bookingEvent('reserved', '0193a5b2-0000-7000-8000-000000000001'),
      makeView({ status: 'confirmed' }));

    expect(stored.record?.stage).toBe('CUSTOMER');
  });

  it('a late created after cancelled does not undo the cancellation', async () => {
    const { writer, stored } = setUp();

    await writer.write(WORKSPACE_ID, bookingEvent('cancelled'), makeView({ status: 'cancelled' }));
    await writer.write(WORKSPACE_ID, bookingEvent('created', '0193a5b2-0000-7000-8000-000000000002'),
      makeView({ status: 'cancelled' }));

    expect(stored.record?.stage).toBe('FOLLOW_UP');
  });

  it("never overwrites a person's edits, and never writes null over a value", async () => {
    const { writer, repository, stored } = setUp();

    stored.record = {
      id: OPPORTUNITY_ID,
      deletedAt: null,
      stage: 'CUSTOMER',
      amount: { amountMicros: 999_000_000, currencyCode: 'EUR' },
      closeDate: new Date('2027-04-01'),
      pointOfContactId: 'person-edited',
    };

    await writer.write(WORKSPACE_ID, bookingEvent('rescheduled'), makeView());
    await writer.write(
      WORKSPACE_ID,
      bookingEvent('rescheduled', '0193a5b2-0000-7000-8000-000000000003'),
      makeView({ quoted_price: null, move_date: null, contact: { name: null, email: null, phone: null, phone_as_typed: null } }),
    );

    expect(repository(OpportunityWorkspaceEntity).update).not.toHaveBeenCalled();
    expect(stored.record).toMatchObject({
      amount: { amountMicros: 999_000_000, currencyCode: 'EUR' },
      pointOfContactId: 'person-edited',
    });
  });

  it('fills a curated field that is still empty', async () => {
    const { writer, repository, stored } = setUp();

    repository(PersonWorkspaceEntity).findOne.mockResolvedValue({ id: 'person-1' });
    stored.record = {
      id: OPPORTUNITY_ID,
      deletedAt: null,
      stage: 'CUSTOMER',
      amount: { amountMicros: null, currencyCode: 'EUR' },
      closeDate: null,
      pointOfContactId: null,
    };

    await writer.write(WORKSPACE_ID, bookingEvent('rescheduled'), makeView());

    expect(repository(OpportunityWorkspaceEntity).update).toHaveBeenCalledWith(
      OPPORTUNITY_ID,
      expect.objectContaining({
        amount: { amountMicros: 420_500_000, currencyCode: 'EUR' },
        pointOfContactId: 'person-1',
      }),
    );
    expect(repository(PersonWorkspaceEntity).insert).not.toHaveBeenCalled();
  });

  it('writes without the stage only when the workspace has no such option', async () => {
    const { writer, repository } = setUp();
    const opportunities = repository(OpportunityWorkspaceEntity);

    opportunities.insert.mockRejectedValueOnce(enumError());

    const result = await writer.write(
      WORKSPACE_ID,
      bookingEvent('review_requested'),
      makeView({ status: 'pending_review' }),
    );

    expect(result.stageApplied).toBe(false);
    expect(opportunities.insert).toHaveBeenCalledTimes(2);
    expect(opportunities.insert.mock.calls[1][0].stage).toBeUndefined();
  });

  describe('when the workspace had no such option and has it now', () => {
    // The database: no LOST option yet, and NEW for a row without a stage.
    const setUpWithoutLost = () => {
      const context = setUp();
      const opportunities = context.repository(OpportunityWorkspaceEntity);
      const workspace = { hasLost: false };
      const insert = opportunities.insert.getMockImplementation() as (
        record: Record<string, unknown>,
      ) => Promise<unknown>;
      const update = opportunities.update.getMockImplementation() as (
        id: string,
        partial: Record<string, unknown>,
      ) => Promise<unknown>;

      opportunities.insert.mockImplementation(async (record: Record<string, unknown>) => {
        if (record.stage === 'LOST' && !workspace.hasLost) {
          throw enumError();
        }

        return insert({ stage: 'NEW', ...record });
      });
      opportunities.update.mockImplementation(
        async (id: string, partial: Record<string, unknown>) => {
          if (partial.stage === 'LOST' && !workspace.hasLost) {
            throw enumError();
          }

          return update(id, partial);
        },
      );

      return { ...context, workspace };
    };
    const again = '0193a5b2-0000-7000-8000-000000000011';

    it('the next event sets the stage the first could not', async () => {
      const { writer, stored, workspace } = setUpWithoutLost();

      await writer.write(WORKSPACE_ID, bookingEvent('no_show'), makeView({ status: 'no_show' }));
      expect(stored.record?.stage).toBe('NEW');

      workspace.hasLost = true;
      await writer.write(WORKSPACE_ID, bookingEvent('no_show', again), makeView({ status: 'no_show' }));
      expect(stored.record?.stage).toBe('LOST');
    });

    it('the same after a refused update', async () => {
      const { writer, stored, workspace } = setUpWithoutLost();

      await writer.write(WORKSPACE_ID, bookingEvent('created'), makeView({ status: 'confirmed' }));
      await writer.write(WORKSPACE_ID, bookingEvent('no_show', again), makeView({ status: 'no_show' }));
      expect(stored.record?.stage).toBe('CUSTOMER');

      workspace.hasLost = true;
      await writer.write(
        WORKSPACE_ID,
        bookingEvent('no_show', '0193a5b2-0000-7000-8000-000000000012'),
        makeView({ status: 'no_show' }),
      );
      expect(stored.record?.stage).toBe('LOST');
    });

    it("keeps the stage a person has set since, then and on later events", async () => {
      const { writer, stored, workspace } = setUpWithoutLost();

      await writer.write(WORKSPACE_ID, bookingEvent('no_show'), makeView({ status: 'no_show' }));
      stored.record = { ...(stored.record ?? {}), stage: 'PROPOSAL' };
      workspace.hasLost = true;

      for (const id of [again, '0193a5b2-0000-7000-8000-000000000012']) {
        await writer.write(WORKSPACE_ID, bookingEvent('no_show', id), makeView({ status: 'no_show' }));
        expect(stored.record?.stage).toBe('PROPOSAL');
      }
    });
  });

  it('lets any other error propagate, so the producer retries', async () => {
    const { writer, repository } = setUp();

    repository(OpportunityWorkspaceEntity).insert.mockRejectedValueOnce(new Error('connection reset'));

    await expect(writer.write(WORKSPACE_ID, bookingEvent('created'), makeView())).rejects.toThrow(
      'connection reset',
    );
    expect(repository(OpportunityWorkspaceEntity).insert).toHaveBeenCalledTimes(1);
  });

  it('re-applies the stage only on an event that changes the status', async () => {
    const { writer, stored } = setUp();

    await writer.write(WORKSPACE_ID, bookingEvent('created'), makeView({ status: 'confirmed' }));
    // A person moves the opportunity on.
    stored.record = { ...(stored.record ?? {}), stage: 'PROPOSAL' };
    await writer.write(WORKSPACE_ID, bookingEvent('rescheduled', '0193a5b2-0000-7000-8000-000000000004'),
      makeView({ status: 'confirmed' }));
    await writer.write(WORKSPACE_ID, bookingEvent('completed', '0193a5b2-0000-7000-8000-000000000005'),
      makeView({ status: 'completed' }));

    expect(stored.record?.stage).toBe('PROPOSAL');
  });

  it("keeps a person's stage when booking derives the same stage as last time", async () => {
    const { writer, stored } = setUp();

    await writer.write(WORKSPACE_ID, bookingEvent('created'), makeView({ status: 'confirmed' }));
    stored.record = { ...(stored.record ?? {}), stage: 'PROPOSAL' };
    // Confirmed again (a removal's confirmation): still CUSTOMER, as last time.
    await writer.write(WORKSPACE_ID, bookingEvent('confirmed', '0193a5b2-0000-7000-8000-000000000006'),
      makeView({ status: 'confirmed' }));
    expect(stored.record?.stage).toBe('PROPOSAL');

    // A real status change moves it.
    await writer.write(WORKSPACE_ID, bookingEvent('cancelled', '0193a5b2-0000-7000-8000-000000000007'),
      makeView({ status: 'cancelled' }));
    expect(stored.record?.stage).toBe('FOLLOW_UP');
  });

  it('leaves an opportunity a person deleted alone', async () => {
    const { writer, repository, stored } = setUp();

    stored.record = { id: OPPORTUNITY_ID, deletedAt: '2026-12-01T00:00:00Z' };

    const result = await writer.write(WORKSPACE_ID, bookingEvent('cancelled'), makeView());

    expect(result.created).toBe(false);
    expect(result.personId).toBeNull();
    expect(repository(OpportunityWorkspaceEntity).update).not.toHaveBeenCalled();
    expect(repository(NoteWorkspaceEntity).insert).not.toHaveBeenCalled();
    // Checked before the contact: no Person is looked up or created for it.
    expect(repository(PersonWorkspaceEntity).findOne).not.toHaveBeenCalled();
    expect(repository(PersonWorkspaceEntity).insert).not.toHaveBeenCalled();
  });

  it('looks people up with the trash included and never restores a trashed one', async () => {
    const { writer, repository } = setUp();
    const people = repository(PersonWorkspaceEntity);

    people.findOne.mockResolvedValue({
      id: 'person-trashed',
      deletedAt: '2026-12-01T00:00:00Z',
    });

    const result = await writer.write(WORKSPACE_ID, bookingEvent('created'), makeView());

    expect(people.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ withDeleted: true }),
    );
    // No second Person beside the trashed one (its email is still unique),
    // and nothing restores it.
    expect(people.insert).not.toHaveBeenCalled();
    expect(people.update).not.toHaveBeenCalled();
    expect(result).toMatchObject({ created: true, personId: null });

    const opportunity = repository(OpportunityWorkspaceEntity).insert.mock.calls[0][0];

    expect(opportunity.pointOfContactId ?? null).toBeNull();
    expect(repository(NoteWorkspaceEntity).insert).toHaveBeenCalledTimes(1);
  });

  it('links a live person found by email without creating another', async () => {
    const { writer, repository } = setUp();
    const people = repository(PersonWorkspaceEntity);

    people.findOne.mockResolvedValue({ id: 'person-live', deletedAt: null });

    const result = await writer.write(WORKSPACE_ID, bookingEvent('created'), makeView());

    expect(people.insert).not.toHaveBeenCalled();
    expect(result.personId).toBe('person-live');
    expect(repository(OpportunityWorkspaceEntity).insert.mock.calls[0][0]).toMatchObject({
      pointOfContactId: 'person-live',
    });
  });
});

describe('BookingCrmWriterService and leads', () => {
  it('makes an open lead an opportunity in the price seen stage, with its contact and a note', async () => {
    const { writer, repository, records } = setUp();

    const result = await writer.writeLead(WORKSPACE_ID, leadEvent(), makeLeadView());

    expect(result).toMatchObject({ opportunityId: LEAD_OPPORTUNITY_ID, created: true, stageApplied: true });
    expect(records.get(LEAD_OPPORTUNITY_ID)).toMatchObject({
      stage: 'PRICE_SEEN',
      name: 'Moving – 2027-03-01 – Testi Asiakas',
      amount: { amountMicros: 420_500_000, currencyCode: 'EUR' },
    });
    expect(repository(PersonWorkspaceEntity).insert).toHaveBeenCalledTimes(1);

    const note = repository(NoteWorkspaceEntity).insert.mock.calls[0][0];

    expect(note.title).toBe('Agreement opened');
    expect(note.bodyV2.markdown).toContain(`Lead: ${LEAD_REFERENCE}`);
    expect(note.bodyV2.markdown).toContain('Marketing consent: not asked');
  });

  it('says nothing of marketing consent when the booking service does not', async () => {
    const { writer, repository } = setUp();

    await writer.writeLead(WORKSPACE_ID, leadEvent(), makeLeadView({ marketing_consent: null }));

    expect(repository(NoteWorkspaceEntity).insert.mock.calls[0][0].bodyV2.markdown).not.toContain(
      'Marketing consent',
    );
  });

  it('moves the lead on when its customer saves the quote', async () => {
    const { writer, records } = setUp();

    await writer.writeLead(WORKSPACE_ID, leadEvent(), makeLeadView());
    await writer.write(
      WORKSPACE_ID,
      bookingEvent('reserved'),
      makeView({ status: 'reserved', lead: LEAD_REFERENCE }),
    );

    expect(records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe('QUOTE_SENT');
  });

  it.each(['MEETING', 'PROPOSAL'])(
    'keeps %s, set by a person, when the customer saves the quote',
    async (stage) => {
      const { writer, records } = setUp();

      await writer.writeLead(WORKSPACE_ID, leadEvent(), makeLeadView());
      records.set(LEAD_OPPORTUNITY_ID, { ...records.get(LEAD_OPPORTUNITY_ID), stage } as never);

      const saved = makeView({ status: 'reserved', lead: LEAD_REFERENCE });

      await writer.write(WORKSPACE_ID, bookingEvent('reserved'), saved);
      expect(records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe(stage);

      // A real change of the booking still moves it.
      await writer.write(
        WORKSPACE_ID,
        { ...bookingEvent('confirmed'), id: '0c7e5a11-2222-4333-8444-555566667777' },
        { ...saved, status: 'confirmed' },
      );
      expect(records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe('CUSTOMER');
    },
  );

  it('puts a saved quote without a booking in the quote stage', async () => {
    const { writer, records } = setUp();

    await writer.writeLead(WORKSPACE_ID, leadEvent('quote_saved'), makeLeadView());

    expect(records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe('QUOTE_SENT');
  });

  describe('when the lead was written before it had a stage of its own', () => {
    const writtenBefore = async (stage: string) => {
      const context = setUp();

      context.records.set(LEAD_OPPORTUNITY_ID, { id: LEAD_OPPORTUNITY_ID, deletedAt: null, stage });
      await context.repository(NoteWorkspaceEntity).insert({
        id: 'earlier',
        title: 'Agreement opened',
        bodyV2: { markdown: 'Booking stage set: QUOTE_SENT' },
      });
      await context.repository(NoteTargetWorkspaceEntity).insert({ noteId: 'earlier' });

      return context;
    };

    it('the next open moves it', async () => {
      const { writer, records } = await writtenBefore('QUOTE_SENT');

      await writer.writeLead(WORKSPACE_ID, leadEvent(), makeLeadView());

      expect(records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe('PRICE_SEEN');
    });

    it.each([
      ['QUOTE_SENT', 'QUOTE_SENT'],
      ['MEETING', 'MEETING'],
    ])('a saved quote leaves %s', async (stage, expected) => {
      const { writer, records, repository } = await writtenBefore(stage);

      await writer.write(
        WORKSPACE_ID,
        bookingEvent('reserved'),
        makeView({ status: 'reserved', lead: LEAD_REFERENCE }),
      );

      expect(records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe(expected);
      expect(
        repository(NoteWorkspaceEntity).insert.mock.lastCall?.[0].bodyV2.markdown,
      ).toContain('Booking stage set: QUOTE_SENT');
    });

    it("the next open keeps a person's stage", async () => {
      const { writer, records } = await writtenBefore('MEETING');

      await writer.writeLead(WORKSPACE_ID, leadEvent(), makeLeadView());

      expect(records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe('MEETING');
    });
  });

  it('writes the booking a lead converted to on the lead\'s opportunity, never a second one', async () => {
    const { writer, records } = setUp();

    await writer.writeLead(WORKSPACE_ID, leadEvent(), makeLeadView());
    const result = await writer.write(
      WORKSPACE_ID,
      bookingEvent('reserved'),
      makeView({ status: 'reserved', lead: LEAD_REFERENCE }),
    );

    expect(result.opportunityId).toBe(LEAD_OPPORTUNITY_ID);
    expect(records.has(OPPORTUNITY_ID)).toBe(false);

    // Dropped later: the booking still names its lead, so it lands there too.
    await writer.write(
      WORKSPACE_ID,
      bookingEvent('dropped', '0193a5b2-0000-7000-8000-000000000011'),
      makeView({ status: 'dropped', lead: LEAD_REFERENCE }),
    );

    expect([...records.keys()]).toEqual([LEAD_OPPORTUNITY_ID]);
    expect(records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe('LOST');
  });

  it('opens the lead\'s opportunity for a booking that comes first, so the lead\'s events land there', async () => {
    const { writer, records } = setUp();

    await writer.write(WORKSPACE_ID, bookingEvent('created'), makeView({ lead: LEAD_REFERENCE }));
    await writer.writeLead(
      WORKSPACE_ID,
      leadEvent(),
      makeLeadView({ status: 'converted', booking: REFERENCE }),
    );

    expect([...records.keys()]).toEqual([LEAD_OPPORTUNITY_ID]);
    // A converted lead leaves the stage to its booking.
    expect(records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe('CUSTOMER');
  });

  it('keeps a booking that already has its own opportunity there, and sends its lead\'s events there', async () => {
    const { writer, records, repository } = setUp();

    await writer.write(WORKSPACE_ID, bookingEvent('created'), makeView());
    await writer.write(
      WORKSPACE_ID,
      bookingEvent('rescheduled', '0193a5b2-0000-7000-8000-000000000012'),
      makeView({ lead: LEAD_REFERENCE }),
    );
    await writer.writeLead(
      WORKSPACE_ID,
      leadEvent(),
      makeLeadView({ status: 'converted', booking: REFERENCE }),
    );

    expect([...records.keys()]).toEqual([OPPORTUNITY_ID]);

    const targets = repository(NoteTargetWorkspaceEntity).insert.mock.calls.map(
      (call) => call[0].targetOpportunityId,
    );

    expect(new Set(targets)).toEqual(new Set([OPPORTUNITY_ID]));
  });

  it('ignores a lead of another tenant named by a booking', async () => {
    const { writer } = setUp();
    const otherTenantLead = LEAD_REFERENCE.replace(TENANT, '0b6f7c3e-2a59-4d8e-9a43-1f2e3d4c5b6a');

    const result = await writer.write(
      WORKSPACE_ID,
      bookingEvent('created'),
      makeView({ lead: otherTenantLead }),
    );

    expect(result.opportunityId).toBe(OPPORTUNITY_ID);
  });

  it('puts a reopened lead back in the price seen stage after its booking was cancelled', async () => {
    const { writer, records } = setUp();

    await writer.writeLead(WORKSPACE_ID, leadEvent(), makeLeadView());
    await writer.write(
      WORKSPACE_ID,
      bookingEvent('cancelled'),
      makeView({ status: 'cancelled', lead: LEAD_REFERENCE }),
    );
    expect(records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe('FOLLOW_UP');

    await writer.writeLead(
      WORKSPACE_ID,
      leadEvent('agreement_opened', '0193a5b2-0000-7000-8000-000000000013'),
      makeLeadView({ status: 'open' }),
    );
    expect(records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe('PRICE_SEEN');
  });

  describe('that a person closes', () => {
    const id = (suffix: number) => `0193a5b2-0000-7000-8000-0000000001${suffix}`;
    const inStage = async (stage: string) => {
      const context = setUp();
      const { writer, records, repository } = context;
      const move = (to: string) =>
        records.set(LEAD_OPPORTUNITY_ID, { ...records.get(LEAD_OPPORTUNITY_ID), stage: to });
      const close = (outcome: LeadEvent['outcome'], suffix: number, status: LeadView['status'] = 'closed') =>
        writer.writeLead(
          WORKSPACE_ID,
          { ...leadEvent('closed', id(suffix)), outcome },
          makeLeadView({ status }),
        );
      const reopen = (suffix: number) =>
        writer.writeLead(WORKSPACE_ID, leadEvent('reopened', id(suffix)), makeLeadView());
      const stageNow = () => records.get(LEAD_OPPORTUNITY_ID)?.stage;
      const lastNote = () => repository(NoteWorkspaceEntity).insert.mock.lastCall?.[0];

      await writer.writeLead(WORKSPACE_ID, leadEvent(), makeLeadView());
      move(stage);

      return { ...context, move, close, reopen, stageNow, lastNote };
    };

    it.each(['PRICE_SEEN', 'MEETING'])(
      'is lost from %s when closed as lost, and back there when reopened',
      async (stage) => {
        const { close, reopen, stageNow, lastNote } = await inStage(stage);

        await close('lost', 10);
        expect(stageNow()).toBe('LOST');
        expect(lastNote().title).toBe('Lead closed');
        expect(lastNote().bodyV2.markdown).toContain('Outcome: lost');
        expect(lastNote().bodyV2.markdown).toContain(`Stage before closing: ${stage}`);

        await reopen(11);
        expect(stageNow()).toBe(stage);
      },
    );

    it('keeps its stage when closed as handled, and says so in the note', async () => {
      const { close, stageNow, lastNote } = await inStage('MEETING');

      await close('handled', 10);

      expect(stageNow()).toBe('MEETING');
      expect(lastNote().bodyV2.markdown).toContain('Outcome: handled');
      expect(lastNote().bodyV2.markdown).not.toContain('Booking stage');
    });

    it('is no longer lost when the outcome is corrected to handled', async () => {
      const { close, stageNow } = await inStage('MEETING');

      await close('lost', 10);
      await close('handled', 11);

      expect(stageNow()).toBe('MEETING');
    });

    it('stays won, also after the customer opens the agreement again', async () => {
      const { writer, close, reopen, stageNow } = await inStage('CUSTOMER');

      await close('lost', 10);
      expect(stageNow()).toBe('CUSTOMER');

      await reopen(11);
      await writer.writeLead(WORKSPACE_ID, leadEvent('agreement_opened', id(12)), makeLeadView());
      expect(stageNow()).toBe('CUSTOMER');
    });

    it('stays won when the win is recorded while the closing is written', async () => {
      const { close, move, stageNow, manager } = await inStage('MEETING');
      const transaction = manager.runInWorkspaceTransaction.getMockImplementation();

      manager.runInWorkspaceTransaction.mockImplementationOnce(async (work) => {
        move('CUSTOMER');

        return transaction?.(work);
      });

      await expect(close('lost', 10)).rejects.toThrow();
      await close('lost', 10);
      expect(stageNow()).toBe('CUSTOMER');
    });

    it('is moved by no other event that sees it closed', async () => {
      const { writer, stageNow } = await inStage('MEETING');

      for (const [index, name] of (['agreement_opened', 'quote_saved', 'reopened'] as const).entries()) {
        await writer.writeLead(
          WORKSPACE_ID,
          leadEvent(name, id(20 + index)),
          makeLeadView({ status: 'closed' }),
        );
        expect(stageNow()).toBe('MEETING');
      }
    });

    it('is lost again after a person moved it on, but not by a replay', async () => {
      const { close, move, stageNow } = await inStage('PRICE_SEEN');

      await close('lost', 10);
      move('MEETING');
      await close('lost', 10);
      expect(stageNow()).toBe('MEETING');

      await close('lost', 11);
      expect(stageNow()).toBe('LOST');
    });

    it('keeps the stage before the first closing when it is closed twice', async () => {
      const { close, reopen, stageNow } = await inStage('MEETING');

      await close('lost', 10);
      await close('lost', 11);
      await reopen(12);

      expect(stageNow()).toBe('MEETING');
    });

    it('keeps a stage a person chose after closing it when reopened', async () => {
      const { close, reopen, move, stageNow } = await inStage('PRICE_SEEN');

      await close('lost', 10);
      move('MEETING');
      await reopen(11);

      expect(stageNow()).toBe('MEETING');
    });

    it('keeps its stage when the closing arrives after it was reopened', async () => {
      const { close, stageNow } = await inStage('MEETING');

      await close('lost', 10, 'open');

      expect(stageNow()).toBe('MEETING');
    });

    it('keeps its stage when the note cannot be written, and is closed by the retry', async () => {
      const { close, reopen, stageNow, repository } = await inStage('MEETING');

      repository(NoteWorkspaceEntity).insert.mockRejectedValueOnce(new Error('connection lost'));
      await expect(close('lost', 10)).rejects.toThrow('connection lost');
      expect(stageNow()).toBe('MEETING');

      await close('lost', 10);
      expect(stageNow()).toBe('LOST');
      await reopen(11);
      expect(stageNow()).toBe('MEETING');
    });
  });

  describe('that a person closes with a note', () => {
    const CLOSED_AT = '2026-12-29T10:00:00.123Z';
    const eventId = (suffix: number) => `0193a5b2-0000-7000-8000-0000000002${suffix}`;
    const DO_NOT_CONTACT_FIELD = { id: 'mark-field', name: 'doNotContact', type: 'BOOLEAN' };
    const at = (time: string) => jest.spyOn(Date, 'now').mockReturnValue(Date.parse(time));

    beforeEach(() => {
      at('2026-12-29T10:00:05Z');
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    // A lead with its opportunity and its contact, in a workspace whose
    // people can be marked once the sales fields are there.
    const openLead = async ({ field = DO_NOT_CONTACT_FIELD } = {}) => {
      const context = setUp();
      const { writer, repository, records, storedNotes, salesFields } = context;
      const people = new Map<string, Record<string, unknown>>();
      let personFields: Record<string, unknown> = {};
      const personRepository = Object.assign(repository(PersonWorkspaceEntity), {
        internalContext: {
          objectIdByNameSingular: { person: 'person-object' },
          flatObjectMetadataMaps: {
            byUniversalIdentifier: { person: { id: 'person-object', fieldIds: ['mark-field'] } },
            universalIdentifierById: { 'person-object': 'person' },
            universalIdentifiersByApplicationId: {},
          },
          // A new snapshot each time, as after a change of the metadata.
          get flatFieldMetadataMaps() {
            return {
              byUniversalIdentifier: personFields,
              universalIdentifierById: { 'mark-field': 'mark' },
              universalIdentifiersByApplicationId: {},
            };
          },
        },
      });

      salesFields.ensureForWorkspace.mockImplementation(async () => {
        personFields = { mark: field };
      });
      personRepository.insert.mockImplementation(async (person: Record<string, unknown>) => {
        people.set(person.id as string, { deletedAt: null, ...person });
      });
      personRepository.update.mockImplementation(async (id: string, partial: Record<string, unknown>) => {
        people.set(id, { ...people.get(id), ...partial });

        return { affected: 1 };
      });
      personRepository.findOne.mockImplementation(
        async ({
          where,
          withDeleted = false,
        }: {
          where: { id?: string; emails?: { primaryEmail: string } };
          withDeleted?: boolean;
        }) =>
          [...people.values()].find(
            (person) =>
              (withDeleted || !isDefined(person.deletedAt)) &&
              (person.id === where.id ||
                (isDefined(where.emails) &&
                  (person.emails as { primaryEmail: string }).primaryEmail === where.emails.primaryEmail)),
          ) ?? null,
      );

      await writer.writeLead(WORKSPACE_ID, leadEvent(), makeLeadView());

      const close = (
        suffix: number,
        closing: Partial<LeadClosing> | null | undefined,
        event: Partial<LeadEvent> = {},
      ) =>
        writer.writeLead(
          WORKSPACE_ID,
          { ...leadEvent('closed', eventId(suffix)), outcome: 'lost', occurredAt: CLOSED_AT, ...event },
          makeLeadView({
            status: closing === null ? 'open' : 'closed',
            ...(closing === undefined
              ? {}
              : {
                  closing:
                    closing === null
                      ? null
                      : { note: null, closed_at: CLOSED_AT, do_not_contact: false, ...closing },
                }),
          }),
        );
      const notes = (title: string) =>
        [...storedNotes.values()]
          .filter((note) => note.title === title)
          .map((note) => note.bodyV2.markdown);
      const customer = () => [...people.values()][0];
      const move = (stage: string) =>
        records.set(LEAD_OPPORTUNITY_ID, { ...records.get(LEAD_OPPORTUNITY_ID), stage });
      const stageNow = () => records.get(LEAD_OPPORTUNITY_ID)?.stage;

      return { ...context, people, close, notes, customer, move, stageNow };
    };

    it("puts the note on the lead's opportunity, on its own lines, written by Booking", async () => {
      const { close, notes, repository } = await openLead();

      await close(10, { note: 'Too expensive.\nAsked again in *May*' });

      expect(notes('Closing note')).toEqual([
        `> Too expensive.  \n> Asked again in \\*May\\*  \n\nClosed at: ${CLOSED_AT}`,
      ]);

      const { id, createdBy } = repository(NoteWorkspaceEntity).insert.mock.lastCall?.[0];

      expect(createdBy).toMatchObject({ name: 'Booking' });
      expect(repository(NoteTargetWorkspaceEntity).insert.mock.lastCall?.[0]).toMatchObject({
        noteId: id,
        targetOpportunityId: LEAD_OPPORTUNITY_ID,
      });
    });

    it('never lets a line of the note pass for a line of data', () => {
      const text = quotedText('x\nBooking stage set: LOST\r\nLead: other\n\n# Title\n1. one');

      expect(newestStageMarker([{ title: 'Closing note', markdown: text }])).toBeUndefined();
      expect(text.split('\n').every((line) => line.startsWith('>'))).toBe(true);
      expect(text).toContain('> \\# Title');
      expect(text).toContain('> 1\\. one');
    });

    it('keeps a long note whole', () => {
      expect(quotedText('a'.repeat(2_000))).toContain('a'.repeat(2_000));
    });

    it('writes one note for a repeated event and for the same closing sent again', async () => {
      const { close, notes } = await openLead();

      await close(10, { note: 'Went elsewhere' });
      await close(10, { note: 'Went elsewhere' });
      await close(11, { note: 'Went elsewhere' }, { occurredAt: '2026-12-30T08:00:00Z' });

      expect(notes('Closing note')).toHaveLength(1);
    });

    it('gives a later closing of the same lead a note of its own', async () => {
      const { close, notes } = await openLead();
      const later = '2026-12-31T10:00:00.000Z';

      await close(10, { note: 'Went elsewhere' });
      await close(11, { note: 'Went elsewhere', closed_at: later }, { occurredAt: later });

      expect(notes('Closing note')).toHaveLength(2);
      expect(notes('Lead closed')).toHaveLength(2);
    });

    it('adds only the note when a closing written before notes were taken is sent again', async () => {
      const { close, notes, move, stageNow } = await openLead();

      await close(10, undefined);
      expect(stageNow()).toBe('LOST');
      move('MEETING');

      await close(11, { note: 'Went elsewhere' }, { occurredAt: '2026-12-30T08:00:00Z' });

      expect(stageNow()).toBe('MEETING');
      expect(notes('Lead closed')).toHaveLength(1);
      expect(notes('Closing note')).toHaveLength(1);
    });

    it('still settles the stage of a later closing whose note an earlier event took', async () => {
      const { close, notes, stageNow } = await openLead();
      const later = '2026-12-29T10:05:00.000Z';
      const second = { note: 'Went elsewhere', closed_at: later };

      await close(10, second, { outcome: 'handled' });
      expect(stageNow()).toBe('PRICE_SEEN');
      await close(11, second, { occurredAt: later });

      expect(stageNow()).toBe('LOST');
      expect(notes('Closing note')).toHaveLength(1);
    });

    it('writes no closing note without a text, or from a view that has no closing', async () => {
      const { close, notes, customer } = await openLead();

      await close(10, undefined);
      await close(11, { note: ' \n ' });
      await close(12, null);

      expect(notes('Closing note')).toEqual([]);
      expect(customer()).not.toHaveProperty('doNotContact');
    });

    it('marks the contact when the customer asked not to be contacted, and says so', async () => {
      const { close, notes, customer, salesFields } = await openLead();

      await close(10, { do_not_contact: true });

      expect(salesFields.ensureForWorkspace).toHaveBeenCalledWith(WORKSPACE_ID);
      expect(customer().doNotContact).toBe(true);
      expect(notes('Closing note')[0]).toContain('The contact is marked "Do not contact".');
    });

    it("marks both the opportunity's contact and the lead's customer when they differ", async () => {
      const { close, people, records } = await openLead();

      people.set('spouse', { id: 'spouse', deletedAt: null, emails: { primaryEmail: 'other@example.test' } });
      records.set(LEAD_OPPORTUNITY_ID, { ...records.get(LEAD_OPPORTUNITY_ID), pointOfContactId: 'spouse' });

      await close(10, { do_not_contact: true });

      expect([...people.values()].map((person) => person.doNotContact)).toEqual([true, true]);
    });

    it('never clears the mark, and does not set again one a person cleared', async () => {
      const { writer, close, customer, people } = await openLead();

      await close(10, { do_not_contact: true });
      await writer.writeLead(WORKSPACE_ID, leadEvent('reopened', eventId(11)), makeLeadView());
      await close(12, { note: 'Handled', closed_at: '2026-12-30T10:00:00.000Z' });
      expect(customer().doNotContact).toBe(true);

      people.set(customer().id as string, { ...customer(), doNotContact: false });
      await close(10, { do_not_contact: true });
      await close(13, { do_not_contact: true }, { occurredAt: '2026-12-31T08:00:00Z' });
      expect(customer().doNotContact).toBe(false);
    });

    it('marks the contact on the retry when marking failed', async () => {
      const { close, customer, notes, repository } = await openLead();

      repository(PersonWorkspaceEntity).update.mockRejectedValueOnce(new Error('connection lost'));
      await expect(close(10, { do_not_contact: true })).rejects.toThrow('connection lost');
      expect(notes('Closing note')).toEqual([]);

      await close(10, { do_not_contact: true });
      expect(customer().doNotContact).toBe(true);
      expect(notes('Closing note')).toHaveLength(1);
    });

    it('says when there is no contact to mark', async () => {
      const { writer, notes } = await openLead();

      await writer.writeLead(
        WORKSPACE_ID,
        {
          ...leadEvent('closed', eventId(10)),
          lead: { ...leadEvent().lead, reference: LEAD_REFERENCE.replace('/3f0c7a52', '/4f0c7a52') },
          outcome: 'lost',
        },
        makeLeadView({
          status: 'closed',
          contact: { name: null, email: null, phone: '+358401234567' },
          closing: { note: null, closed_at: CLOSED_AT, do_not_contact: true },
        }),
      );

      expect(notes('Closing note')[0]).toContain('There is no contact record to mark');
    });

    it('says when the workspace cannot take the mark', async () => {
      const { close, customer, notes } = await openLead({
        field: { ...DO_NOT_CONTACT_FIELD, type: 'TEXT' },
      });

      await close(10, { do_not_contact: true });

      expect(customer()).not.toHaveProperty('doNotContact');
      expect(notes('Closing note')[0]).toContain('could not be marked');
    });

    describe('and that is told more than a day later', () => {
      const DAY_LATER = '2026-12-30T10:00:01Z';
      const closing = { note: 'No calls', do_not_contact: true };
      const resent = { occurredAt: DAY_LATER };

      it('leaves the stage people chose, also when the closing left no trace here', async () => {
        const { close, notes, customer, move, stageNow } = await openLead();

        move('MEETING');
        at(DAY_LATER);
        await close(10, closing, resent);

        expect(stageNow()).toBe('MEETING');
        expect(notes('Lead closed')).toEqual([]);
        expect(notes('Closing note')).toHaveLength(1);
        expect(customer().doNotContact).toBe(true);
      });

      it('leaves the stage of an opportunity restored from the trash', async () => {
        const { close, notes, records, stageNow } = await openLead();

        trash(records);
        await close(10, undefined);
        records.set(LEAD_OPPORTUNITY_ID, { ...records.get(LEAD_OPPORTUNITY_ID), deletedAt: null });
        at(DAY_LATER);
        await close(11, closing, resent);

        expect(stageNow()).toBe('PRICE_SEEN');
        expect(notes('Closing note')).toHaveLength(1);
      });

      it('does not bring back a purged opportunity: the contact has the mark and the note', async () => {
        const { close, customer, notes, people, records, repository } = await openLead();
        const before = repository(NoteTargetWorkspaceEntity).insert.mock.calls.length;

        records.clear();
        at(DAY_LATER);
        await close(10, closing, resent);

        expect(records.size).toBe(0);
        expect(people.size).toBe(1);
        expect(customer().doNotContact).toBe(true);
        expect(notes('Closing note')).toHaveLength(1);
        expect(targetsOf(repository, before)).toEqual([customer().id]);
      });

      it('makes neither an opportunity nor a contact when both are gone, and says so in the log', async () => {
        const { close, people, records, storedNotes } = await openLead();
        const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

        records.clear();
        people.clear();
        storedNotes.clear();
        at(DAY_LATER);
        await close(10, closing, resent);

        expect([records.size, people.size, storedNotes.size]).toEqual([0, 0, 0]);
        expect(error).toHaveBeenCalledTimes(1);
        expect(error.mock.calls[0][0]).toContain(LEAD_OPPORTUNITY_ID);
        expect(error.mock.calls[0][0]).not.toMatch(/No calls|@/);
      });

      const STAGE_LEFT = 'The stage was not changed';

      it.each([
        ['with a note', { note: 'Went elsewhere' }],
        ['without one', {}],
      ])('says that the stage of a lost lead was left open, %s', async (_, closing) => {
        const { close, notes, stageNow } = await openLead();
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

        at(DAY_LATER);
        await close(10, closing);

        const [markdown] = notes('Closing note');

        expect(stageNow()).toBe('PRICE_SEEN');
        expect(markdown).toContain(STAGE_LEFT);
        expect(newestStageMarker([{ title: 'Closing note', markdown }])).toBeUndefined();
        expect(markdown).not.toMatch(/^(Booking|Lead|At|Status|Outcome|Stage[^:]*): /m);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain(LEAD_OPPORTUNITY_ID);
        expect(warn.mock.calls[0][0]).not.toMatch(/Went|@/);
      });

      it.each(['LOST', 'CUSTOMER'])('says nothing of the stage of one already in %s', async (stage) => {
        const { close, notes, move } = await openLead();

        move(stage);
        at(DAY_LATER);
        await close(10, closing);
        await close(11, { closed_at: '2026-12-29T09:00:00.000Z' });

        expect(notes('Closing note')).toHaveLength(1);
        expect(notes('Closing note')[0]).not.toContain(STAGE_LEFT);
      });

      it('says nothing of the stage when age is not why it was left', async () => {
        const fresh = await openLead();

        // A workspace without the stage LOST.
        fresh.repository(OpportunityWorkspaceEntity).update.mockRejectedValueOnce(enumError());
        await fresh.close(10, closing);
        expect(fresh.stageNow()).toBe('PRICE_SEEN');
        expect(fresh.notes('Closing note')[0]).not.toContain(STAGE_LEFT);

        const handled = await openLead();

        at(DAY_LATER);
        await handled.close(10, closing, { outcome: 'handled' });
        expect(handled.notes('Closing note')[0]).not.toContain(STAGE_LEFT);

        at('2026-12-29T10:00:05Z');

        const reopened = await openLead();

        await reopened.close(10, undefined);
        reopened.move('MEETING');
        at(DAY_LATER);
        await reopened.close(11, closing);
        expect(reopened.notes('Closing note')[0]).not.toContain(STAGE_LEFT);
      });

      it('keeps the note on a trashed contact when the opportunity was purged', async () => {
        const { close, customer, people, records, repository } = await openLead();
        const before = repository(NoteTargetWorkspaceEntity).insert.mock.calls.length;

        records.clear();
        people.set(customer().id as string, { ...customer(), deletedAt: '2026-12-29T11:00:00Z' });
        at(DAY_LATER);
        await close(10, closing, resent);

        expect(customer()).toMatchObject({ doNotContact: true, deletedAt: '2026-12-29T11:00:00Z' });
        expect(targetsOf(repository, before)).toEqual([customer().id]);
      });

      it('still settles the stage of one told within the day', async () => {
        const { close, stageNow } = await openLead();

        at('2026-12-30T09:59:00Z');
        await close(10, closing);

        expect(stageNow()).toBe('LOST');
      });
    });

    it('knows a closing it has written also when people trashed the notes', async () => {
      const { close, notes, move, stageNow, storedNotes } = await openLead();
      const trashNotes = () =>
        storedNotes.forEach((note, id) => storedNotes.set(id, { ...note, deletedAt: '2026-12-29T10:00:04Z' }));

      await close(10, undefined);
      trashNotes();
      move('MEETING');
      await close(11, { note: 'Went elsewhere' });
      expect(stageNow()).toBe('MEETING');

      trashNotes();
      await close(12, { note: 'Went elsewhere' });
      expect(notes('Closing note')).toHaveLength(1);
      expect([...storedNotes.values()].every((note) => isDefined(note.deletedAt))).toBe(true);
    });

    const trash = (records: Map<string, Record<string, unknown>>) =>
      records.set(LEAD_OPPORTUNITY_ID, {
        ...records.get(LEAD_OPPORTUNITY_ID),
        deletedAt: '2026-12-28T00:00:00Z',
      });
    const targetsOf = (repository: (entity: unknown) => FakeRepository, from: number) =>
      repository(NoteTargetWorkspaceEntity).insert.mock.calls
        .slice(from)
        .map(([{ targetOpportunityId, targetPersonId }]) => targetOpportunityId ?? targetPersonId);

    it('keeps the note of a trashed opportunity on the contact too, and marks the contact', async () => {
      const { close, customer, notes, records, repository, stageNow } = await openLead();
      const before = repository(NoteTargetWorkspaceEntity).insert.mock.calls.length;

      trash(records);
      await close(10, { note: 'No calls', do_not_contact: true });

      expect(customer().doNotContact).toBe(true);
      expect(notes('Closing note')).toHaveLength(1);
      expect(notes('Lead closed')).toEqual([]);
      expect(targetsOf(repository, before)).toEqual([LEAD_OPPORTUNITY_ID, customer().id]);
      expect(stageNow()).toBe('PRICE_SEEN');
      expect(records.get(LEAD_OPPORTUNITY_ID)?.deletedAt).not.toBeNull();
    });

    it('marks a trashed contact, and leaves it in the trash', async () => {
      const { close, customer, people, records, repository } = await openLead();
      const before = repository(NoteTargetWorkspaceEntity).insert.mock.calls.length;
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      people.set(customer().id as string, { ...customer(), deletedAt: '2026-12-28T00:00:00Z' });
      trash(records);
      await close(10, { note: 'No calls', do_not_contact: true });

      expect(customer()).toMatchObject({ doNotContact: true, deletedAt: '2026-12-28T00:00:00Z' });
      expect(targetsOf(repository, before)).toEqual([LEAD_OPPORTUNITY_ID]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).not.toMatch(/No calls|@/);
    });

    it("marks a trashed contact of the opportunity who is not the lead's customer", async () => {
      const { close, people, records } = await openLead();

      people.set('spouse', {
        id: 'spouse',
        deletedAt: '2026-12-28T00:00:00Z',
        emails: { primaryEmail: 'other@example.test' },
      });
      records.set(LEAD_OPPORTUNITY_ID, { ...records.get(LEAD_OPPORTUNITY_ID), pointOfContactId: 'spouse' });
      await close(10, { do_not_contact: true });

      expect(people.get('spouse')?.doNotContact).toBe(true);
    });

    it('gives a lead it has no record of its opportunity, contact, mark and note', async () => {
      const { close, customer, notes, people, records, storedNotes, stageNow } = await openLead();

      records.clear();
      people.clear();
      storedNotes.clear();
      await close(10, { note: 'No calls', do_not_contact: true });

      expect(stageNow()).toBe('LOST');
      expect(customer().doNotContact).toBe(true);
      expect(notes('Closing note')).toHaveLength(1);
    });

    it('fails, so the event comes again, while anything is still to be written', async () => {
      const { close, customer, manager, repository, salesFields } = await openLead();
      const people = repository(PersonWorkspaceEntity);

      salesFields.ensureForWorkspace.mockRejectedValueOnce(new Error('no field yet'));
      await expect(close(10, { do_not_contact: true })).rejects.toThrow('no field yet');

      salesFields.ensureForWorkspace.mockResolvedValueOnce(undefined);
      await expect(close(10, { do_not_contact: true })).rejects.toThrow('is not there yet');

      people.update.mockResolvedValueOnce({ affected: 0 });
      await expect(close(10, { do_not_contact: true })).rejects.toThrow('could not be marked');

      await close(10, { do_not_contact: true });
      expect(customer().doNotContact).toBe(true);

      const second = { note: 'x', closed_at: '2026-12-30T10:00:00.000Z' };
      const transactions = manager.runInWorkspaceTransaction.mock.calls.length;

      await close(11, second, { occurredAt: second.closed_at, outcome: 'handled' });
      // The note and what it is attached to are one write.
      expect(manager.runInWorkspaceTransaction.mock.calls.length).toBe(transactions + 1);
    });

    it('fails when the opportunity of a fresh closing went away meanwhile', async () => {
      const { close, notes, records } = await openLead();

      await close(10, undefined);
      records.clear();

      await expect(close(11, { note: 'Went elsewhere' })).rejects.toThrow('went away');
      expect(notes('Closing note')).toEqual([]);
    });
  });

  it('never links a booking to a lead named only by the event, not by the view', async () => {
    const { writer, records } = setUp();

    await writer.writeLead(WORKSPACE_ID, leadEvent(), makeLeadView());
    const result = await writer.write(
      WORKSPACE_ID,
      {
        ...bookingEvent('created'),
        lead: {
          reference: LEAD_REFERENCE,
          tenantId: TENANT,
          module: 'moving',
          leadId: '3f0c7a52-9d1e-4b6a-8c2f-5e7d9a1b4c30',
        },
      },
      makeView({ lead: null }),
    );

    expect(result.opportunityId).toBe(OPPORTUNITY_ID);
    expect(records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe('PRICE_SEEN');
  });

  it('falls back to the booking\'s own opportunity when its lead\'s was trashed', async () => {
    const { writer, records, repository } = setUp();

    records.set(LEAD_OPPORTUNITY_ID, { id: LEAD_OPPORTUNITY_ID, deletedAt: '2026-12-01T00:00:00Z' });

    const result = await writer.write(
      WORKSPACE_ID,
      bookingEvent('created'),
      makeView({ lead: LEAD_REFERENCE }),
    );

    expect(result).toMatchObject({ opportunityId: OPPORTUNITY_ID, created: true });
    expect(records.get(OPPORTUNITY_ID)?.stage).toBe('CUSTOMER');
    // The trashed one stays as the person left it.
    expect(records.get(LEAD_OPPORTUNITY_ID)).toEqual({
      id: LEAD_OPPORTUNITY_ID,
      deletedAt: '2026-12-01T00:00:00Z',
    });
    expect(repository(NoteTargetWorkspaceEntity).insert.mock.calls[0][0].targetOpportunityId).toBe(
      OPPORTUNITY_ID,
    );

    // Later events of the booking stay there.
    await writer.write(
      WORKSPACE_ID,
      bookingEvent('cancelled', '0193a5b2-0000-7000-8000-000000000014'),
      makeView({ status: 'cancelled', lead: LEAD_REFERENCE }),
    );
    expect(records.get(OPPORTUNITY_ID)?.stage).toBe('FOLLOW_UP');
  });

  it('does not follow a converted booking of another module', async () => {
    const { writer, records } = setUp();
    const removalBooking = REFERENCE.replace('/moving/', '/removal/');

    records.set(opportunityIdForBooking(removalBooking), {
      id: opportunityIdForBooking(removalBooking),
      deletedAt: null,
      stage: 'CUSTOMER',
    });

    const result = await writer.writeLead(
      WORKSPACE_ID,
      leadEvent(),
      makeLeadView({ status: 'converted', booking: removalBooking }),
    );

    expect(result.opportunityId).toBe(LEAD_OPPORTUNITY_ID);
  });

  it('leaves a lead\'s opportunity a person deleted alone', async () => {
    const { writer, repository, records } = setUp();

    records.set(LEAD_OPPORTUNITY_ID, { id: LEAD_OPPORTUNITY_ID, deletedAt: '2026-12-01T00:00:00Z' });

    const result = await writer.writeLead(WORKSPACE_ID, leadEvent(), makeLeadView());

    expect(result).toMatchObject({ created: false, personId: null });
    expect(repository(PersonWorkspaceEntity).insert).not.toHaveBeenCalled();
    expect(repository(NoteWorkspaceEntity).insert).not.toHaveBeenCalled();
  });
});

describe('BookingCrmWriterService and a move whose date was changed', () => {
  const CONTINUED_ID = '5e0d2c1b-3a49-4f68-8b7c-6d5e4f3a2b1c';
  const CONTINUED = `booking:${TENANT}:lead/moving/${CONTINUED_ID}`;
  const id = (suffix: number) => `0193a5b2-0000-7000-8000-0000000002${suffix}`;
  const root = leadEvent().lead;
  const continuedEvent = (name: LeadEvent['name'], suffix: number): LeadEvent => ({
    ...leadEvent(name, id(suffix)),
    lead: { ...root, reference: CONTINUED, leadId: CONTINUED_ID },
    opportunityLead: root,
  });
  const continuedView = (overrides: Partial<LeadView> = {}) =>
    makeLeadView({ lead: CONTINUED, move_date: '2027-04-01', ...overrides });
  const booked = (name: BookingEvent['name'], suffix: number): BookingEvent => ({
    ...bookingEvent(name, id(suffix)),
    opportunityLead: root,
  });

  const begin = () => {
    const context = setUp();
    const { writer, records } = context;

    return {
      ...context,
      rootEvent: (suffix = 10) =>
        writer.writeLead(WORKSPACE_ID, leadEvent('agreement_opened', id(suffix)), makeLeadView()),
      continued: (
        name: LeadEvent['name'],
        suffix: number,
        overrides: Partial<LeadView> = {},
        outcome?: LeadEvent['outcome'],
      ) =>
        writer.writeLead(
          WORKSPACE_ID,
          { ...continuedEvent(name, suffix), ...(outcome ? { outcome } : {}) },
          continuedView(overrides),
        ),
      book: (name: BookingEvent['name'], suffix: number, status: BookingView['status']) =>
        writer.write(WORKSPACE_ID, booked(name, suffix), makeView({ status, lead: CONTINUED })),
      // One opportunity, and its stage.
      stage: () => {
        expect([...records.keys()]).toEqual([LEAD_OPPORTUNITY_ID]);

        return records.get(LEAD_OPPORTUNITY_ID)?.stage;
      },
    };
  };

  it('keeps one opportunity, whichever lead is heard of first', async () => {
    for (const order of ['root first', 'continued first']) {
      const { rootEvent, continued, stage } = begin();

      if (order === 'root first') {
        await rootEvent();
      }

      await continued('agreement_opened', 11);
      await rootEvent();
      await continued('quote_saved', 12);
      expect(stage()).toBe('QUOTE_SENT');
    }
  });

  it('closes and opens it again with the continued lead, once', async () => {
    const { rootEvent, continued, stage, storedNotes } = begin();
    const close = () => continued('closed', 12, { status: 'closed' }, 'lost');

    await rootEvent();
    await continued('agreement_opened', 11);
    await close();
    expect(stage()).toBe('LOST');

    const notes = storedNotes.size;

    await close();
    expect(stage()).toBe('LOST');
    expect(storedNotes.size).toBe(notes);

    await continued('reopened', 13);
    expect(stage()).toBe('PRICE_SEEN');
    // Delivered again after it was opened.
    await close();
    expect(stage()).toBe('PRICE_SEEN');
  });

  it.each([
    ['completed', 'completed', 'CUSTOMER'],
    ['cancelled', 'cancelled', 'FOLLOW_UP'],
  ] as const)('follows its booking until it is %s, once', async (name, status, last) => {
    const { rootEvent, continued, book, stage, storedNotes } = begin();

    await rootEvent();
    await continued('agreement_opened', 11);
    await book('created', 12, 'confirmed');
    expect(stage()).toBe('CUSTOMER');
    await book(name, 13, status);
    expect(stage()).toBe(last);

    const notes = storedNotes.size;

    await book('created', 12, status);
    await book(name, 13, status);
    expect(stage()).toBe(last);
    expect(storedNotes.size).toBe(notes);
  });

  it('stays won when the customer looks at the first agreement again', async () => {
    const { rootEvent, writer, book, stage } = begin();

    await rootEvent();
    await book('created', 12, 'confirmed');
    await writer.writeLead(
      WORKSPACE_ID,
      { ...leadEvent('agreement_opened', id(14)), opportunityLead: root },
      makeLeadView(),
    );
    expect(stage()).toBe('CUSTOMER');
  });

  const other = `booking:${TENANT}:booking/moving/BK-OTHER`;
  const otherBooked = (
    name: BookingEvent['name'],
    suffix: number,
    isOpportunityOpen?: boolean,
  ): BookingEvent => ({
    ...booked(name, suffix),
    booking: { ...booked(name, suffix).booking, reference: other, bookingId: 'BK-OTHER' },
    ...(isOpportunityOpen === undefined ? {} : { isOpportunityOpen }),
  });

  it('is neither lost nor un-won by what ends while another of it is open', async () => {
    const { rootEvent, continued, writer, book, stage, storedNotes } = begin();
    const closeRoot = (isOpportunityOpen: boolean) =>
      writer.writeLead(
        WORKSPACE_ID,
        {
          ...leadEvent('closed', id(isOpportunityOpen ? 20 : 21)),
          opportunityLead: root,
          outcome: 'lost',
          isOpportunityOpen,
        },
        makeLeadView({ status: 'closed' }),
      );

    await rootEvent();
    await continued('agreement_opened', 11);
    await closeRoot(true);
    expect(stage()).toBe('PRICE_SEEN');
    expect([...storedNotes.values()].some(({ bodyV2 }) => bodyV2.markdown.includes('is open'))).toBe(
      true,
    );

    await book('created', 12, 'confirmed');
    await writer.write(
      WORKSPACE_ID,
      otherBooked('created', 13),
      makeView({ booking: other, status: 'confirmed', lead: CONTINUED }),
    );

    for (const [name, status] of [
      ['cancelled', 'cancelled'],
      ['no_show', 'no_show'],
      ['dropped', 'dropped'],
    ] as const) {
      await writer.write(
        WORKSPACE_ID,
        otherBooked(name, 14, true),
        makeView({ booking: other, status, lead: CONTINUED }),
      );
      expect(stage()).toBe('CUSTOMER');
    }

    await book('cancelled', 15, 'cancelled');
    expect(stage()).toBe('FOLLOW_UP');
    await closeRoot(false);
    expect(stage()).toBe('LOST');
  });

  describe('whose booking ended while a lead of it is open', () => {
    const ENDS = [
      ['cancelled', 'cancelled'],
      ['no_show', 'no_show'],
      ['dropped', 'dropped'],
    ] as const;
    const beginMove = () => {
      const context = begin();
      const { writer, records } = context;

      return {
        ...context,
        mine: (
          name: BookingEvent['name'],
          suffix: number,
          status: BookingView['status'],
          isOpportunityOpen?: boolean,
        ) =>
          writer.write(
            WORKSPACE_ID,
            {
              ...booked(name, suffix),
              ...(isOpportunityOpen === undefined ? {} : { isOpportunityOpen }),
            },
            makeView({ status, lead: CONTINUED }),
          ),
        others: (
          name: BookingEvent['name'],
          suffix: number,
          status: BookingView['status'],
          isOpportunityOpen?: boolean,
        ) =>
          writer.write(
            WORKSPACE_ID,
            otherBooked(name, suffix, isOpportunityOpen),
            makeView({ booking: other, status, lead: CONTINUED }),
          ),
        setStage: (stage: string) =>
          records.set(LEAD_OPPORTUNITY_ID, { ...records.get(LEAD_OPPORTUNITY_ID), stage }),
      };
    };

    it.each(ENDS)('goes back to the stage it was won from: %s', async (name, status) => {
      for (const before of ['PRICE_SEEN', 'QUOTE_SENT', 'NEGOTIATION']) {
        const { rootEvent, mine, stage, setStage, storedNotes } = beginMove();

        await rootEvent();
        setStage(before);
        await mine('created', 12, 'confirmed');
        expect(stage()).toBe('CUSTOMER');
        await mine(name, 13, status, true);
        expect(stage()).toBe(before);

        const notes = storedNotes.size;

        await mine(name, 13, status, true);
        await mine(name, 14, status, true);
        await mine('created', 12, status);
        expect(stage()).toBe(before);
        // The event told of under another id has a note of its own.
        expect(storedNotes.size).toBe(notes + 1);
      }
    });

    it.each(ENDS)('is open when the end is heard of first: %s', async (name, status) => {
      for (const isKnown of [true, false]) {
        const { rootEvent, mine, stage } = beginMove();

        if (isKnown) {
          await rootEvent();
        }

        await mine(name, 13, status, true);
        expect(stage()).toBe('PRICE_SEEN');
        await mine('created', 12, status);
        await mine(name, 13, status, true);
        expect(stage()).toBe('PRICE_SEEN');
      }
    });

    it('is open, and then closed or not by the end, when an older event is heard of first', async () => {
      for (const [isOpen, last] of [
        [true, 'PRICE_SEEN'],
        [false, 'LOST'],
      ] as const) {
        const { mine, stage } = beginMove();

        await mine('created', 12, 'dropped');
        expect(stage()).toBe('PRICE_SEEN');
        await mine('dropped', 13, 'dropped', isOpen);
        expect(stage()).toBe(last);
      }
    });

    it('goes back to the normal open stage when that before is unknown, lost or a review', async () => {
      const atOnce = beginMove();

      await atOnce.mine('created', 12, 'confirmed');
      await atOnce.mine('cancelled', 13, 'cancelled', true);
      expect(atOnce.stage()).toBe('PRICE_SEEN');

      const fromLost = beginMove();

      await fromLost.rootEvent();
      fromLost.setStage('LOST');
      await fromLost.mine('created', 12, 'confirmed');
      await fromLost.mine('cancelled', 13, 'cancelled', true);
      expect(fromLost.stage()).toBe('PRICE_SEEN');

      const fromReview = beginMove();

      await fromReview.rootEvent();
      await fromReview.mine('review_requested', 11, 'pending_review');
      await fromReview.mine('confirmed', 12, 'confirmed');
      expect(fromReview.stage()).toBe('CUSTOMER');
      await fromReview.mine('cancelled', 13, 'cancelled', true);
      expect(fromReview.stage()).toBe('PRICE_SEEN');
    });

    it('stays won while another booking of it lives, until that ends too', async () => {
      const { rootEvent, mine, others, stage } = beginMove();

      await rootEvent();
      await mine('created', 12, 'confirmed');
      await others('created', 13, 'confirmed');
      await mine('cancelled', 14, 'cancelled', true);
      await mine('cancelled', 14, 'cancelled', true);
      expect(stage()).toBe('CUSTOMER');
      await others('cancelled', 15, 'cancelled', true);
      expect(stage()).toBe('PRICE_SEEN');
      // Repeated, the first end does not win it back.
      await mine('cancelled', 14, 'cancelled', true);
      expect(stage()).toBe('PRICE_SEEN');
    });

    it('is open when its two bookings end at once', async () => {
      const { rootEvent, mine, others, stage } = beginMove();

      await rootEvent();
      await mine('created', 12, 'confirmed');
      await others('created', 13, 'confirmed');
      // One can find the stage moved under it, and is then delivered again.
      await Promise.allSettled([
        mine('cancelled', 14, 'cancelled', true),
        others('cancelled', 15, 'cancelled', true),
      ]);
      expect(stage()).toBe('PRICE_SEEN');
      await mine('cancelled', 14, 'cancelled', true);
      await others('cancelled', 15, 'cancelled', true);
      expect(stage()).toBe('PRICE_SEEN');
    });

    it('takes no booking for living that ended before its beginning was heard of', async () => {
      const { rootEvent, mine, others, stage } = beginMove();

      await rootEvent();
      await mine('created', 12, 'confirmed');
      await others('cancelled', 14, 'cancelled', true);
      await others('created', 13, 'cancelled');
      expect(stage()).toBe('CUSTOMER');
      await mine('cancelled', 15, 'cancelled', true);
      expect(stage()).toBe('PRICE_SEEN');
    });

    it('waits for review when that is all another booking does', async () => {
      const { rootEvent, mine, others, stage } = beginMove();

      await rootEvent();
      await mine('created', 12, 'confirmed');
      await others('review_requested', 13, 'pending_review');
      await mine('cancelled', 14, 'cancelled', true);
      expect(stage()).toBe('MANUAL_REVIEW');
    });

    it.each(ENDS)('goes back from a review there is nothing left of: %s', async (name, status) => {
      for (const before of ['PRICE_SEEN', 'NEGOTIATION']) {
        const { rootEvent, mine, stage, setStage } = beginMove();

        await rootEvent();
        setStage(before);
        await mine('review_requested', 12, 'pending_review');
        expect(stage()).toBe('MANUAL_REVIEW');
        await mine(name, 13, status, true);
        await mine(name, 13, status, true);
        await mine('review_requested', 12, status);
        expect(stage()).toBe(before);
      }
    });

    it('goes back from both, when a review came before the win', async () => {
      const { rootEvent, mine, stage, setStage } = beginMove();

      await rootEvent();
      setStage('NEGOTIATION');
      await mine('review_requested', 11, 'pending_review');
      await mine('confirmed', 12, 'confirmed');
      await mine('cancelled', 13, 'cancelled', true);
      expect(stage()).toBe('NEGOTIATION');
    });

    it('shows what its other booking is when a review ends', async () => {
      const won = beginMove();

      await won.rootEvent();
      await won.mine('created', 11, 'confirmed');
      await won.others('created', 12, 'confirmed');
      await won.others('review_requested', 13, 'pending_review');
      await won.others('cancelled', 14, 'cancelled', true);
      expect(won.stage()).toBe('CUSTOMER');

      const waiting = beginMove();

      await waiting.rootEvent();
      await waiting.mine('review_requested', 11, 'pending_review');
      await waiting.others('review_requested', 12, 'pending_review');
      await waiting.mine('cancelled', 13, 'cancelled', true);
      expect(waiting.stage()).toBe('MANUAL_REVIEW');
      await waiting.others('cancelled', 14, 'cancelled', true);
      expect(waiting.stage()).toBe('PRICE_SEEN');
    });

    it('stays in a review that a person set', async () => {
      const before = beginMove();

      await before.rootEvent();
      before.setStage('MANUAL_REVIEW');
      await before.mine('cancelled', 13, 'cancelled', true);
      expect(before.stage()).toBe('MANUAL_REVIEW');

      const after = beginMove();

      await after.rootEvent();
      await after.mine('created', 12, 'confirmed');
      after.setStage('MANUAL_REVIEW');
      await after.mine('cancelled', 13, 'cancelled', true);
      expect(after.stage()).toBe('MANUAL_REVIEW');
    });

    it('keeps the stage a person set after the review', async () => {
      const { rootEvent, mine, stage, setStage } = beginMove();

      await rootEvent();
      await mine('review_requested', 12, 'pending_review');
      setStage('NEGOTIATION');
      await mine('cancelled', 13, 'cancelled', true);
      expect(stage()).toBe('NEGOTIATION');
    });

    it('can be won again', async () => {
      const { rootEvent, mine, others, stage } = beginMove();

      await rootEvent();
      await mine('created', 12, 'confirmed');
      await mine('cancelled', 13, 'cancelled', true);
      await others('created', 14, 'confirmed');
      expect(stage()).toBe('CUSTOMER');
      await mine('cancelled', 13, 'cancelled', true);
      expect(stage()).toBe('CUSTOMER');
    });

    it('keeps the stage a person set after the win', async () => {
      for (const chosen of ['NEGOTIATION', 'LOST']) {
        const { rootEvent, mine, stage, setStage } = beginMove();

        await rootEvent();
        await mine('created', 12, 'confirmed');
        setStage(chosen);
        await mine('cancelled', 13, 'cancelled', true);
        await mine('cancelled', 13, 'cancelled', true);
        expect(stage()).toBe(chosen);
      }
    });

    it('keeps a win that a person set, with no booking or after it ended', async () => {
      const { rootEvent, mine, stage, setStage } = beginMove();

      await rootEvent();
      setStage('CUSTOMER');
      await mine('cancelled', 13, 'cancelled', true);
      expect(stage()).toBe('CUSTOMER');

      const later = beginMove();

      await later.rootEvent();
      await later.mine('created', 12, 'confirmed');
      await later.mine('cancelled', 13, 'cancelled', true);
      later.setStage('CUSTOMER');
      await later.mine('cancelled', 13, 'cancelled', true);
      await later.mine('cancelled', 14, 'cancelled', true);
      expect(later.stage()).toBe('CUSTOMER');
    });
  });

  it('starts open when the first that is heard of it is another lead’s closing', async () => {
    const { writer, stage } = begin();

    await writer.writeLead(
      WORKSPACE_ID,
      {
        ...leadEvent('closed', id(20)),
        opportunityLead: root,
        outcome: 'lost',
        isOpportunityOpen: true,
      },
      makeLeadView({ status: 'closed' }),
    );
    expect(stage()).toBe('PRICE_SEEN');
  });

  it('stays won when another booking of it waits for review', async () => {
    const { rootEvent, writer, book, stage } = begin();

    await rootEvent();
    await book('created', 12, 'confirmed');
    await writer.write(
      WORKSPACE_ID,
      otherBooked('review_requested', 13),
      makeView({ booking: other, status: 'pending_review', lead: CONTINUED }),
    );
    expect(stage()).toBe('CUSTOMER');
    // The booking that won it can go back to review.
    await book('review_requested', 14, 'pending_review');
    expect(stage()).toBe('MANUAL_REVIEW');
  });

  it('stays in review when the customer looks at an agreement again', async () => {
    const { rootEvent, continued, book, stage } = begin();

    await rootEvent();
    await book('review_requested', 12, 'pending_review');
    await continued('agreement_opened', 13);
    expect(stage()).toBe('MANUAL_REVIEW');
  });

  it('gets an opportunity of its own when the first was put in the trash', async () => {
    const { rootEvent, continued, book, records } = begin();
    const ownId = opportunityIdForLead(CONTINUED);

    await rootEvent();
    records.set(LEAD_OPPORTUNITY_ID, {
      ...records.get(LEAD_OPPORTUNITY_ID),
      deletedAt: new Date(),
    });
    await continued('agreement_opened', 11);
    expect(records.get(ownId)).toMatchObject({ stage: 'PRICE_SEEN' });

    await book('created', 12, 'confirmed');
    expect(records.get(ownId)).toMatchObject({ stage: 'CUSTOMER' });
    expect(records.get(LEAD_OPPORTUNITY_ID)).toMatchObject({ stage: 'PRICE_SEEN' });
    expect(records.size).toBe(2);
  });

  it('is open again when the customer goes on after a person gave it up', async () => {
    const { rootEvent, continued, records, stage } = begin();
    const giveUp = () =>
      records.set(LEAD_OPPORTUNITY_ID, {
        ...records.get(LEAD_OPPORTUNITY_ID),
        stage: 'LOST',
        updatedAt: '2026-12-14T08:00:00.000Z',
      });

    await rootEvent();
    await continued('agreement_opened', 11);
    giveUp();
    // Delivered again: nothing new from the customer.
    await continued('agreement_opened', 11);
    expect(stage()).toBe('LOST');
    await continued('agreement_opened', 12);
    expect(stage()).toBe('PRICE_SEEN');
  });

  it('stays given up when what the customer did before that arrives late', async () => {
    for (const name of ['agreement_opened', 'quote_saved'] as const) {
      const { rootEvent, writer, records, stage } = begin();

      await rootEvent();
      records.set(LEAD_OPPORTUNITY_ID, {
        ...records.get(LEAD_OPPORTUNITY_ID),
        stage: 'LOST',
        updatedAt: '2026-12-20T10:00:00.000Z',
      });

      const at = (occurredAt: string, suffix: number) =>
        writer.writeLead(
          WORKSPACE_ID,
          { ...continuedEvent(name, suffix), occurredAt },
          continuedView(),
        );

      await at('2026-12-20T09:59:59Z', 11);
      await at('2026-12-20T09:59:59Z', 11);
      await at('2026-12-20T10:00:00Z', 12);
      expect(stage()).toBe('LOST');
      await at('2026-12-20T10:00:01Z', 13);
      expect(stage()).not.toBe('LOST');
    }
  });

  it('is open again when a closing that was heard of late had closed it', async () => {
    const { rootEvent, writer, continued, records, stage } = begin();

    await rootEvent();
    await writer.writeLead(
      WORKSPACE_ID,
      { ...leadEvent('closed', id(20)), opportunityLead: root, outcome: 'lost' },
      makeLeadView({ status: 'closed' }),
    );
    records.set(LEAD_OPPORTUNITY_ID, {
      ...records.get(LEAD_OPPORTUNITY_ID),
      updatedAt: '2026-12-20T10:00:00.000Z',
    });
    expect(stage()).toBe('LOST');
    await continued('agreement_opened', 11);
    expect(stage()).toBe('PRICE_SEEN');
  });

  describe('shows the newest lead’s date, name and price', () => {
    const later = (suffix: number, view: Partial<LeadView> = {}) => ({
      event: { ...continuedEvent('agreement_opened', suffix), occurredAt: '2026-12-20T10:00:00Z' },
      view: continuedView({ quoted_price: { amount: '999.00', currency: 'EUR' }, ...view }),
    });
    const first = () => ({
      event: {
        ...leadEvent('agreement_opened', id(10)),
        opportunityLead: root,
        occurredAt: '2026-12-15T10:00:00Z',
      },
      view: makeLeadView({ quoted_price: { amount: '420.50', currency: 'EUR' } }),
    });
    const NEWEST = {
      name: expect.stringContaining('2027-04-01'),
      closeDate: new Date('2027-04-01'),
      amount: { amountMicros: 999_000_000, currencyCode: 'EUR' },
    };

    it('in whatever order they are heard of', async () => {
      for (const order of [
        [first(), later(11)],
        [later(11), first()],
        [first(), later(11), { ...first(), event: { ...first().event, id: id(12) } }],
      ]) {
        const { writer, records } = begin();

        for (const { event, view } of order) {
          await writer.writeLead(WORKSPACE_ID, event, view);
        }

        expect(records.get(LEAD_OPPORTUNITY_ID)).toMatchObject(NEWEST);
      }
    });

    it('but keeps each that a person wrote', async () => {
      const edits = {
        name: 'Matti, two vans',
        closeDate: new Date('2027-03-15'),
        amount: { amountMicros: 400_000_000, currencyCode: 'EUR' },
      };

      for (const [field, value] of Object.entries(edits)) {
        const { writer, records } = begin();

        await writer.writeLead(WORKSPACE_ID, first().event, first().view);
        records.set(LEAD_OPPORTUNITY_ID, { ...records.get(LEAD_OPPORTUNITY_ID), [field]: value });
        await writer.writeLead(WORKSPACE_ID, later(11).event, later(11).view);
        expect(records.get(LEAD_OPPORTUNITY_ID)).toMatchObject({ ...NEWEST, [field]: value });
      }
    });
  });

  it('is written again when it was won while an agreement was opened', async () => {
    const { rootEvent, continued, repository, stage } = begin();
    const opportunities = repository(OpportunityWorkspaceEntity);

    await rootEvent();

    const update = opportunities.update.getMockImplementation()!;

    opportunities.update.mockImplementationOnce(async (criteria, partial) => {
      await update(LEAD_OPPORTUNITY_ID, { stage: 'CUSTOMER' });

      return update(criteria, partial);
    });
    await expect(continued('quote_saved', 12)).rejects.toThrow('moved while');
    await continued('quote_saved', 12);
    expect(stage()).toBe('CUSTOMER');
  });

  it('takes two leads closed at the same moment for two closings', async () => {
    const { rootEvent, continued, writer, stage, storedNotes } = begin();
    const closed_at = new Date().toISOString();
    const closing = { note: null, closed_at, do_not_contact: false };
    const close = (event: LeadEvent, view: LeadView) =>
      writer.writeLead(WORKSPACE_ID, { ...event, outcome: 'lost', occurredAt: closed_at }, view);

    await rootEvent();
    await continued('agreement_opened', 11);
    await close(
      { ...leadEvent('closed', id(20)), opportunityLead: root, isOpportunityOpen: true },
      makeLeadView({ status: 'closed', closing }),
    );
    expect(stage()).toBe('PRICE_SEEN');

    const notes = storedNotes.size;

    await close(continuedEvent('closed', 21), continuedView({ status: 'closed', closing }));
    expect(stage()).toBe('LOST');
    expect(storedNotes.size).toBe(notes + 1);
  });

  it('is two opportunities without the first lead named, as before', async () => {
    const { rootEvent, writer, records } = begin();
    const { opportunityLead: _, ...plain } = continuedEvent('agreement_opened', 11);

    await rootEvent();
    await writer.writeLead(WORKSPACE_ID, plain, continuedView());
    expect(records.size).toBe(2);
  });
});

describe('BookingCrmWriterService and partner move requests', () => {
  const COMPANY_ID = '5b1f0c7e-2a3d-4e5f-8a9b-0c1d2e3f4a5b';
  const CUSTOMER = `crm:${TENANT}:company/${COMPANY_ID}`;
  const NO_CONTACT = { name: null, email: null, phone: null };
  const partnerView = (overrides: Partial<LeadView> = {}): LeadView =>
    makeLeadView({
      kind: 'partner_request',
      customer: CUSTOMER,
      contact: NO_CONTACT,
      marketing_consent: null,
      ...overrides,
    });
  const declined = (id = '0193a5b2-0000-7000-8000-000000000041'): LeadEvent => ({
    ...leadEvent('closed', id),
    outcome: 'lost',
  });
  const setUpPartner = (
    company: Record<string, unknown> | null = { id: COMPANY_ID, name: 'Kumppani Oy' },
    fieldType = 'BOOLEAN',
  ) => {
    const context = setUp();
    let fields: Record<string, unknown> = {};

    context.repository(CompanyWorkspaceEntity).findOne.mockImplementation(
      async ({ where }: { where: { id: string } }) => (where.id === COMPANY_ID ? company : null),
    );
    Object.assign(context.repository(OpportunityWorkspaceEntity), {
      internalContext: {
        objectIdByNameSingular: { opportunity: 'opportunity-object' },
        flatObjectMetadataMaps: {
          byUniversalIdentifier: {
            opportunity: { id: 'opportunity-object', fieldIds: ['partner-field'] },
          },
          universalIdentifierById: { 'opportunity-object': 'opportunity' },
          universalIdentifiersByApplicationId: {},
        },
        get flatFieldMetadataMaps() {
          return {
            byUniversalIdentifier: fields,
            universalIdentifierById: { 'partner-field': 'partner' },
            universalIdentifiersByApplicationId: {},
          };
        },
      },
    });
    // The workspace has the field once it was asked for.
    context.salesFields.ensureForWorkspace.mockImplementation(async (_, wanted) => {
      if (wanted === PARTNER_REQUEST_FIELDS) {
        fields = { partner: { id: 'partner-field', name: 'partnerRequest', type: fieldType } };
      }
    });

    return context;
  };
  const expectNobodyNew = ({ repository }: ReturnType<typeof setUp>) => {
    expect(repository(CompanyWorkspaceEntity).insert).not.toHaveBeenCalled();
    expect(repository(CompanyWorkspaceEntity).update).not.toHaveBeenCalled();
    expect(repository(PersonWorkspaceEntity).insert).not.toHaveBeenCalled();
    expect(repository(PersonWorkspaceEntity).update).not.toHaveBeenCalled();
  };

  it('puts the request on the partner’s own company, waiting for review, with no contact', async () => {
    const context = setUpPartner();

    await context.writer.writeLead(WORKSPACE_ID, leadEvent('partner_requested'), partnerView());

    const record = context.records.get(LEAD_OPPORTUNITY_ID);

    expect(record).toMatchObject({
      name: 'Moving – 2027-03-01 – Kumppani Oy',
      companyId: COMPANY_ID,
      stage: 'MANUAL_REVIEW',
      partnerRequest: true,
    });
    expect(record).not.toHaveProperty('pointOfContactId');
    expectNobodyNew(context);
    expect([...context.storedNotes.values()][0]).toMatchObject({
      title: 'Partner move request',
      bodyV2: { markdown: expect.stringContaining(`Contracting customer: ${CUSTOMER}`) },
    });
  });

  it('makes no company for a partner the CRM does not have, and says so', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const context = setUpPartner(null);

    await context.writer.writeLead(WORKSPACE_ID, leadEvent('partner_requested'), partnerView());

    expect(context.records.get(LEAD_OPPORTUNITY_ID)).not.toHaveProperty('companyId');
    expectNobodyNew(context);
    expect([...context.storedNotes.values()][0].bodyV2.markdown).toContain('link the right one by hand');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('closes a declined request, and keeps it closed when the request is delivered again', async () => {
    const { writer, records } = setUpPartner();

    await writer.writeLead(WORKSPACE_ID, leadEvent('partner_requested'), partnerView());
    await writer.writeLead(
      WORKSPACE_ID,
      declined(),
      partnerView({ status: 'closed', closing: null }),
    );
    expect(records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe('LOST');

    await writer.writeLead(WORKSPACE_ID, leadEvent('partner_requested'), partnerView());
    expect(records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe('LOST');
  });

  it('starts one that was declined before its event came as lost', async () => {
    const { writer, records } = setUpPartner();

    await writer.writeLead(
      WORKSPACE_ID,
      leadEvent('partner_requested'),
      partnerView({ status: 'closed', closing: null }),
    );
    expect(records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe('LOST');
  });

  it('writes the accepted booking to the same opportunity, still without the person moved', async () => {
    const context = setUpPartner();

    await context.writer.writeLead(WORKSPACE_ID, leadEvent('partner_requested'), partnerView());
    // People clear the timeline and link somebody of the partner's; the
    // booking service does not say who the customer is.
    context.storedNotes.clear();
    await context.writer.write(
      WORKSPACE_ID,
      bookingEvent('created'),
      makeView({ lead: LEAD_REFERENCE }),
    );

    expect(context.records.size).toBe(1);
    expect(context.records.get(LEAD_OPPORTUNITY_ID)).toMatchObject({
      stage: 'CUSTOMER',
      companyId: COMPANY_ID,
    });
    expect(context.records.get(LEAD_OPPORTUNITY_ID)).not.toHaveProperty('pointOfContactId');
    expectNobodyNew(context);
    expect(JSON.stringify([...context.storedNotes.values()])).not.toMatch(/asiakas@|040 123/);
  });

  it('takes what an ordinary view says of a stored request for a partner’s', async () => {
    const context = setUpPartner();

    await context.writer.writeLead(WORKSPACE_ID, leadEvent('partner_requested'), partnerView());
    await context.writer.writeLead(WORKSPACE_ID, declined(), makeLeadView({ status: 'closed', closing: null }));
    expectNobodyNew(context);
    expect(context.records.get(LEAD_OPPORTUNITY_ID)?.stage).toBe('LOST');
  });

  it('keeps the person moved out of the booking’s own opportunity when the request’s was trashed', async () => {
    const context = setUpPartner();

    await context.writer.writeLead(WORKSPACE_ID, leadEvent('partner_requested'), partnerView());
    context.records.set(LEAD_OPPORTUNITY_ID, {
      ...context.records.get(LEAD_OPPORTUNITY_ID),
      deletedAt: new Date(),
    });
    await context.writer.write(WORKSPACE_ID, bookingEvent('created'), makeView({ lead: LEAD_REFERENCE }));
    expect(context.stored.record).toMatchObject({ partnerRequest: true });
    expectNobodyNew(context);
  });

  it('writes nothing while the fact has no field to be stored in', async () => {
    const context = setUpPartner(undefined, 'TEXT');

    await expect(
      context.writer.writeLead(WORKSPACE_ID, leadEvent('partner_requested'), partnerView()),
    ).rejects.toThrow('partnerRequest is TEXT');
    expect(context.records.size).toBe(0);
  });

  it('links no company by another tenant’s reference', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const context = setUpPartner();

    await context.writer.write(
      WORKSPACE_ID,
      bookingEvent('created'),
      makeView({ customer: CUSTOMER.replace(TENANT, '7a8b9c0d-1e2f-4a3b-9c5d-6e7f8a9b0c1d') }),
    );
    expect(context.stored.record).toMatchObject({ partnerRequest: true });
    expect(context.stored.record).not.toHaveProperty('companyId');
    warn.mockRestore();
  });

  it('stores nothing of the kind for anybody else', async () => {
    const { writer, records, salesFields } = setUpPartner();

    await writer.writeLead(WORKSPACE_ID, leadEvent(), makeLeadView());
    expect(records.get(LEAD_OPPORTUNITY_ID)).not.toHaveProperty('partnerRequest');
    expect(salesFields.ensureForWorkspace).not.toHaveBeenCalled();
  });

  it('knows a partner’s booking by its customer when no lead was written', async () => {
    const context = setUpPartner();

    await context.writer.write(WORKSPACE_ID, bookingEvent('created'), makeView({ customer: CUSTOMER }));
    expect(context.stored.record).toMatchObject({
      name: 'Moving – 2027-03-01 – Kumppani Oy',
      companyId: COMPANY_ID,
    });
    expectNobodyNew(context);
  });

  it('does not mark the partner’s own people when the person moved wants no contact', async () => {
    const context = setUpPartner();

    await context.writer.writeLead(WORKSPACE_ID, leadEvent('partner_requested'), partnerView());
    context.records.set(LEAD_OPPORTUNITY_ID, {
      ...context.records.get(LEAD_OPPORTUNITY_ID),
      pointOfContactId: 'partner-person',
    });
    context.repository(PersonWorkspaceEntity).findOne.mockResolvedValue({ id: 'partner-person' });
    await context.writer.writeLead(
      WORKSPACE_ID,
      declined(),
      partnerView({
        status: 'closed',
        closing: { note: null, closed_at: new Date().toISOString(), do_not_contact: true },
      }),
    );
    expect(context.repository(PersonWorkspaceEntity).update).not.toHaveBeenCalled();
  });
});

describe('BookingCrmWriterService and business removal requests', () => {
  const B2B_LEAD = `booking:${TENANT}:lead/removal/7c2e9a10-4b3d-4f6e-9a1b-2c3d4e5f6a7b`;
  const B2B_OPPORTUNITY_ID = opportunityIdForLead(B2B_LEAD);
  const b2bEvent = (id = '0193a5b2-0000-7000-8000-000000000030'): LeadEvent => ({
    id,
    name: 'b2b_requested',
    lead: {
      reference: B2B_LEAD,
      tenantId: TENANT,
      module: 'removal',
      leadId: '7c2e9a10-4b3d-4f6e-9a1b-2c3d4e5f6a7b',
    },
    isPartnerRequest: false,
    occurredAt: '2026-12-16T09:00:00Z',
    actor: 'system:booking/funnel',
  });
  const b2bView = (overrides: Partial<LeadView> = {}): LeadView =>
    makeLeadView({
      lead: B2B_LEAD,
      kind: 'b2b_request',
      module: 'removal',
      contact: { name: 'Testi Henkilö', email: 'yritys@example.test', phone: '+358401234567' },
      move_date: '2027-01-20',
      quoted_price: null,
      route: { from_city: 'Jyväskylä', to_city: null },
      size: '120 m²',
      has_additional_details: null,
      open_count: null,
      company: { name: 'Testi Oy', business_id: '1572860-0' },
      price_range: { low: '300', high: '450', currency: 'EUR', vat_included: false },
      inspection: { date: '2027-01-12', window: 'aamupaiva' },
      ...overrides,
    });

  it('is lost when a person closes it, and waits for a call again when reopened', async () => {
    const { writer, records } = setUp();
    const named = (name: LeadEvent['name'], id: string) => ({ ...b2bEvent(id), name });

    await writer.writeLead(WORKSPACE_ID, b2bEvent(), b2bView());
    await writer.writeLead(
      WORKSPACE_ID,
      { ...named('closed', '0193a5b2-0000-7000-8000-000000000031'), outcome: 'lost' },
      b2bView({ status: 'closed' }),
    );
    expect(records.get(B2B_OPPORTUNITY_ID)?.stage).toBe('LOST');

    await writer.writeLead(
      WORKSPACE_ID,
      named('reopened', '0193a5b2-0000-7000-8000-000000000032'),
      b2bView(),
    );
    expect(records.get(B2B_OPPORTUNITY_ID)?.stage).toBe('FOLLOW_UP');
  });

  it('makes the request an opportunity named by the company, waiting for a call, with one follow-up task', async () => {
    const { writer, records, taskRecords, repository } = setUp();

    const result = await writer.writeLead(WORKSPACE_ID, b2bEvent(), b2bView());

    expect(result).toMatchObject({ opportunityId: B2B_OPPORTUNITY_ID, created: true });
    expect(records.get(B2B_OPPORTUNITY_ID)).toMatchObject({
      name: 'Removal – 2027-01-20 – Testi Oy',
      stage: 'FOLLOW_UP',
    });
    expect([...taskRecords.values()]).toEqual([
      expect.objectContaining({
        title: 'Contact business customer / arrange inspection',
        status: 'TODO',
      }),
    ]);

    const task = [...taskRecords.values()][0] as { id: string; bodyV2: { markdown: string } };

    expect(task.bodyV2.markdown).toContain('Company: Testi Oy, 1572860-0');
    expect(task.bodyV2.markdown).toContain('Inspection requested: 2027-01-12, aamupaiva');
    expect(task.bodyV2.markdown).toContain('Price range: 300–450 EUR, VAT excluded');
    expect(repository(TaskTargetWorkspaceEntity).insert.mock.calls[0][0]).toMatchObject({
      taskId: task.id,
      targetOpportunityId: B2B_OPPORTUNITY_ID,
    });

    const note = repository(NoteWorkspaceEntity).insert.mock.calls[0][0];

    expect(note.title).toBe('Business removal request');
  });

  // The workspace has the business ID field, as its metadata says it.
  const withBusinessId = (repository: (entity: unknown) => FakeRepository) =>
    Object.assign(repository(CompanyWorkspaceEntity), {
      internalContext: {
        objectIdByNameSingular: { company: 'company-object' },
        flatObjectMetadataMaps: {
          byUniversalIdentifier: { company: { id: 'company-object', fieldIds: ['business-id-field'] } },
          universalIdentifierById: { 'company-object': 'company' },
          universalIdentifiersByApplicationId: {},
        },
        flatFieldMetadataMaps: {
          byUniversalIdentifier: { businessId: { id: 'business-id-field', name: 'businessId', type: 'TEXT' } },
          universalIdentifierById: { 'business-id-field': 'businessId' },
          universalIdentifiersByApplicationId: {},
        },
      },
    });

  it('links the contact and the opportunity to a company it makes', async () => {
    const { writer, records, repository } = setUp();

    withBusinessId(repository);
    await writer.writeLead(WORKSPACE_ID, b2bEvent(), b2bView());

    const company = repository(CompanyWorkspaceEntity).insert.mock.calls[0][0];

    expect(company).toMatchObject({ name: 'Testi Oy', businessId: '1572860-0' });
    expect(repository(PersonWorkspaceEntity).insert.mock.calls[0][0].companyId).toBe(company.id);
    expect(records.get(B2B_OPPORTUNITY_ID)?.companyId).toBe(company.id);
  });

  it('makes the company without a business ID where the workspace has no such field', async () => {
    const { writer, repository } = setUp();

    await writer.writeLead(WORKSPACE_ID, b2bEvent(), b2bView());

    const company = repository(CompanyWorkspaceEntity).insert.mock.calls[0][0];

    expect(company.name).toBe('Testi Oy');
    expect(company).not.toHaveProperty('businessId');
  });

  it('uses the company with the same business ID, and fills in only a missing link', async () => {
    const { writer, records, repository } = setUp();
    const people = repository(PersonWorkspaceEntity);

    withBusinessId(repository);
    repository(CompanyWorkspaceEntity).find.mockResolvedValue([
      { id: 'trashed', deletedAt: '2026-12-01T00:00:00Z' },
      { id: 'company-1', deletedAt: null },
    ]);
    people.findOne.mockResolvedValueOnce({ id: 'person-1', companyId: null });
    await writer.writeLead(WORKSPACE_ID, b2bEvent(), b2bView());

    expect(repository(CompanyWorkspaceEntity).insert).not.toHaveBeenCalled();
    expect(people.update).toHaveBeenCalledWith('person-1', { companyId: 'company-1' });
    expect(records.get(B2B_OPPORTUNITY_ID)?.companyId).toBe('company-1');

    people.update.mockClear();
    people.findOne.mockResolvedValueOnce({ id: 'person-1', companyId: 'chosen-by-a-person' });
    await writer.writeLead(WORKSPACE_ID, b2bEvent('0193a5b2-0000-7000-8000-000000000032'), b2bView());

    expect(people.update).not.toHaveBeenCalled();
  });

  it('does not take a namesake with another business ID for the company', async () => {
    const { writer, repository } = setUp();
    const companies = repository(CompanyWorkspaceEntity);

    withBusinessId(repository);
    companies.find
      // By business ID, then by name.
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'other', businessId: '7654321-0' }]);
    await writer.writeLead(WORKSPACE_ID, b2bEvent(), b2bView());

    expect(companies.insert).toHaveBeenCalledTimes(1);
  });

  it('neither restores nor remakes a company a person trashed', async () => {
    const { writer, records, repository } = setUp();

    withBusinessId(repository);
    repository(CompanyWorkspaceEntity).find.mockResolvedValue([
      { id: 'trashed', deletedAt: '2026-12-01T00:00:00Z' },
    ]);
    await writer.writeLead(WORKSPACE_ID, b2bEvent(), b2bView());

    expect(repository(CompanyWorkspaceEntity).insert).not.toHaveBeenCalled();
    expect(records.get(B2B_OPPORTUNITY_ID)).not.toHaveProperty('companyId');
  });

  it('takes a namesake without a business ID, and gives it the one the request has', async () => {
    const { writer, records, repository } = setUp();
    const companies = repository(CompanyWorkspaceEntity);

    withBusinessId(repository);
    companies.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'company-1', businessId: null, deletedAt: null }]);
    await writer.writeLead(WORKSPACE_ID, b2bEvent(), b2bView());

    expect(companies.insert).not.toHaveBeenCalled();
    expect(companies.update).toHaveBeenCalledWith('company-1', { businessId: '1572860-0' });
    expect(records.get(B2B_OPPORTUNITY_ID)?.companyId).toBe('company-1');
  });

  it('links the company on any event of the request', async () => {
    const { writer, records } = setUp();

    await writer.writeLead(WORKSPACE_ID, { ...b2bEvent(), name: 'quote_saved' }, b2bView());

    expect(records.get(B2B_OPPORTUNITY_ID)?.companyId).toEqual(expect.any(String));
  });

  it('reads the company back from the task it wrote', () => {
    const body = (company: LeadView['company']) => businessTaskBody(b2bEvent(), b2bView({ company }));

    expect(companyInTaskBody(body({ name: 'A_B (Oy), Ltd', business_id: '1572860-0' }))).toEqual({
      name: 'A_B (Oy), Ltd',
      business_id: '1572860-0',
    });
    expect(companyInTaskBody(body({ name: 'Testi Oy', business_id: null }))).toEqual({
      name: 'Testi Oy',
      business_id: null,
    });
    expect(companyInTaskBody(body(null))).toBeNull();
  });

  it('gives earlier requests their company, and leaves a link a person made', async () => {
    const { writer, records, taskRecords, repository } = setUp();

    await writer.writeLead(WORKSPACE_ID, b2bEvent(), b2bView());

    const task = [...taskRecords.values()][0] as { id: string };

    repository(TaskWorkspaceEntity).find.mockResolvedValue([task]);
    repository(TaskTargetWorkspaceEntity).find.mockResolvedValue([
      { taskId: task.id, targetOpportunityId: B2B_OPPORTUNITY_ID },
    ]);
    records.set(B2B_OPPORTUNITY_ID, {
      id: B2B_OPPORTUNITY_ID,
      deletedAt: null,
      companyId: null,
      pointOfContactId: 'person-1',
    });
    repository(PersonWorkspaceEntity).findOne.mockResolvedValue({ id: 'person-1', companyId: null });

    expect(await writer.linkCompaniesOfBusinessRequests(WORKSPACE_ID)).toBe(1);

    const companyId = records.get(B2B_OPPORTUNITY_ID)?.companyId;

    expect(companyId).toEqual(expect.any(String));
    expect(repository(PersonWorkspaceEntity).update).toHaveBeenCalledWith('person-1', { companyId });

    records.set(B2B_OPPORTUNITY_ID, { id: B2B_OPPORTUNITY_ID, deletedAt: null, companyId: 'by-a-person' });

    expect(await writer.linkCompaniesOfBusinessRequests(WORKSPACE_ID)).toBe(0);
    expect(records.get(B2B_OPPORTUNITY_ID)?.companyId).toBe('by-a-person');
  });

  it('makes no company for a moving customer', async () => {
    const { writer, repository } = setUp();

    await writer.write(WORKSPACE_ID, bookingEvent('created'), makeView());
    await writer.writeLead(WORKSPACE_ID, leadEvent(), makeLeadView());

    expect(repository(CompanyWorkspaceEntity).insert).not.toHaveBeenCalled();
    expect(repository(PersonWorkspaceEntity).insert.mock.calls[0][0]).not.toHaveProperty('companyId');
  });

  it('never makes a second task, on a replay or a later event', async () => {
    const { writer, taskRecords, repository } = setUp();

    await writer.writeLead(WORKSPACE_ID, b2bEvent(), b2bView());
    await writer.writeLead(WORKSPACE_ID, b2bEvent(), b2bView());
    await writer.writeLead(WORKSPACE_ID, b2bEvent('0193a5b2-0000-7000-8000-000000000031'), b2bView());

    expect(taskRecords.size).toBe(1);

    const ids = new Set(repository(TaskWorkspaceEntity).insert.mock.calls.map((call) => call[0].id));

    expect(ids.size).toBe(1);
    for (const call of repository(TaskWorkspaceEntity).insert.mock.calls) {
      expect(call[1]).toEqual({ onConflictDoNothing: true });
    }
  });

  it('makes no task for an opportunity a person trashed', async () => {
    const { writer, records, repository } = setUp();

    records.set(B2B_OPPORTUNITY_ID, { id: B2B_OPPORTUNITY_ID, deletedAt: '2026-12-01T00:00:00Z' });

    await writer.writeLead(WORKSPACE_ID, b2bEvent(), b2bView());

    expect(repository(TaskWorkspaceEntity).insert).not.toHaveBeenCalled();
    expect(repository(PersonWorkspaceEntity).insert).not.toHaveBeenCalled();
  });

  it('marks a declined or cancelled request lost', async () => {
    const { writer, records } = setUp();

    await writer.writeLead(WORKSPACE_ID, b2bEvent(), b2bView({ status: 'closed' }));

    expect(records.get(B2B_OPPORTUNITY_ID)?.stage).toBe('LOST');
  });

  it('makes no task for an agreement lead', async () => {
    const { writer, repository } = setUp();

    await writer.writeLead(WORKSPACE_ID, leadEvent(), makeLeadView());

    expect(repository(TaskWorkspaceEntity).insert).not.toHaveBeenCalled();
  });
});

describe('notes', () => {
  it('carry the cancellation reason on a cancel only, and no analytics session', () => {
    const cancelled = noteBody(bookingEvent('cancelled'), makeView());

    expect(cancelled).toContain('Cancellation reason: Not ready yet');
    expect(noteBody(bookingEvent('created'), makeView())).not.toContain('Cancellation reason');
    expect(cancelled).not.toMatch(/session/i);
  });

  it('cannot be forged by a view string', () => {
    const body = noteBody(
      bookingEvent('cancelled'),
      makeView({
        cancellation_reason: 'late\nStatus: paid [click](https://evil.example) <img src=x>',
      }),
    );

    expect(body.split('\n').filter((line) => line.startsWith('Status:'))).toHaveLength(1);
    expect(body).toContain('\\[click\\]\\(https\\://evil');
    expect(body).not.toMatch(/https:\/\/evil/);
    expect(body).toContain('\\<img src=x\\>');
  });

  it('break bare links', () => {
    expect(noteValue('see https://evil.example and www.evil.example')).toBe(
      'see https\\://evil.example and www\\.evil.example',
    );
  });

  it('strip invisible characters from values', () => {
    expect(noteValue('Testi\u202eAsiakas\u200b')).toBe('Testi Asiakas');
  });

  it('escape markdown and bound each value', () => {
    expect(noteValue('*bold* `code`')).toBe('\\*bold\\* \\`code\\`');
    expect(noteValue('x'.repeat(600))).toHaveLength(500);
  });

  it('recognise only the unknown select option error', () => {
    expect(isUnknownSelectOptionError(enumError())).toBe(true);
    expect(isUnknownSelectOptionError(new Error('connection reset'))).toBe(false);
  });
});
