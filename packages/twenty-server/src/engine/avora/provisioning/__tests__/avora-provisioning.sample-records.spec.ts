import { WorkspaceActivationStatus } from 'twenty-shared/workspace';

import { AvoraProvisioningService } from 'src/engine/avora/provisioning/avora-provisioning.service';
import { WorkspaceService } from 'src/engine/core-modules/workspace/services/workspace.service';
import { prefillCompanies } from 'src/engine/workspace-manager/standard-objects-prefill-data/utils/prefill-companies.util';
import { prefillDashboards } from 'src/engine/workspace-manager/standard-objects-prefill-data/utils/prefill-dashboards.util';
import { prefillOpportunities } from 'src/engine/workspace-manager/standard-objects-prefill-data/utils/prefill-opportunities.util';
import { prefillPeople } from 'src/engine/workspace-manager/standard-objects-prefill-data/utils/prefill-people.util';

// Upstream's prefill inserts example companies, their founders and
// opportunities into every workspace it activates. The utilities are the
// only writers of those rows, so a call to one is a created record.
jest.mock(
  'src/engine/workspace-manager/standard-objects-prefill-data/utils/prefill-companies.util',
  () => ({ prefillCompanies: jest.fn() }),
);
jest.mock(
  'src/engine/workspace-manager/standard-objects-prefill-data/utils/prefill-people.util',
  () => ({ prefillPeople: jest.fn() }),
);
jest.mock(
  'src/engine/workspace-manager/standard-objects-prefill-data/utils/prefill-opportunities.util',
  () => ({ prefillOpportunities: jest.fn() }),
);
jest.mock(
  'src/engine/workspace-manager/standard-objects-prefill-data/utils/prefill-dashboards.util',
  () => ({ prefillDashboards: jest.fn() }),
);

const TENANT_ID = 'a1b2c3d4-0000-4000-8000-00000000000b';
const WORKSPACE_ID = 'b1b2c3d4-0000-4000-8000-00000000000b';

// Provisioning and upstream's activation run for real; only their storage
// and the services around activation are stubbed.
const setUp = () => {
  let stored = {
    id: WORKSPACE_ID,
    tenantId: TENANT_ID,
    displayName: 'Tenant',
    activationStatus: WorkspaceActivationStatus.PENDING_CREATION,
    deletedAt: null,
  };

  const workspaceRepository = {
    findOne: jest.fn(async () => ({ ...stored })),
    findOneOrFail: jest.fn(async () => ({ ...stored })),
    findOneBy: jest.fn(async () => ({ ...stored })),
    update: jest.fn(async (_criteria: unknown, values: object) => {
      stored = { ...stored, ...values };

      return { affected: 1 };
    }),
  };

  const queryRunner = {
    connect: jest.fn(),
    startTransaction: jest.fn(),
    query: jest.fn(async () => [{ locked: true }]),
    commitTransaction: jest.fn(),
    rollbackTransaction: jest.fn(),
    release: jest.fn(),
    isTransactionActive: false,
    manager: {},
  };
  const coreDataSource = { createQueryRunner: () => queryRunner };
  const coreEntityCacheService = { invalidate: jest.fn() };

  const workspaceService = Object.assign(
    Object.create(WorkspaceService.prototype) as WorkspaceService,
    {
      workspaceRepository,
      coreDataSource,
      coreEntityCacheService,
      workspaceManagerService: { init: jest.fn() },
      featureFlagService: { enableFeatureFlags: jest.fn() },
      userWorkspaceService: { createWorkspaceMember: jest.fn() },
      flatEntityMapsCacheService: {
        getOrRecomputeManyOrAllFlatEntityMaps: jest.fn(async () => ({
          flatPageLayoutMaps: {},
        })),
      },
      sdkClientGenerationService: {
        enqueueSdkClientGenerationForWorkspace: jest.fn(),
      },
      exceptionHandlerService: { captureExceptions: jest.fn() },
      activateAndInitializeUpgradeState: jest.fn(async () => {
        stored = {
          ...stored,
          activationStatus: WorkspaceActivationStatus.ACTIVE,
        };
      }),
      enqueuePreInstalledAppsInstallation: jest.fn(),
    },
  );

  const provisioningUser = {
    id: 'c1b2c3d4-0000-4000-8000-00000000000b',
    email: 'provisioning@users.invalid',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const service = new AvoraProvisioningService(
    workspaceRepository as never,
    { findOne: jest.fn(async () => provisioningUser) } as never,
    { findOne: jest.fn(async () => ({ id: 'membership' })) } as never,
    coreDataSource as never,
    {} as never,
    {} as never,
    workspaceService,
    {} as never,
    coreEntityCacheService as never,
  );

  return { service, workspaceService, provisioningUser, current: () => stored };
};

describe('AvoraProvisioningService sample records', () => {
  it('activates a provisioned workspace without example companies, people or opportunities', async () => {
    const { service, current } = setUp();

    await expect(
      service.ensureTenant({ tenantId: TENANT_ID, displayName: 'Tenant' }),
    ).resolves.toMatchObject({
      workspaceId: WORKSPACE_ID,
      status: WorkspaceActivationStatus.ACTIVE,
    });

    expect(current().activationStatus).toBe(WorkspaceActivationStatus.ACTIVE);
    expect(prefillCompanies).not.toHaveBeenCalled();
    expect(prefillPeople).not.toHaveBeenCalled();
    expect(prefillOpportunities).not.toHaveBeenCalled();
    // The empty starter dashboard holds no business records and stays.
    expect(prefillDashboards).toHaveBeenCalledTimes(1);
  });

  // The control: the same stubs do see upstream's default activation write
  // the example records, so the test above cannot pass by missing them.
  it('upstream activation without the option still prefills them', async () => {
    const { workspaceService, provisioningUser } = setUp();

    await workspaceService.activateWorkspace(
      provisioningUser as never,
      { id: WORKSPACE_ID } as never,
    );

    expect(prefillCompanies).toHaveBeenCalledTimes(1);
    expect(prefillPeople).toHaveBeenCalledTimes(1);
    expect(prefillOpportunities).toHaveBeenCalledTimes(1);
  });
});
