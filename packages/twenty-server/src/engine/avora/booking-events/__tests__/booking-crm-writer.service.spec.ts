import {
  BookingCrmWriterService,
  isUnknownSelectOptionError,
  noteBody,
  noteValue,
} from 'src/engine/avora/booking-events/booking-crm-writer.service';
import {
  type BookingEvent,
  opportunityIdForBooking,
} from 'src/engine/avora/booking-events/booking-event.util';
import { type BookingView } from 'src/engine/avora/booking-events/booking-view.client';
import { type WorkspaceOrmManager } from 'src/engine/twenty-orm/workspace-orm.manager';
import { NoteTargetWorkspaceEntity } from 'src/modules/note/standard-objects/note-target.workspace-entity';
import { NoteWorkspaceEntity } from 'src/modules/note/standard-objects/note.workspace-entity';
import { OpportunityWorkspaceEntity } from 'src/modules/opportunity/standard-objects/opportunity.workspace-entity';
import { PersonWorkspaceEntity } from 'src/modules/person/standard-objects/person.workspace-entity';

const TENANT = '1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const REFERENCE = `booking:${TENANT}:booking/moving/22222222-2222-2222-2222-222222222222`;
const WORKSPACE_ID = '20202020-1111-4222-8333-444455556666';
const OPPORTUNITY_ID = opportunityIdForBooking(REFERENCE);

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

// An in-memory opportunity, so events can be replayed in any order.
const setUp = () => {
  const opportunities = fakeRepository();
  const stored: { record: Record<string, unknown> | null } = { record: null };

  opportunities.findOne.mockImplementation(async () => stored.record);
  opportunities.insert.mockImplementation(async (record: Record<string, unknown>) => {
    stored.record = { deletedAt: null, ...record };

    return { raw: [] };
  });
  opportunities.update.mockImplementation(
    async (_id: string, partial: Record<string, unknown>) => {
      stored.record = { ...(stored.record ?? {}), ...partial };

      return { affected: 1 };
    },
  );

  // Notes in memory too, newest first, as the writer reads them back.
  const notes = fakeRepository();
  const noteTargets = fakeRepository();
  const noteBodies = new Map<string, string>();
  const targets: { noteId: string }[] = [];

  notes.insert.mockImplementation(async (note: { id: string; bodyV2: { markdown: string } }) => {
    noteBodies.set(note.id, note.bodyV2.markdown);

    return { raw: [] };
  });
  noteTargets.insert.mockImplementation(async (target: { noteId: string }) => {
    targets.unshift(target);

    return { raw: [] };
  });
  noteTargets.find.mockImplementation(async () =>
    targets.map((target) => ({ note: { bodyV2: { markdown: noteBodies.get(target.noteId) } } })),
  );

  const repositories = new Map<unknown, FakeRepository>([
    [PersonWorkspaceEntity, fakeRepository()],
    [OpportunityWorkspaceEntity, opportunities],
    [NoteWorkspaceEntity, notes],
    [NoteTargetWorkspaceEntity, noteTargets],
  ]);
  const manager = {
    executeInWorkspaceContext: jest.fn(async (work: () => unknown) => work()),
    getRepository: jest.fn((entity: unknown) => repositories.get(entity)),
  };
  const writer = new BookingCrmWriterService(
    manager as unknown as WorkspaceOrmManager,
  );
  const repository = (entity: unknown) => repositories.get(entity) as FakeRepository;

  return { writer, manager, repository, stored };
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
