import { Injectable } from '@nestjs/common';

import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';
import {
  type FlatCreateRowLevelPermissionPredicateGroupAction,
  type UniversalCreateRowLevelPermissionPredicateGroupAction,
} from 'src/engine/avora/row-level-permission/types/row-level-permission-migration-action.type';
import { WorkspaceMigrationRunnerActionHandler } from 'src/engine/workspace-manager/workspace-migration/workspace-migration-runner/interfaces/workspace-migration-runner-action-handler-service.interface';
import {
  type WorkspaceMigrationActionRunnerArgs,
  type WorkspaceMigrationActionRunnerContext,
} from 'src/engine/workspace-manager/workspace-migration/workspace-migration-runner/types/workspace-migration-action-runner-args.type';

// Refuses to run: builders never emit this action, so reaching it means a
// migration was assembled outside the builders.
@Injectable()
export class CreateRowLevelPermissionPredicateGroupActionHandlerService extends WorkspaceMigrationRunnerActionHandler(
  'create',
  'rowLevelPermissionPredicateGroup',
) {
  constructor() {
    super();
  }

  override async transpileUniversalActionToFlatAction(
    _context: WorkspaceMigrationActionRunnerArgs<UniversalCreateRowLevelPermissionPredicateGroupAction>,
  ): Promise<FlatCreateRowLevelPermissionPredicateGroupAction> {
    throw new RemovedFeatureError('RowLevelPermission', 'create');
  }

  async executeForMetadata(
    _context: WorkspaceMigrationActionRunnerContext<FlatCreateRowLevelPermissionPredicateGroupAction>,
  ): Promise<void> {
    throw new RemovedFeatureError('RowLevelPermission', 'create');
  }

  async executeForWorkspaceSchema(
    _context: WorkspaceMigrationActionRunnerContext<FlatCreateRowLevelPermissionPredicateGroupAction>,
  ): Promise<void> {
    throw new RemovedFeatureError('RowLevelPermission', 'create');
  }
}
