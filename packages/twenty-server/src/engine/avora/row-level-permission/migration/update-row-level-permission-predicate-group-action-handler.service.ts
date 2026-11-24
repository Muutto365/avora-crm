import { Injectable } from '@nestjs/common';

import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';
import {
  type FlatUpdateRowLevelPermissionPredicateGroupAction,
  type UniversalUpdateRowLevelPermissionPredicateGroupAction,
} from 'src/engine/avora/row-level-permission/types/row-level-permission-migration-action.type';
import { WorkspaceMigrationRunnerActionHandler } from 'src/engine/workspace-manager/workspace-migration/workspace-migration-runner/interfaces/workspace-migration-runner-action-handler-service.interface';
import {
  type WorkspaceMigrationActionRunnerArgs,
  type WorkspaceMigrationActionRunnerContext,
} from 'src/engine/workspace-manager/workspace-migration/workspace-migration-runner/types/workspace-migration-action-runner-args.type';

// Refuses to run: builders never emit this action, so reaching it means a
// migration was assembled outside the builders.
@Injectable()
export class UpdateRowLevelPermissionPredicateGroupActionHandlerService extends WorkspaceMigrationRunnerActionHandler(
  'update',
  'rowLevelPermissionPredicateGroup',
) {
  constructor() {
    super();
  }

  override async transpileUniversalActionToFlatAction(
    _context: WorkspaceMigrationActionRunnerArgs<UniversalUpdateRowLevelPermissionPredicateGroupAction>,
  ): Promise<FlatUpdateRowLevelPermissionPredicateGroupAction> {
    throw new RemovedFeatureError('RowLevelPermission', 'update');
  }

  async executeForMetadata(
    _context: WorkspaceMigrationActionRunnerContext<FlatUpdateRowLevelPermissionPredicateGroupAction>,
  ): Promise<void> {
    throw new RemovedFeatureError('RowLevelPermission', 'update');
  }

  async executeForWorkspaceSchema(
    _context: WorkspaceMigrationActionRunnerContext<FlatUpdateRowLevelPermissionPredicateGroupAction>,
  ): Promise<void> {
    throw new RemovedFeatureError('RowLevelPermission', 'update');
  }
}
