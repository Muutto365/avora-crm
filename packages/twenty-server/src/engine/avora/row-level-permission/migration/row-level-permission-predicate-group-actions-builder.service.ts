import { Injectable } from '@nestjs/common';

import { ALL_METADATA_NAME } from 'twenty-shared/metadata';

import { type FlatEntityUpdateValidationArgs } from 'src/engine/workspace-manager/workspace-migration/workspace-migration-builder/types/universal-flat-entity-update-validation-args.type';
import { type UniversalFlatEntityValidationArgs } from 'src/engine/workspace-manager/workspace-migration/workspace-migration-builder/types/universal-flat-entity-validation-args.type';
import { type UniversalFlatEntityValidationReturnType } from 'src/engine/workspace-manager/workspace-migration/workspace-migration-builder/types/universal-flat-entity-validation-result.type';
import { WorkspaceEntityMigrationBuilderService } from 'src/engine/workspace-manager/workspace-migration/workspace-migration-builder/services/workspace-entity-migration-builder.service';

const NOT_AVAILABLE = {
  code: 'ROW_LEVEL_PERMISSION_NOT_AVAILABLE',
  message: 'Row-level permissions are not available in this distribution',
};

// Refuses every create, update and delete: no migration may touch
// row-level permission predicates in this distribution.
@Injectable()
export class WorkspaceMigrationRowLevelPermissionPredicateGroupActionsBuilderService extends WorkspaceEntityMigrationBuilderService<
  typeof ALL_METADATA_NAME.rowLevelPermissionPredicateGroup
> {
  constructor() {
    super(ALL_METADATA_NAME.rowLevelPermissionPredicateGroup);
  }

  protected validateFlatEntityCreation(
    args: UniversalFlatEntityValidationArgs<typeof ALL_METADATA_NAME.rowLevelPermissionPredicateGroup>,
  ): UniversalFlatEntityValidationReturnType<
    typeof ALL_METADATA_NAME.rowLevelPermissionPredicateGroup,
    'create'
  > {
    return {
      status: 'fail',
      type: 'create',
      metadataName: ALL_METADATA_NAME.rowLevelPermissionPredicateGroup,
      errors: [NOT_AVAILABLE],
      flatEntityMinimalInformation: {
        universalIdentifier: args.flatEntityToValidate.universalIdentifier,
      },
    };
  }

  protected validateFlatEntityDeletion(
    args: UniversalFlatEntityValidationArgs<typeof ALL_METADATA_NAME.rowLevelPermissionPredicateGroup>,
  ): UniversalFlatEntityValidationReturnType<
    typeof ALL_METADATA_NAME.rowLevelPermissionPredicateGroup,
    'delete'
  > {
    return {
      status: 'fail',
      type: 'delete',
      metadataName: ALL_METADATA_NAME.rowLevelPermissionPredicateGroup,
      errors: [NOT_AVAILABLE],
      flatEntityMinimalInformation: {
        universalIdentifier: args.flatEntityToValidate.universalIdentifier,
      },
    };
  }

  protected validateFlatEntityUpdate(
    args: FlatEntityUpdateValidationArgs<typeof ALL_METADATA_NAME.rowLevelPermissionPredicateGroup>,
  ): UniversalFlatEntityValidationReturnType<
    typeof ALL_METADATA_NAME.rowLevelPermissionPredicateGroup,
    'update'
  > {
    return {
      status: 'fail',
      type: 'update',
      metadataName: ALL_METADATA_NAME.rowLevelPermissionPredicateGroup,
      errors: [NOT_AVAILABLE],
      flatEntityMinimalInformation: {
        universalIdentifier: args.universalIdentifier,
      },
    };
  }
}
