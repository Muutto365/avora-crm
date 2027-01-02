import { Logger } from '@nestjs/common';

import { type DataSource } from 'typeorm';

import { eraseWorkspace } from 'src/engine/avora/commercial-state/commercial-state.store';
import { WorkspaceService } from 'src/engine/core-modules/workspace/services/workspace.service';
import { type WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';

jest.mock('src/engine/avora/commercial-state/commercial-state.store', () => ({
  eraseWorkspace: jest.fn(),
}));

type HardDeletion = {
  hardDeleteWorkspaceWithApplicationUninstallLock: (workspace: WorkspaceEntity) => Promise<unknown>;
};

const WORKSPACE = { id: 'workspace-a', deletedAt: null } as unknown as WorkspaceEntity;

// Upstream's own service, with only what the deletion of a workspace touches.
const setUp = () => {
  const dropSchema = jest.fn();
  const deleteWorkspace = jest.fn();
  const done = async () => undefined;
  const coreDataSource = {
    getRepository: () => ({ find: async () => [] }),
  } as unknown as DataSource;
  const service: HardDeletion = Object.assign(Object.create(WorkspaceService.prototype), {
    logger: new Logger('test'),
    coreDataSource,
    postgresAdvisoryLockService: {
      tryWithLock: async (_: string, work: () => Promise<unknown>) => ({
        acquired: true,
        value: await work(),
      }),
    },
    userWorkspaceRepository: { find: async () => [] },
    workspaceRepository: { delete: deleteWorkspace },
    billingService: { isBillingEnabled: () => false },
    deleteWorkspaceSyncableMetadataEntities: done,
    workspaceSchemaService: { deleteWorkspaceDBSchema: dropSchema },
    workspaceCacheStorageService: { flush: done },
    flatEntityMapsCacheService: { flushFlatEntityMaps: done },
    deleteCascadeMessageQueueService: { add: done },
    coreEntityCacheService: { invalidate: done },
  });

  return { service, coreDataSource, dropSchema, deleteWorkspace };
};

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation();
  jest.mocked(eraseWorkspace).mockReset().mockResolvedValue(undefined);
});

describe('the deletion of a workspace', () => {
  it('erases the commercial state with it', async () => {
    const { service, coreDataSource, deleteWorkspace } = setUp();

    await service.hardDeleteWorkspaceWithApplicationUninstallLock(WORKSPACE);
    expect(eraseWorkspace).toHaveBeenCalledWith(coreDataSource, WORKSPACE.id);
    expect(deleteWorkspace).toHaveBeenCalledWith(WORKSPACE.id);
  });

  it('stops before anything is lost when that fails', async () => {
    const { service, dropSchema, deleteWorkspace } = setUp();

    jest.mocked(eraseWorkspace).mockRejectedValue(new Error('down'));
    await expect(
      service.hardDeleteWorkspaceWithApplicationUninstallLock(WORKSPACE),
    ).rejects.toThrow('down');
    expect(dropSchema).not.toHaveBeenCalled();
    expect(deleteWorkspace).not.toHaveBeenCalled();
  });
});
