import { STANDARD_OBJECTS } from 'twenty-shared/metadata';
import { FieldMetadataType } from 'twenty-shared/types';

import { CREATED_BY } from 'src/engine/avora/booking-events/booking-crm-writer.service';
import { BookingPipelineService } from 'src/engine/avora/booking-events/booking-pipeline.service';
import {
  stageNotAvailableLine,
  stageSetLine,
} from 'src/engine/avora/booking-events/booking-stage-marker.util';
import { NoteTargetWorkspaceEntity } from 'src/modules/note/standard-objects/note-target.workspace-entity';
import { NoteWorkspaceEntity } from 'src/modules/note/standard-objects/note.workspace-entity';
import { OpportunityWorkspaceEntity } from 'src/modules/opportunity/standard-objects/opportunity.workspace-entity';

const TENANT_ID = '1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const WORKSPACE_ID = '20202020-1111-4222-8333-444455556666';
const STAGE_FIELD_ID = '20202020-2222-4222-8333-444455556666';

type Option = {
  id: string;
  value: string;
  label: string;
  position: number;
  color: string;
};
type StoredNote = {
  id: string;
  opportunityId: string;
  title?: string;
  markdown: string;
  createdBy: { source: string; name: string };
};

const option = (value: string, position: number, label = value): Option => ({
  id: `id-${value}`,
  value,
  label,
  position,
  color: 'red',
});

// A workspace in memory: the stage field, opportunities and notes (oldest
// first). A person's note has another author.
const setUp = ({
  options = [option('NEW', 0), option('CUSTOMER', 1)],
  hasBookingService = true,
  opportunities = {},
  notes = [],
}: {
  options?: Option[];
  hasBookingService?: boolean;
  opportunities?: Record<string, string>;
  notes?: { opportunityId: string; title?: string; markdown: string; byPerson?: boolean }[];
} = {}) => {
  const workspace = { options };
  const stages = new Map(Object.entries(opportunities));
  const storedNotes: StoredNote[] = notes.map((note, index) => ({
    id: `note-${index}`,
    opportunityId: note.opportunityId,
    title: note.title,
    markdown: note.markdown,
    createdBy: note.byPerson
      ? { source: 'MANUAL', name: 'A Person' }
      : { source: CREATED_BY.source, name: CREATED_BY.name },
  }));
  const pendingNotes = new Map<string, Omit<StoredNote, 'opportunityId'>>();

  const beforeTransaction = jest.fn();
  const updateOneField = jest.fn(
    async ({ updateFieldInput }: { updateFieldInput: { options: Option[] } }) => {
      workspace.options = updateFieldInput.options;
    },
  );
  const opportunityRepository = {
    find: jest.fn(async () =>
      [...stages].map(([id, stage]) => ({ id, stage })),
    ),
    update: jest.fn(
      async (
        { id, stage }: { id: string; stage: string },
        partial: { stage: string },
      ) => {
        if (stages.get(id) !== stage) {
          return { affected: 0 };
        }
        stages.set(id, partial.stage);

        return { affected: 1 };
      },
    ),
  };
  const repositories = new Map<unknown, unknown>([
    [OpportunityWorkspaceEntity, opportunityRepository],
    [
      NoteWorkspaceEntity,
      {
        insert: jest.fn(
          async (note: {
            id: string;
            title: string;
            bodyV2: { markdown: string };
            createdBy: { source: string; name: string };
          }) => {
            pendingNotes.set(note.id, {
              id: note.id,
              title: note.title,
              markdown: note.bodyV2.markdown,
              createdBy: note.createdBy,
            });
          },
        ),
      },
    ],
    [
      NoteTargetWorkspaceEntity,
      {
        find: jest.fn(async () =>
          [...storedNotes].reverse().map((note) => ({
            targetOpportunityId: note.opportunityId,
            note: {
              id: note.id,
              title: note.title,
              bodyV2: { markdown: note.markdown },
              createdBy: note.createdBy,
            },
          })),
        ),
        insert: jest.fn(
          async (target: { noteId: string; targetOpportunityId: string }) => {
            const note = pendingNotes.get(target.noteId);

            if (note !== undefined) {
              storedNotes.push({
                ...note,
                opportunityId: target.targetOpportunityId,
              });
            }
          },
        ),
      },
    ],
  ]);

  const service = new BookingPipelineService(
    {
      viewClients: {
        forTenant: (tenantId: string) =>
          hasBookingService && tenantId === TENANT_ID ? {} : undefined,
      },
    } as never,
    { updateOneField } as never,
    {
      getOrRecompute: jest.fn(async () => ({
        flatFieldMetadataMaps: {
          byUniversalIdentifier: {
            [STANDARD_OBJECTS.opportunity.fields.stage.universalIdentifier]: {
              id: STAGE_FIELD_ID,
              type: FieldMetadataType.SELECT,
              defaultValue: "'NEW'",
              options: workspace.options,
            },
          },
        },
      })),
    } as never,
    {
      executeInWorkspaceContext: (work: () => unknown) => work(),
      getRepository: (entity: unknown) => repositories.get(entity),
      // All or nothing, as the database does it.
      runInWorkspaceTransaction: async (
        work: (scope: { getRepository: (name: string) => unknown }) => unknown,
      ) => {
        beforeTransaction();
        const stagesBefore = [...stages];
        const notesBefore = [...storedNotes];

        try {
          return await work({
            getRepository: (name) =>
              repositories.get(
                {
                  opportunity: OpportunityWorkspaceEntity,
                  note: NoteWorkspaceEntity,
                  noteTarget: NoteTargetWorkspaceEntity,
                }[name],
              ),
          });
        } catch (error) {
          stages.clear();
          stagesBefore.forEach(([id, stage]) => stages.set(id, stage));
          storedNotes.splice(0, storedNotes.length, ...notesBefore);
          throw error;
        }
      },
    } as never,
    { linkCompaniesOfBusinessRequests: jest.fn().mockResolvedValue(0) } as never,
  );

  return {
    ensure: () =>
      service.ensureForTenant({
        tenantId: TENANT_ID,
        workspaceId: WORKSPACE_ID,
      }),
    updateOneField,
    opportunityRepository,
    workspace,
    stages,
    storedNotes,
    beforeTransaction,
    insertNote: (repositories.get(NoteWorkspaceEntity) as { insert: jest.Mock }).insert,
  };
};

describe('BookingPipelineService stages', () => {
  it('adds the missing stages after the existing ones, which stay as people have them', async () => {
    const existing = [
      option('CUSTOMER', 0, 'Won'),
      option('NEW', 4),
      option('OWN_STAGE', 7),
      option('LOST', 2, 'Hävitty'),
    ];
    const { ensure, updateOneField, workspace } = setUp({ options: existing });

    await ensure();

    expect(updateOneField).toHaveBeenCalledTimes(1);
    expect(updateOneField.mock.calls[0][0]).toMatchObject({
      workspaceId: WORKSPACE_ID,
      updateFieldInput: { id: STAGE_FIELD_ID },
    });
    expect(workspace.options.slice(0, 4)).toEqual(existing);
    expect(
      workspace.options.slice(4).map(({ value, position }) => [value, position]),
    ).toEqual([
      ['PRICE_SEEN', 8],
      ['QUOTE_SENT', 9],
      ['MANUAL_REVIEW', 10],
      ['FOLLOW_UP', 11],
    ]);
  });

  it('changes nothing the second time', async () => {
    const { ensure, updateOneField } = setUp();

    await ensure();
    await ensure();

    expect(updateOneField).toHaveBeenCalledTimes(1);
  });

  it('does nothing for a tenant without a booking service', async () => {
    const { ensure, updateOneField, opportunityRepository } = setUp({
      hasBookingService: false,
      opportunities: { a: 'NEW' },
      notes: [{ opportunityId: 'a', markdown: 'Booking stage: LOST' }],
    });

    await ensure();

    expect(updateOneField).not.toHaveBeenCalled();
    expect(opportunityRepository.find).not.toHaveBeenCalled();
    expect(opportunityRepository.update).not.toHaveBeenCalled();
  });
});

describe('BookingPipelineService repair', () => {
  it('gives an opportunity still in the default stage the one booking derived last', async () => {
    const { ensure, stages } = setUp({
      opportunities: { a: 'NEW', b: 'NEW' },
      notes: [
        { opportunityId: 'a', markdown: 'Booking stage: QUOTE_SENT' },
        { opportunityId: 'a', markdown: 'Status: no_show\nBooking stage: LOST' },
        { opportunityId: 'a', markdown: 'Status: no_show' },
        { opportunityId: 'b', markdown: stageNotAvailableLine('FOLLOW_UP', 'NEW') },
      ],
    });

    await ensure();

    expect(Object.fromEntries(stages)).toEqual({ a: 'LOST', b: 'FOLLOW_UP' });
  });

  it('sets a stage refused on an update, from the stage it stayed in', async () => {
    const { ensure, stages } = setUp({
      opportunities: { a: 'CUSTOMER' },
      notes: [
        { opportunityId: 'a', markdown: stageNotAvailableLine('LOST', 'CUSTOMER') },
      ],
    });

    await ensure();

    expect(stages.get('a')).toBe('LOST');
  });

  it("never overwrites a person's stage", async () => {
    const opportunities = {
      movedOn: 'PROPOSAL',
      movedBack: 'NEW',
      appliedThenReset: 'NEW',
      keptByNote: 'NEW',
      withoutMarker: 'NEW',
    };
    const { ensure, stages, opportunityRepository } = setUp({
      opportunities,
      notes: [
        { opportunityId: 'movedOn', markdown: 'Booking stage: QUOTE_SENT' },
        // CUSTOMER was always an option, so it was applied and a person
        // moved the opportunity back.
        { opportunityId: 'movedBack', markdown: 'Booking stage: CUSTOMER' },
        { opportunityId: 'appliedThenReset', markdown: stageSetLine('LOST') },
        { opportunityId: 'keptByNote', markdown: 'Booking stage: LOST' },
        { opportunityId: 'keptByNote', markdown: 'Booking stage: LOST', byPerson: true },
        { opportunityId: 'withoutMarker', markdown: 'Called the customer' },
      ],
    });

    await ensure();

    expect(opportunityRepository.update).not.toHaveBeenCalled();
    expect(Object.fromEntries(stages)).toEqual(opportunities);
  });

  it('leaves an opportunity a person moves back after the repair', async () => {
    const { ensure, stages, storedNotes } = setUp({
      opportunities: { a: 'NEW' },
      notes: [{ opportunityId: 'a', markdown: 'Booking stage: LOST' }],
    });

    await ensure();
    expect(stages.get('a')).toBe('LOST');
    expect(storedNotes).toHaveLength(2);

    stages.set('a', 'NEW');
    await ensure();

    expect(stages.get('a')).toBe('NEW');
    expect(storedNotes).toHaveLength(2);
  });

  it('writes no note when a person moved the opportunity meanwhile', async () => {
    const { ensure, opportunityRepository, storedNotes } = setUp({
      opportunities: { a: 'NEW' },
      notes: [{ opportunityId: 'a', markdown: 'Booking stage: LOST' }],
    });

    opportunityRepository.update.mockResolvedValueOnce({ affected: 0 });
    await ensure();

    expect(storedNotes).toHaveLength(1);
  });
});

describe('BookingPipelineService and leads written in the quote stage', () => {
  const opened = 'Agreement opened';
  const quoteSet = stageSetLine('QUOTE_SENT');

  it('gives an open lead its own stage, once, also one repaired before', async () => {
    const { ensure, stages, storedNotes } = setUp({
      opportunities: { lead: 'QUOTE_SENT', repaired: 'QUOTE_SENT' },
      notes: [
        { opportunityId: 'lead', title: opened, markdown: quoteSet },
        { opportunityId: 'repaired', title: opened, markdown: 'Booking stage: QUOTE_SENT' },
        { opportunityId: 'repaired', title: 'Stage set from booking', markdown: quoteSet },
      ],
    });

    await ensure();
    expect(Object.fromEntries(stages)).toEqual({ lead: 'PRICE_SEEN', repaired: 'PRICE_SEEN' });

    // A person moves one back: a later run leaves it there.
    stages.set('lead', 'QUOTE_SENT');
    await ensure();
    expect(stages.get('lead')).toBe('QUOTE_SENT');
    expect(storedNotes).toHaveLength(5);
  });

  it('leaves saved quotes and stages people set', async () => {
    const opportunities = {
      saved: 'QUOTE_SENT',
      savedAndRepaired: 'QUOTE_SENT',
      movedByPerson: 'MEETING',
      keptByNote: 'QUOTE_SENT',
    };
    const { ensure, stages, opportunityRepository } = setUp({
      opportunities,
      notes: [
        { opportunityId: 'saved', title: opened, markdown: quoteSet },
        { opportunityId: 'saved', title: 'Booking saved for later', markdown: quoteSet },
        { opportunityId: 'savedAndRepaired', title: opened, markdown: 'Booking stage: QUOTE_SENT' },
        { opportunityId: 'savedAndRepaired', title: 'Booking saved for later', markdown: 'Booking stage: QUOTE_SENT' },
        { opportunityId: 'savedAndRepaired', title: 'Stage set from booking', markdown: quoteSet },
        { opportunityId: 'movedByPerson', title: opened, markdown: quoteSet },
        { opportunityId: 'keptByNote', title: opened, markdown: quoteSet },
        { opportunityId: 'keptByNote', title: 'Keep', markdown: 'Booking stage: QUOTE_SENT', byPerson: true },
      ],
    });

    await ensure();

    expect(opportunityRepository.update).not.toHaveBeenCalled();
    expect(Object.fromEntries(stages)).toEqual(opportunities);
  });

  it('leaves a lead whose quote is saved while the batch is being repaired', async () => {
    const { ensure, stages, storedNotes, beforeTransaction } = setUp({
      opportunities: { lead: 'QUOTE_SENT' },
      notes: [{ opportunityId: 'lead', title: opened, markdown: quoteSet }],
    });

    beforeTransaction.mockImplementationOnce(() => {
      storedNotes.push({
        id: 'saved-meanwhile',
        opportunityId: 'lead',
        title: 'Booking saved for later',
        markdown: quoteSet,
        createdBy: { source: CREATED_BY.source, name: CREATED_BY.name },
      });
    });
    await ensure();

    expect(stages.get('lead')).toBe('QUOTE_SENT');
    expect(storedNotes).toHaveLength(2);
  });

  it('keeps the stage when its note cannot be written, and repairs it the next time', async () => {
    const { ensure, stages, storedNotes, insertNote } = setUp({
      opportunities: { lead: 'QUOTE_SENT' },
      notes: [{ opportunityId: 'lead', title: opened, markdown: quoteSet }],
    });

    insertNote.mockRejectedValueOnce(new Error('connection lost'));
    await expect(ensure()).rejects.toThrow('connection lost');
    expect(stages.get('lead')).toBe('QUOTE_SENT');

    await ensure();
    expect(stages.get('lead')).toBe('PRICE_SEEN');
    expect(storedNotes).toHaveLength(2);
  });

  it('repairs a lead with a plain marker from the stage a new record gets', async () => {
    const { ensure, stages } = setUp({
      opportunities: { lead: 'NEW' },
      notes: [{ opportunityId: 'lead', title: opened, markdown: 'Booking stage: QUOTE_SENT' }],
    });

    await ensure();

    expect(stages.get('lead')).toBe('PRICE_SEEN');
  });
});
