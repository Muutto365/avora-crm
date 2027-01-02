import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';

import { isDefined } from 'twenty-shared/utils';
import { In, Repository } from 'typeorm';

import { RECORD_WAIT_MILLISECONDS } from 'src/engine/avora/commercial-state/commercial-state.service';
import { CommercialStateStore } from 'src/engine/avora/commercial-state/commercial-state.store';
import { SentryCronMonitor } from 'src/engine/core-modules/cron/sentry-cron-monitor.decorator';
import { Process } from 'src/engine/core-modules/message-queue/decorators/process.decorator';
import { Processor } from 'src/engine/core-modules/message-queue/decorators/processor.decorator';
import { MessageQueue } from 'src/engine/core-modules/message-queue/message-queue.constants';
import { WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';
import { buildSystemAuthContext } from 'src/engine/twenty-orm/utils/build-system-auth-context.util';
import { WorkspaceOrmManager } from 'src/engine/twenty-orm/workspace-orm.manager';
import { OpportunityWorkspaceEntity } from 'src/modules/opportunity/standard-objects/opportunity.workspace-entity';

export const COMMERCIAL_STATE_SWEEP_CRON_PATTERN = '30 3 * * *';

const BATCH_SIZE = 500;
const BEFORE_EVERY_ID = '00000000-0000-0000-0000-000000000000';

// Finds what an erasure missed: the event of a destroyed opportunity can get
// lost, and a workspace can be deleted by a server that does not know these
// tables. Whether the feature is on or not: it may have been on before.
@Injectable()
@Processor(MessageQueue.cronQueue)
export class CommercialStateSweepCronJob {
  private readonly logger = new Logger(CommercialStateSweepCronJob.name);

  constructor(
    private readonly store: CommercialStateStore,
    private readonly workspaceOrmManager: WorkspaceOrmManager,
    @InjectRepository(WorkspaceEntity)
    private readonly workspaceRepository: Repository<WorkspaceEntity>,
  ) {}

  @Process(CommercialStateSweepCronJob.name)
  @SentryCronMonitor(CommercialStateSweepCronJob.name, COMMERCIAL_STATE_SWEEP_CRON_PATTERN)
  async handle(): Promise<void> {
    for (const workspaceId of await this.store.workspaceIds()) {
      // One workspace that cannot be read must not keep the others' rows.
      try {
        await this.sweep(workspaceId);
      } catch (error) {
        this.logger.error(
          `Commercial state of workspace ${workspaceId} not swept: ${error instanceof Error ? error.name : 'error'}`,
        );
      }
    }
  }

  private async sweep(workspaceId: string): Promise<void> {
    const workspace = await this.workspaceRepository.findOne({
      where: { id: workspaceId },
      withDeleted: true,
    });

    if (!isDefined(workspace)) {
      await this.store.eraseWorkspace(workspaceId);
      this.logger.warn(`Erased what was left of the deleted workspace ${workspaceId}`);

      return;
    }

    const createdBefore = new Date(Date.now() - RECORD_WAIT_MILLISECONDS);
    let after = BEFORE_EVERY_ID;
    let erased = 0;

    for (;;) {
      const overdue = await this.store.findOverdue(workspaceId, {
        createdBefore,
        after,
        limit: BATCH_SIZE,
      });

      if (overdue.length === 0) {
        break;
      }

      const present = await this.presentOf(workspaceId, overdue);

      for (const opportunityId of overdue.filter((id) => !present.has(id))) {
        await this.store.erase({ workspaceId, opportunityId });
        erased += 1;
      }

      after = overdue[overdue.length - 1];
    }

    if (erased > 0) {
      this.logger.warn(`Erased ${erased} commercial states without a record in ${workspaceId}`);
    }
  }

  // The trash counts as present: a person can restore from it.
  private async presentOf(workspaceId: string, ids: string[]): Promise<Set<string>> {
    return this.workspaceOrmManager.executeInWorkspaceContext(async () => {
      const opportunities = await this.workspaceOrmManager
        .getRepository(OpportunityWorkspaceEntity, { shouldBypassPermissionChecks: true })
        .find({ where: { id: In(ids) }, withDeleted: true });

      return new Set(opportunities.map(({ id }) => id));
    }, buildSystemAuthContext(workspaceId));
  }
}
