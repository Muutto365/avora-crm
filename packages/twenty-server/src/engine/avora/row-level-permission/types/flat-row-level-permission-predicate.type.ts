import { type RowLevelPermissionPredicateEntity } from 'src/engine/avora/row-level-permission/entities/row-level-permission-predicate.entity';
import { type FlatEntityFrom } from 'src/engine/metadata-modules/flat-entity/types/flat-entity-from.type';
import { type FlatEntityMaps } from 'src/engine/metadata-modules/flat-entity/types/flat-entity-maps.type';

export type FlatRowLevelPermissionPredicate =
  FlatEntityFrom<RowLevelPermissionPredicateEntity>;

export type FlatRowLevelPermissionPredicateMaps =
  FlatEntityMaps<FlatRowLevelPermissionPredicate>;
