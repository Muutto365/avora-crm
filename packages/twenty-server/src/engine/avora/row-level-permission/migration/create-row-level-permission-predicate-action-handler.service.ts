import { Injectable } from '@nestjs/common';

import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';
import {
  type FlatCreateRowLevelPermissionPredicateAction,
  type UniversalCreateRowLevelPermissionPredicateAction,
} from 'src/engine/avora/row-level-permission/types/row-level-permission-migration-action.type';
import { WorkspaceMigrationRunnerActionHandler } from 'src/engine/workspace-manager/workspace-migration/workspace-migration-runner/interfaces/workspace-migration-runner-action-handler-service.interface';
import {
  type WorkspaceMigrationActionRunnerArgs,
  type WorkspaceMigrationActionRunnerContext,
} from 'src/engine/workspace-manager/workspace-migration/workspace-migration-runner/types/workspace-migration-action-runner-args.type';

// Refuses to run: builders never emit this action, so reaching it means a
// migration was assembled outside the builders.
@Injectable()
export class CreateRowLevelPermissionPredicateActionHandlerService extends WorkspaceMigrationRunnerActionHandler(
  'create',
  'rowLevelPermissionPredicate',
) {
  constructor() {
    super();
  }

  override async transpileUniversalActionToFlatAction(
    _context: WorkspaceMigrationActionRunnerArgs<UniversalCreateRowLevelPermissionPredicateAction>,
  ): Promise<FlatCreateRowLevelPermissionPredicateAction> {
    throw new RemovedFeatureError('RowLevelPermission', 'create');
  }

  async executeForMetadata(
    _context: WorkspaceMigrationActionRunnerContext<FlatCreateRowLevelPermissionPredicateAction>,
  ): Promise<void> {
    throw new RemovedFeatureError('RowLevelPermission', 'create');
  }

  async executeForWorkspaceSchema(
    _context: WorkspaceMigrationActionRunnerContext<FlatCreateRowLevelPermissionPredicateAction>,
  ): Promise<void> {
    throw new RemovedFeatureError('RowLevelPermission', 'create');
  }
}
