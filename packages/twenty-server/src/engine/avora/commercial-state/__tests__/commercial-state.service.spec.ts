import { Logger } from '@nestjs/common';

import { TENANT } from 'src/engine/avora/commercial-state/__tests__/commercial-state-fixtures-for-spec';
import { CommercialStateCleanupListener } from 'src/engine/avora/commercial-state/commercial-state-cleanup.listener';
import {
  CommercialStateService,
  OpportunityNotFoundError,
} from 'src/engine/avora/commercial-state/commercial-state.service';
import { type CommercialStateSettings } from 'src/engine/avora/commercial-state/commercial-state.settings';
import { type CommercialStateStore } from 'src/engine/avora/commercial-state/commercial-state.store';
import {
  type ORMWorkspaceContext,
  withWorkspaceContext,
} from 'src/engine/twenty-orm/storage/orm-workspace-context.storage';
import { type WorkspaceOrmManager } from 'src/engine/twenty-orm/workspace-orm.manager';
import { OpportunityWorkspaceEntity } from 'src/modules/opportunity/standard-objects/opportunity.workspace-entity';

const KEY = { workspaceId: 'workspace-a', opportunityId: '22222222-2222-4222-8222-222222222222' };
const OPPORTUNITY = {
  id: KEY.opportunityId,
  stage: 'PRICE_SEEN',
  ownerId: null,
  deletedAt: null,
  pointOfContactId: 'contact-1',
};
const REOPENED = {
  id: '0193a5b2-7c41-7d10-8e2f-4a5b6c7d8e9f',
  actor: 'system:booking/funnel',
  occurredAt: '2026-12-15T10:29:58Z',
};

const setUp = ({
  opportunity = OPPORTUNITY,
  contact = { id: 'contact-1', doNotContact: false },
  isEnabled = true,
}: {
  opportunity?: Record<string, unknown> | null;
  contact?: Record<string, unknown> | null;
  isEnabled?: boolean;
} = {}) => {
  const findOpportunity = jest.fn().mockResolvedValue(opportunity);
  const findContact = jest.fn().mockResolvedValue(contact);
  const store = {
    read: jest.fn().mockResolvedValue({ state: null, changes: [] }),
    record: jest.fn().mockResolvedValue([{ id: 'change-1', status: 'recorded' }]),
    claim: jest.fn().mockResolvedValue({ isHeldByCaller: true }),
    erase: jest.fn().mockResolvedValue(undefined),
    isErased: jest.fn().mockResolvedValue(false),
  };
  const ormManager = {
    executeInWorkspaceContext: (work: () => unknown) => work(),
    getRepository: (entity: unknown) => ({
      findOne: entity === OpportunityWorkspaceEntity ? findOpportunity : findContact,
    }),
  };

  return {
    findOpportunity,
    findContact,
    store,
    service: new CommercialStateService(
      ormManager as unknown as WorkspaceOrmManager,
      store as unknown as CommercialStateStore,
      { isEnabledFor: () => isEnabled } as unknown as CommercialStateSettings,
    ),
  };
};

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  jest.spyOn(Logger.prototype, 'error').mockImplementation();
});

describe('CommercialStateService', () => {
  it('reads the live fields of the records, also from the trash', async () => {
    const { service, findContact, findOpportunity } = setUp({
      opportunity: { ...OPPORTUNITY, ownerId: 'member-1', deletedAt: new Date() },
      contact: { id: 'contact-1', doNotContact: true },
    });

    await expect(service.snapshot(TENANT, KEY)).resolves.toMatchObject({
      version: 0,
      stage: 'PRICE_SEEN',
      owner_id: 'member-1',
      deleted: true,
      do_not_contact: true,
    });
    expect(findOpportunity).toHaveBeenCalledWith(expect.objectContaining({ withDeleted: true }));
    expect(findContact).toHaveBeenCalledWith(expect.objectContaining({ withDeleted: true }));
  });

  it('says it does not know whether a missing contact may be contacted', async () => {
    for (const options of [
      { opportunity: { ...OPPORTUNITY, pointOfContactId: null } },
      { contact: null },
      { contact: { id: 'contact-1' } },
    ]) {
      await expect(setUp(options).service.snapshot(TENANT, KEY)).resolves.toMatchObject({
        do_not_contact: null,
      });
    }
  });

  it('writes nothing for an opportunity that is not there, and claims none in the trash', async () => {
    const missing = setUp({ opportunity: null });

    await expect(missing.service.record(KEY, [])).rejects.toBeInstanceOf(OpportunityNotFoundError);
    expect(missing.store.record).not.toHaveBeenCalled();

    const trashed = setUp({ opportunity: { ...OPPORTUNITY, deletedAt: new Date() } });

    await expect(trashed.service.claim(KEY, 'person-1')).rejects.toBeInstanceOf(
      OpportunityNotFoundError,
    );
    expect(trashed.store.claim).not.toHaveBeenCalled();
    await expect(trashed.service.record(KEY, [])).resolves.toBeDefined();
  });

  it('takes for a partner’s only what was stored as one', async () => {
    const isPartner = async (opportunity: Record<string, unknown>) =>
      (await setUp({ opportunity }).service.snapshot(TENANT, KEY)).partner_request;

    expect(await isPartner({ ...OPPORTUNITY, partnerRequest: true })).toBe(true);
    expect(await isPartner({ ...OPPORTUNITY, partnerRequest: false })).toBe(false);
    expect(await isPartner({ ...OPPORTUNITY, companyId: 'company-1', pointOfContactId: null })).toBe(
      false,
    );
  });

  it('starts no erased sale over, unless its record was made anew', async () => {
    const gone = setUp({ opportunity: null });
    const write = jest.fn().mockResolvedValue('written');

    gone.store.isErased.mockResolvedValue(true);
    await expect(gone.service.writeToLead(KEY, write)).rejects.toBeInstanceOf(
      OpportunityNotFoundError,
    );
    expect(write).not.toHaveBeenCalled();

    const anew = setUp();

    anew.store.isErased.mockResolvedValue(true);
    await expect(anew.service.writeToLead(KEY, write)).resolves.toBe('written');
  });

  it('leaves nothing of a lead erased while it was being written to', async () => {
    const { service, store } = setUp({ opportunity: null });

    store.isErased.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await expect(service.writeToLead(KEY, jest.fn())).rejects.toBeInstanceOf(
      OpportunityNotFoundError,
    );
    expect(store.erase).toHaveBeenCalledWith(KEY);
  });

  it('leaves nothing behind when the opportunity is erased during a write', async () => {
    const { service, store, findOpportunity } = setUp();

    findOpportunity.mockResolvedValueOnce(OPPORTUNITY).mockResolvedValueOnce(null);
    await expect(service.record(KEY, [])).rejects.toBeInstanceOf(OpportunityNotFoundError);
    expect(store.erase).toHaveBeenCalledWith(KEY);
  });

  it('erases what it finds of an opportunity that is gone', async () => {
    const { service, store } = setUp({ opportunity: null });

    store.read.mockResolvedValue({
      state: { version: '3', createdAt: new Date('2026-01-01T00:00:00Z') },
      changes: [],
    });
    await expect(service.snapshot(TENANT, KEY)).rejects.toBeInstanceOf(OpportunityNotFoundError);
    expect(store.erase).toHaveBeenCalledWith(KEY);
  });

  it('answers for a lead whose record is still on its way, and keeps what is known', async () => {
    const { service, store } = setUp({ opportunity: null });

    store.read.mockResolvedValue({
      state: { version: '3', createdAt: new Date(), contactRestrictions: [] },
      changes: [],
    });
    await expect(service.snapshotOfLead(TENANT, KEY)).resolves.toMatchObject({
      version: 3,
      stage: null,
      do_not_contact: null,
    });
    await expect(service.recordOfLead(KEY, [])).resolves.toBeDefined();
    expect(store.record).toHaveBeenCalled();
    expect(store.erase).not.toHaveBeenCalled();
  });

  it('does not bring back a lead that is erased while it is written to', async () => {
    const { service, store, findOpportunity } = setUp();

    findOpportunity.mockResolvedValueOnce(OPPORTUNITY).mockResolvedValueOnce(null);
    await expect(service.writeToLead(KEY, async () => 'written')).rejects.toBeInstanceOf(
      OpportunityNotFoundError,
    );
    expect(store.erase).toHaveBeenCalledWith(KEY);
  });

  it('records a reopening under its event, at the time it happened', async () => {
    const { service, store } = setUp();

    await service.recordReopened(TENANT, KEY, REOPENED);
    expect(store.record).toHaveBeenCalledWith(KEY, [
      expect.objectContaining({
        idempotencyKey: `reopen:${REOPENED.id}`,
        kind: 'reopen',
        actor: REOPENED.actor,
        occurredAt: new Date(REOPENED.occurredAt),
      }),
    ]);
  });

  it('leaves reopenings as they were while off', async () => {
    const { service, store, findOpportunity } = setUp({ isEnabled: false });

    await service.recordReopened(TENANT, KEY, REOPENED);
    expect(findOpportunity).not.toHaveBeenCalled();
    expect(store.record).not.toHaveBeenCalled();
  });

  it('does not hold a reopening up for an opportunity that is gone', async () => {
    await expect(
      setUp({ opportunity: null }).service.recordReopened(TENANT, KEY, REOPENED),
    ).resolves.toBeUndefined();
  });
});

describe('opportunityPermissions', () => {
  type ObjectPermissions = { canReadObjectRecords: boolean; canUpdateObjectRecords: boolean };

  const everything = { canReadObjectRecords: true, canUpdateObjectRecords: true };
  const readOnly = { canReadObjectRecords: true, canUpdateObjectRecords: false };
  const nothing = { canReadObjectRecords: false, canUpdateObjectRecords: false };

  const permissionsOf = async (
    userWorkspaceId: string,
    byObjectId: Record<string, ObjectPermissions>,
  ) =>
    withWorkspaceContext(
      {
        objectIdByNameSingular: { opportunity: 'object-1', person: 'object-2' },
        permissionsPerRoleId: { 'role-1': byObjectId, 'role-2': { 'object-1': everything } },
        userWorkspaceRoleMap: { 'user-1': 'role-1' },
      } as unknown as ORMWorkspaceContext,
      () => setUp().service.opportunityPermissions('workspace-a', userWorkspaceId),
    );

  it.each<[string, ObjectPermissions, ObjectPermissions, [boolean, boolean, boolean]]>([
    ['all of it', everything, everything, [true, true, true]],
    ['only to read', readOnly, readOnly, [true, false, true]],
    ['nothing of people', everything, nothing, [true, true, false]],
    ['nothing of opportunities', nothing, everything, [false, false, true]],
    [
      'to update what they cannot read',
      { canReadObjectRecords: false, canUpdateObjectRecords: true },
      nothing,
      [false, false, false],
    ],
  ])('lets a role do %s', async (_, opportunity, contact, expected) => {
    const [canRead, canUpdate, canReadPeople] = expected;

    await expect(
      permissionsOf('user-1', { 'object-1': opportunity, 'object-2': contact }),
    ).resolves.toEqual({ canRead, canUpdate, canReadPeople });
  });

  it('lets nobody without a role do anything, nor a role without permissions', async () => {
    const none = { canRead: false, canUpdate: false, canReadPeople: false };

    await expect(permissionsOf('user-2', { 'object-1': everything })).resolves.toEqual(none);
    await expect(permissionsOf('user-1', {})).resolves.toEqual(none);
  });
});

describe('CommercialStateCleanupListener', () => {
  it('erases each destroyed opportunity, also after one that fails', async () => {
    const { store } = setUp();
    const listener = new CommercialStateCleanupListener(store as unknown as CommercialStateStore);

    store.erase.mockRejectedValueOnce(new Error('down'));
    await listener.handleDestroyed({
      workspaceId: 'workspace-a',
      events: [{ recordId: 'one' }, { recordId: 'two' }] as never,
    });
    expect(store.erase.mock.calls).toEqual([
      [{ workspaceId: 'workspace-a', opportunityId: 'one' }],
      [{ workspaceId: 'workspace-a', opportunityId: 'two' }],
    ]);
  });
});
