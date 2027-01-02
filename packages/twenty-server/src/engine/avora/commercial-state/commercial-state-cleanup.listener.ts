import { Injectable, Logger } from '@nestjs/common';

import { type ObjectRecordDestroyEvent } from 'twenty-shared/database-events';

import { CommercialStateStore } from 'src/engine/avora/commercial-state/commercial-state.store';
import { OnDatabaseBatchEvent } from 'src/engine/api/graphql/graphql-query-runner/decorators/on-database-batch-event.decorator';
import { DatabaseEventAction } from 'src/engine/api/graphql/graphql-query-runner/enums/database-event-action';
import { type WorkspaceEventBatch } from 'src/engine/workspace-event-emitter/types/workspace-event-batch.type';

// An opportunity erased for good takes what was known of it along, whether the
// feature is on or not: it may have been on before.
@Injectable()
export class CommercialStateCleanupListener {
  private readonly logger = new Logger(CommercialStateCleanupListener.name);

  constructor(private readonly store: CommercialStateStore) {}

  @OnDatabaseBatchEvent('opportunity', DatabaseEventAction.DESTROYED)
  async handleDestroyed({
    workspaceId,
    events,
  }: Pick<WorkspaceEventBatch<ObjectRecordDestroyEvent>, 'workspaceId' | 'events'>): Promise<void> {
    for (const { recordId: opportunityId } of events) {
      try {
        await this.store.erase({ workspaceId, opportunityId });
      } catch (error) {
        this.logger.error(
          `Commercial state of opportunity ${opportunityId} not erased: ${error instanceof Error ? error.name : 'error'}`,
        );
      }
    }
  }
}
