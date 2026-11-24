import { type RowLevelPermissionPredicateGroupEntity } from 'src/engine/avora/row-level-permission/entities/row-level-permission-predicate-group.entity';
import { type UniversalFlatEntityFrom } from 'src/engine/workspace-manager/workspace-migration/universal-flat-entity/types/universal-flat-entity-from.type';

export type UniversalFlatRowLevelPermissionPredicateGroup =
  UniversalFlatEntityFrom<
    RowLevelPermissionPredicateGroupEntity,
    'rowLevelPermissionPredicateGroup'
  >;
