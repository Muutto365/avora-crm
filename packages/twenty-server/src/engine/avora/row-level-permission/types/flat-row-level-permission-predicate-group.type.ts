import { type RowLevelPermissionPredicateGroupEntity } from 'src/engine/avora/row-level-permission/entities/row-level-permission-predicate-group.entity';
import { type FlatEntityFrom } from 'src/engine/metadata-modules/flat-entity/types/flat-entity-from.type';
import { type FlatEntityMaps } from 'src/engine/metadata-modules/flat-entity/types/flat-entity-maps.type';

export type FlatRowLevelPermissionPredicateGroup =
  FlatEntityFrom<RowLevelPermissionPredicateGroupEntity>;

export type FlatRowLevelPermissionPredicateGroupMaps =
  FlatEntityMaps<FlatRowLevelPermissionPredicateGroup>;
