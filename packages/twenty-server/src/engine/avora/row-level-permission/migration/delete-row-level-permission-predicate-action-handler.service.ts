import { Injectable } from '@nestjs/common';

import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';
import {
  type FlatDeleteRowLevelPermissionPredicateAction,
  type UniversalDeleteRowLevelPermissionPredicateAction,
} from 'src/engine/avora/row-level-permission/types/row-level-permission-migration-action.type';
import { WorkspaceMigrationRunnerActionHandler } from 'src/engine/workspace-manager/workspace-migration/workspace-migration-runner/interfaces/workspace-migration-runner-action-handler-service.interface';
import {
  type WorkspaceMigrationActionRunnerArgs,
  type WorkspaceMigrationActionRunnerContext,
} from 'src/engine/workspace-manager/workspace-migration/workspace-migration-runner/types/workspace-migration-action-runner-args.type';

// Refuses to run: builders never emit this action, so reaching it means a
// migration was assembled outside the builders.
@Injectable()
export class DeleteRowLevelPermissionPredicateActionHandlerService extends WorkspaceMigrationRunnerActionHandler(
  'delete',
  'rowLevelPermissionPredicate',
) {
  constructor() {
    super();
  }

  override async transpileUniversalActionToFlatAction(
    _context: WorkspaceMigrationActionRunnerArgs<UniversalDeleteRowLevelPermissionPredicateAction>,
  ): Promise<FlatDeleteRowLevelPermissionPredicateAction> {
    throw new RemovedFeatureError('RowLevelPermission', 'delete');
  }

  async executeForMetadata(
    _context: WorkspaceMigrationActionRunnerContext<FlatDeleteRowLevelPermissionPredicateAction>,
  ): Promise<void> {
    throw new RemovedFeatureError('RowLevelPermission', 'delete');
  }

  async executeForWorkspaceSchema(
    _context: WorkspaceMigrationActionRunnerContext<FlatDeleteRowLevelPermissionPredicateAction>,
  ): Promise<void> {
    throw new RemovedFeatureError('RowLevelPermission', 'delete');
  }
}
