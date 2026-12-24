import { ConflictException, NotFoundException } from '@nestjs/common';

import { WorkspaceActivationStatus } from 'twenty-shared/workspace';

import {
  AvoraProvisioningService,
  PROVISIONING_CONFLICT_CODE,
} from 'src/engine/avora/provisioning/avora-provisioning.service';

const TENANT_ID = 'a1b2c3d4-0000-4000-8000-00000000000a';
const WORKSPACE_ID = 'b1b2c3d4-0000-4000-8000-00000000000a';

type StoredWorkspace = {
  id: string;
  tenantId: string;
  displayName: string;
  activationStatus: WorkspaceActivationStatus;
  deletedAt: Date | null;
};

// An in-memory workspace table behind upstream's own suspend and
// reactivate operations, which move between exactly these states.
const setUp = (initial: Partial<StoredWorkspace> | null) => {
  let stored: StoredWorkspace | null =
    initial === null
      ? null
      : {
          id: WORKSPACE_ID,
          tenantId: TENANT_ID,
          displayName: 'Tenant',
          activationStatus: WorkspaceActivationStatus.ACTIVE,
          deletedAt: null,
          ...initial,
        };

  const workspaceRepository = {
    findOne: jest.fn(async () => (stored === null ? null : { ...stored })),
    findOneOrFail: jest.fn(async () => {
      if (stored === null) {
        throw new Error('not found');
      }

      return { ...stored };
    }),
    update: jest.fn(async (_id: string, values: Partial<StoredWorkspace>) => {
      stored = { ...(stored as StoredWorkspace), ...values };
    }),
  };

  const workspaceService = {
    suspendWorkspace: jest.fn(async () => {
      if (stored?.activationStatus === WorkspaceActivationStatus.SUSPENDED) {
        return false;
      }
      stored = {
        ...(stored as StoredWorkspace),
        activationStatus: WorkspaceActivationStatus.SUSPENDED,
      };

      return true;
    }),
    reactivateWorkspace: jest.fn(async () => {
      stored = {
        ...(stored as StoredWorkspace),
        activationStatus: WorkspaceActivationStatus.ACTIVE,
      };

      return true;
    }),
    activateWorkspace: jest.fn(),
  };

  const lockHeld = { value: false };
  const queryRunner = {
    connect: jest.fn(),
    startTransaction: jest.fn(),
    query: jest.fn(async () => [{ locked: !lockHeld.value }]),
    commitTransaction: jest.fn(),
    rollbackTransaction: jest.fn(),
    release: jest.fn(),
    isTransactionActive: false,
  };

  const coreEntityCacheService = { invalidate: jest.fn() };
  const bookingPipelineService = { ensureForTenant: jest.fn() };
  const salesFieldsService = { ensureForWorkspace: jest.fn() };

  const service = new AvoraProvisioningService(
    workspaceRepository as never,
    {} as never,
    {} as never,
    { createQueryRunner: () => queryRunner } as never,
    {} as never,
    {} as never,
    workspaceService as never,
    {} as never,
    coreEntityCacheService as never,
    bookingPipelineService as never,
    salesFieldsService as never,
  );

  return {
    service,
    workspaceService,
    workspaceRepository,
    coreEntityCacheService,
    bookingPipelineService,
    salesFieldsService,
    lockHeld,
    current: () => stored,
  };
};

describe('AvoraProvisioningService suspension', () => {
  it('suspends an active workspace with upstream\'s own suspension', async () => {
    const { service, workspaceService, current } = setUp({});

    await expect(
      service.setSuspension({ tenantId: TENANT_ID, action: 'suspend' }),
    ).resolves.toEqual({
      tenantId: TENANT_ID,
      workspaceId: WORKSPACE_ID,
      status: WorkspaceActivationStatus.SUSPENDED,
    });
    expect(workspaceService.suspendWorkspace).toHaveBeenCalledWith(
      WORKSPACE_ID,
    );
    expect(current()?.deletedAt).toBeNull();
  });

  it('resumes a suspended workspace', async () => {
    const { service, workspaceService } = setUp({
      activationStatus: WorkspaceActivationStatus.SUSPENDED,
    });

    await expect(
      service.setSuspension({ tenantId: TENANT_ID, action: 'resume' }),
    ).resolves.toMatchObject({ status: WorkspaceActivationStatus.ACTIVE });
    expect(workspaceService.reactivateWorkspace).toHaveBeenCalledWith(
      WORKSPACE_ID,
    );
  });

  it.each([
    ['suspending a suspended', 'suspend', WorkspaceActivationStatus.SUSPENDED],
    ['resuming an active', 'resume', WorkspaceActivationStatus.ACTIVE],
  ] as const)(
    '%s workspace changes nothing and answers its status',
    async (_label, action, status) => {
      const { service, workspaceService } = setUp({ activationStatus: status });

      await expect(
        service.setSuspension({ tenantId: TENANT_ID, action }),
      ).resolves.toEqual({
        tenantId: TENANT_ID,
        workspaceId: WORKSPACE_ID,
        status,
      });
      expect(workspaceService.suspendWorkspace).not.toHaveBeenCalled();
      expect(workspaceService.reactivateWorkspace).not.toHaveBeenCalled();
    },
  );

  it.each(['suspend', 'resume'] as const)(
    'an unknown tenant is 404 not_found (%s)',
    async (action) => {
      const { service } = setUp(null);

      await expect(
        service.setSuspension({ tenantId: TENANT_ID, action }),
      ).rejects.toEqual(new NotFoundException('not_found'));
    },
  );

  it.each([
    WorkspaceActivationStatus.PENDING_CREATION,
    WorkspaceActivationStatus.ONGOING_CREATION,
  ])(
    'a workspace whose provisioning has not finished (%s) is neither suspended nor resumed',
    async (activationStatus) => {
      for (const action of ['suspend', 'resume'] as const) {
        const { service, workspaceService } = setUp({ activationStatus });

        await expect(
          service.setSuspension({ tenantId: TENANT_ID, action }),
        ).rejects.toEqual(new ConflictException('not_provisioned'));
        expect(workspaceService.suspendWorkspace).not.toHaveBeenCalled();
        expect(workspaceService.reactivateWorkspace).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ['suspend', WorkspaceActivationStatus.ACTIVE],
    ['resume', WorkspaceActivationStatus.SUSPENDED],
  ] as const)(
    'a deleted workspace is 409 deleted, never changed (%s)',
    async (action, activationStatus) => {
      const { service, workspaceService } = setUp({
        activationStatus,
        deletedAt: new Date(),
      });

      await expect(
        service.setSuspension({ tenantId: TENANT_ID, action }),
      ).rejects.toEqual(new ConflictException('deleted'));
      expect(workspaceService.suspendWorkspace).not.toHaveBeenCalled();
      expect(workspaceService.reactivateWorkspace).not.toHaveBeenCalled();
    },
  );

  it.each(['suspend', 'resume'] as const)(
    'waits for no concurrent call for the same tenant: 409 busy (%s)',
    async (action) => {
      const { service, workspaceService, lockHeld } = setUp({});

      lockHeld.value = true;

      await expect(
        service.setSuspension({ tenantId: TENANT_ID, action }),
      ).rejects.toEqual(new ConflictException('busy'));
      expect(workspaceService.suspendWorkspace).not.toHaveBeenCalled();
      expect(workspaceService.reactivateWorkspace).not.toHaveBeenCalled();
    },
  );
});

describe('AvoraProvisioningService provisioning conflicts', () => {
  // The caller branches on these: it retries only busy.
  it('answers stable codes in the 409 body', async () => {
    expect(PROVISIONING_CONFLICT_CODE).toEqual({
      BUSY: 'busy',
      DELETED: 'deleted',
      NOT_PROVISIONED: 'not_provisioned',
      PROTECTED: 'protected',
    });

    const { service, lockHeld } = setUp({});

    lockHeld.value = true;

    const refusal = await service
      .setSuspension({ tenantId: TENANT_ID, action: 'suspend' })
      .catch((error: ConflictException) => error);

    expect((refusal as ConflictException).getStatus()).toBe(409);
    expect((refusal as ConflictException).getResponse()).toMatchObject({
      message: 'busy',
      statusCode: 409,
    });
  });

  it('a concurrent call for the same tenant is 409 busy', async () => {
    const { service, workspaceRepository, lockHeld } = setUp({});

    lockHeld.value = true;

    await expect(
      service.ensureTenant({ tenantId: TENANT_ID, displayName: 'Tenant' }),
    ).rejects.toEqual(new ConflictException('busy'));
    expect(workspaceRepository.findOne).not.toHaveBeenCalled();
  });

  it('a deleted workspace is 409 deleted', async () => {
    const { service, workspaceRepository } = setUp({
      deletedAt: new Date(),
    });

    await expect(
      service.ensureTenant({ tenantId: TENANT_ID, displayName: 'Renamed' }),
    ).rejects.toEqual(new ConflictException('deleted'));
    expect(workspaceRepository.update).not.toHaveBeenCalled();
  });
});

describe('AvoraProvisioningService booking pipeline', () => {
  it('is ensured on every call for an active workspace', async () => {
    const { service, bookingPipelineService, salesFieldsService } = setUp({});

    await service.ensureTenant({ tenantId: TENANT_ID, displayName: 'Tenant' });

    expect(bookingPipelineService.ensureForTenant).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      workspaceId: WORKSPACE_ID,
    });
    expect(salesFieldsService.ensureForWorkspace).toHaveBeenCalledWith(
      WORKSPACE_ID,
    );
  });

  it('is left alone while the workspace is suspended', async () => {
    const { service, bookingPipelineService, salesFieldsService } = setUp({
      activationStatus: WorkspaceActivationStatus.SUSPENDED,
    });

    await service.ensureTenant({ tenantId: TENANT_ID, displayName: 'Tenant' });

    expect(bookingPipelineService.ensureForTenant).not.toHaveBeenCalled();
    expect(salesFieldsService.ensureForWorkspace).not.toHaveBeenCalled();
  });
});

describe('AvoraProvisioningService provisioning a suspended workspace', () => {
  it('applies the display name only and keeps it suspended', async () => {
    const { service, workspaceService, workspaceRepository, current } = setUp(
      { activationStatus: WorkspaceActivationStatus.SUSPENDED },
    );

    await expect(
      service.ensureTenant({ tenantId: TENANT_ID, displayName: 'Renamed' }),
    ).resolves.toEqual({
      tenantId: TENANT_ID,
      workspaceId: WORKSPACE_ID,
      status: WorkspaceActivationStatus.SUSPENDED,
      created: false,
    });
    expect(workspaceRepository.update).toHaveBeenCalledWith(WORKSPACE_ID, {
      displayName: 'Renamed',
    });
    expect(current()).toMatchObject({
      displayName: 'Renamed',
      activationStatus: WorkspaceActivationStatus.SUSPENDED,
    });
    expect(workspaceService.activateWorkspace).not.toHaveBeenCalled();
    expect(workspaceService.reactivateWorkspace).not.toHaveBeenCalled();
  });
});

describe('AvoraProvisioningService protected tenants', () => {
  const OTHER_TENANT_ID = 'c1b2c3d4-0000-4000-8000-00000000000c';
  const savedEnv = { ...process.env };

  const bindStaffTenant = (tenantId: string) => {
    process.env.AVORA_TENANT_BINDINGS = JSON.stringify([
      {
        issuer: 'https://auth.example.test/realms/staff',
        jwks_url: 'https://auth.example.test/realms/staff/certs',
        mode: 'fixed',
        tenant_id: tenantId,
      },
      {
        issuer: 'https://auth.example.test/realms/tenants',
        jwks_url: 'https://auth.example.test/realms/tenants/certs',
        mode: 'organization',
      },
    ]);
    process.env.AVORA_OIDC_CLIENTS = 'hub';
  };

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('refuses to suspend the tenant a fixed binding pins, and changes nothing', async () => {
    bindStaffTenant(TENANT_ID);
    const { service, workspaceService, current } = setUp({});

    await expect(
      service.setSuspension({ tenantId: TENANT_ID, action: 'suspend' }),
    ).rejects.toEqual(
      new ConflictException(PROVISIONING_CONFLICT_CODE.PROTECTED),
    );
    expect(workspaceService.suspendWorkspace).not.toHaveBeenCalled();
    expect(current()?.activationStatus).toBe(WorkspaceActivationStatus.ACTIVE);
  });

  it('still resumes the pinned tenant', async () => {
    bindStaffTenant(TENANT_ID);
    const { service } = setUp({
      activationStatus: WorkspaceActivationStatus.SUSPENDED,
    });

    await expect(
      service.setSuspension({ tenantId: TENANT_ID, action: 'resume' }),
    ).resolves.toMatchObject({ status: WorkspaceActivationStatus.ACTIVE });
  });

  it('suspends every other tenant, organization bindings protecting none', async () => {
    bindStaffTenant(OTHER_TENANT_ID);
    const { service, workspaceService } = setUp({});

    await expect(
      service.setSuspension({ tenantId: TENANT_ID, action: 'suspend' }),
    ).resolves.toMatchObject({ status: WorkspaceActivationStatus.SUSPENDED });
    expect(workspaceService.suspendWorkspace).toHaveBeenCalledWith(
      WORKSPACE_ID,
    );
  });

  it('protects nothing without bindings', async () => {
    delete process.env.AVORA_TENANT_BINDINGS;
    delete process.env.AVORA_OIDC_CLIENTS;
    delete process.env.AVORA_OIDC_AUDIENCE;
    const { service } = setUp({});

    await expect(
      service.setSuspension({ tenantId: TENANT_ID, action: 'suspend' }),
    ).resolves.toMatchObject({ status: WorkspaceActivationStatus.SUSPENDED });
  });
});
