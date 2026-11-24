import { Injectable } from '@nestjs/common';

import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';
import {
  type FlatDeleteRowLevelPermissionPredicateGroupAction,
  type UniversalDeleteRowLevelPermissionPredicateGroupAction,
} from 'src/engine/avora/row-level-permission/types/row-level-permission-migration-action.type';
import { WorkspaceMigrationRunnerActionHandler } from 'src/engine/workspace-manager/workspace-migration/workspace-migration-runner/interfaces/workspace-migration-runner-action-handler-service.interface';
import {
  type WorkspaceMigrationActionRunnerArgs,
  type WorkspaceMigrationActionRunnerContext,
} from 'src/engine/workspace-manager/workspace-migration/workspace-migration-runner/types/workspace-migration-action-runner-args.type';

// Refuses to run: builders never emit this action, so reaching it means a
// migration was assembled outside the builders.
@Injectable()
export class DeleteRowLevelPermissionPredicateGroupActionHandlerService extends WorkspaceMigrationRunnerActionHandler(
  'delete',
  'rowLevelPermissionPredicateGroup',
) {
  constructor() {
    super();
  }

  override async transpileUniversalActionToFlatAction(
    _context: WorkspaceMigrationActionRunnerArgs<UniversalDeleteRowLevelPermissionPredicateGroupAction>,
  ): Promise<FlatDeleteRowLevelPermissionPredicateGroupAction> {
    throw new RemovedFeatureError('RowLevelPermission', 'delete');
  }

  async executeForMetadata(
    _context: WorkspaceMigrationActionRunnerContext<FlatDeleteRowLevelPermissionPredicateGroupAction>,
  ): Promise<void> {
    throw new RemovedFeatureError('RowLevelPermission', 'delete');
  }

  async executeForWorkspaceSchema(
    _context: WorkspaceMigrationActionRunnerContext<FlatDeleteRowLevelPermissionPredicateGroupAction>,
  ): Promise<void> {
    throw new RemovedFeatureError('RowLevelPermission', 'delete');
  }
}
