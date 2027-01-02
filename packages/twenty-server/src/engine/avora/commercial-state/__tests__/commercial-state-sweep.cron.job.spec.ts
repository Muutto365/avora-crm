import { Logger } from '@nestjs/common';

import { type FindOperator, type Repository } from 'typeorm';

import { CommercialStateSweepCronJob } from 'src/engine/avora/commercial-state/commercial-state-sweep.cron.job';
import { type CommercialStateStore } from 'src/engine/avora/commercial-state/commercial-state.store';
import { type WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';
import { type WorkspaceOrmManager } from 'src/engine/twenty-orm/workspace-orm.manager';

// The workspaces that exist, what is overdue in each, and the records there.
const setUp = ({
  workspaces,
  overdue,
  records,
}: {
  workspaces: string[];
  overdue: Record<string, string[]>;
  records: string[] | Error;
}) => {
  const erase = jest.fn().mockResolvedValue(undefined);
  const eraseWorkspace = jest.fn().mockResolvedValue(undefined);
  const find = jest.fn(
    async ({ where }: { where: { id: FindOperator<string> }; withDeleted: boolean }) => {
      if (records instanceof Error) {
        throw records;
      }

      const ids = where.id.value as unknown as string[];

      return records.filter((id) => ids.includes(id)).map((id) => ({ id }));
    },
  );
  const store = {
    workspaceIds: async () => Object.keys(overdue),
    findOverdue: async (workspaceId: string, { after }: { after: string }) =>
      overdue[workspaceId].filter((id) => id > after).slice(0, 2),
    erase,
    eraseWorkspace,
  };
  const job = new CommercialStateSweepCronJob(
    store as unknown as CommercialStateStore,
    {
      executeInWorkspaceContext: (work: () => unknown) => work(),
      getRepository: () => ({ find }),
    } as unknown as WorkspaceOrmManager,
    {
      findOne: async ({ where }: { where: { id: string } }) =>
        workspaces.includes(where.id) ? { id: where.id } : null,
    } as unknown as Repository<WorkspaceEntity>,
  );

  return { job, erase, eraseWorkspace, find };
};

describe('CommercialStateSweepCronJob', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  it('erases what has no record, page by page, and keeps the rest', async () => {
    const { job, erase, eraseWorkspace, find } = setUp({
      workspaces: ['a'],
      overdue: { a: ['1', '2', '3', '4', '5'] },
      records: ['2', '4'],
    });

    await job.handle();
    expect(erase.mock.calls.map(([{ opportunityId }]) => opportunityId)).toEqual(['1', '3', '5']);
    expect(eraseWorkspace).not.toHaveBeenCalled();
    // A record in the trash can be restored.
    expect(find).toHaveBeenCalledWith(expect.objectContaining({ withDeleted: true }));
  });

  it('erases all that is left of a workspace that is gone', async () => {
    const { job, erase, eraseWorkspace } = setUp({
      workspaces: [],
      overdue: { gone: ['1'] },
      records: [],
    });

    await job.handle();
    expect(eraseWorkspace).toHaveBeenCalledWith('gone');
    expect(erase).not.toHaveBeenCalled();
  });

  it('erases nothing of a workspace it cannot read, and goes on to the next', async () => {
    const { job, erase, eraseWorkspace } = setUp({
      workspaces: ['a'],
      overdue: { a: ['1'], gone: [] },
      records: new Error('down'),
    });

    await job.handle();
    expect(erase).not.toHaveBeenCalled();
    expect(eraseWorkspace).toHaveBeenCalledWith('gone');
  });
});
