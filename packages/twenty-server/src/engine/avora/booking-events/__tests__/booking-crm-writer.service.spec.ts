import { BookingCrmWriterService, noteBody } from 'src/engine/avora/booking-events/booking-crm-writer.service';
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

const TENANT = '6f6e0995-6be4-4f29-baa6-10dd3010f867';
const REFERENCE = `booking:${TENANT}:booking/moving/22222222-2222-2222-2222-222222222222`;
const WORKSPACE_ID = '20202020-1111-4222-8333-444455556666';

const bookingEvent = (name: BookingEvent['name']): BookingEvent => ({
  id: '0193a5b2-7c41-7d10-8e2f-4a5b6c7d8e9f',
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

const view: BookingView = {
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
  ux_session: `analytics:${TENANT}:session/s-1`,
  cancellation_reason: 'Not ready yet',
  admin_url: 'https://admin.example.test/bookings/1',
};

type FakeRepository = {
  findOne: jest.Mock;
  insert: jest.Mock;
  update: jest.Mock;
  maximum: jest.Mock;
};

const fakeRepository = (): FakeRepository => ({
  findOne: jest.fn().mockResolvedValue(null),
  insert: jest.fn().mockResolvedValue({ raw: [] }),
  update: jest.fn().mockResolvedValue({ affected: 1 }),
  maximum: jest.fn().mockResolvedValue(3),
});

const setUp = () => {
  const repositories = new Map<unknown, FakeRepository>([
    [PersonWorkspaceEntity, fakeRepository()],
    [OpportunityWorkspaceEntity, fakeRepository()],
    [NoteWorkspaceEntity, fakeRepository()],
    [NoteTargetWorkspaceEntity, fakeRepository()],
  ]);
  const manager = {
    executeInWorkspaceContext: jest.fn(async (work: () => unknown) => work()),
    getRepository: jest.fn((entity: unknown) => repositories.get(entity)),
  };
  const writer = new BookingCrmWriterService(
    manager as unknown as WorkspaceOrmManager,
  );
  const repository = (entity: unknown) => repositories.get(entity) as FakeRepository;

  return { writer, manager, repository };
};

describe('BookingCrmWriterService', () => {
  it('creates the person and the opportunity, in the stage, with a note', async () => {
    const { writer, manager, repository } = setUp();

    const result = await writer.write(WORKSPACE_ID, bookingEvent('created'), view);

    expect(manager.executeInWorkspaceContext).toHaveBeenCalledTimes(1);
    expect(result.created).toBe(true);
    expect(result.stageApplied).toBe(true);
    expect(result.opportunityId).toBe(opportunityIdForBooking(REFERENCE));

    const person = repository(PersonWorkspaceEntity).insert.mock.calls[0][0];

    expect(person.emails).toEqual({
      primaryEmail: 'asiakas@example.test',
      additionalEmails: null,
    });
    expect(person.name).toEqual({ firstName: 'Testi', lastName: 'Asiakas' });

    const opportunity = repository(OpportunityWorkspaceEntity).insert.mock.calls[0][0];

    expect(opportunity).toMatchObject({
      id: opportunityIdForBooking(REFERENCE),
      name: 'Moving – 2027-03-01 – Testi Asiakas',
      stage: 'CUSTOMER',
      pointOfContactId: person.id,
      amount: { amountMicros: 420_500_000, currencyCode: 'EUR' },
      position: 4,
    });

    const note = repository(NoteWorkspaceEntity).insert.mock.calls[0][0];

    expect(note.title).toBe('Booking created');
    expect(note.bodyV2.markdown).toContain(`Booking: ${REFERENCE}`);
    expect(repository(NoteTargetWorkspaceEntity).insert.mock.calls[0][0]).toMatchObject({
      noteId: note.id,
      targetOpportunityId: opportunityIdForBooking(REFERENCE),
    });
  });

  it('updates an existing opportunity and reuses the person found by email', async () => {
    const { writer, repository } = setUp();

    repository(PersonWorkspaceEntity).findOne.mockResolvedValue({ id: 'person-1' });
    repository(OpportunityWorkspaceEntity).findOne.mockResolvedValue({
      id: opportunityIdForBooking(REFERENCE),
      deletedAt: null,
    });

    const result = await writer.write(WORKSPACE_ID, bookingEvent('no_show'), view);

    expect(result.created).toBe(false);
    expect(repository(PersonWorkspaceEntity).insert).not.toHaveBeenCalled();
    expect(repository(OpportunityWorkspaceEntity).insert).not.toHaveBeenCalled();
    expect(repository(OpportunityWorkspaceEntity).update).toHaveBeenCalledWith(
      opportunityIdForBooking(REFERENCE),
      expect.objectContaining({ stage: 'LOST', pointOfContactId: 'person-1' }),
    );
  });

  it('writes without the stage when the workspace refuses it', async () => {
    const { writer, repository } = setUp();
    const opportunities = repository(OpportunityWorkspaceEntity);

    opportunities.insert
      .mockRejectedValueOnce(new Error('invalid option'))
      .mockResolvedValueOnce({ raw: [] });

    const result = await writer.write(WORKSPACE_ID, bookingEvent('review_requested'), view);

    expect(result.stageApplied).toBe(false);
    expect(opportunities.insert).toHaveBeenCalledTimes(2);
    expect(opportunities.insert.mock.calls[1][0].stage).toBeUndefined();
  });

  it('keeps the stage for an event that maps to none', async () => {
    const { writer, repository } = setUp();

    repository(OpportunityWorkspaceEntity).findOne.mockResolvedValue({
      id: opportunityIdForBooking(REFERENCE),
      deletedAt: null,
    });

    await writer.write(WORKSPACE_ID, bookingEvent('rescheduled'), view);

    expect(
      repository(OpportunityWorkspaceEntity).update.mock.calls[0][1].stage,
    ).toBeUndefined();
  });

  it('leaves an opportunity a person deleted alone', async () => {
    const { writer, repository } = setUp();

    repository(OpportunityWorkspaceEntity).findOne.mockResolvedValue({
      id: opportunityIdForBooking(REFERENCE),
      deletedAt: '2026-12-01T00:00:00Z',
    });

    const result = await writer.write(WORKSPACE_ID, bookingEvent('cancelled'), view);

    expect(result.created).toBe(false);
    expect(repository(OpportunityWorkspaceEntity).update).not.toHaveBeenCalled();
    expect(repository(NoteWorkspaceEntity).insert).not.toHaveBeenCalled();
  });

  it('writes one note per event, with the cancellation reason on a cancel only', () => {
    expect(noteBody(bookingEvent('cancelled'), view)).toContain(
      'Cancellation reason: Not ready yet',
    );
    expect(noteBody(bookingEvent('created'), view)).not.toContain('Cancellation reason');
    expect(noteBody(bookingEvent('created'), view)).toContain('Route: Jyväskylä → Tampere');
  });
});
