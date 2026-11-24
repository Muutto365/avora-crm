import { isDefined } from 'twenty-shared/utils';

import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';

type MapsLike = { byUniversalIdentifier?: Record<string, unknown> } | undefined;

type PredicateMapsHolder = {
  flatRowLevelPermissionPredicateMaps?: MapsLike;
  flatRowLevelPermissionPredicateGroupMaps?: MapsLike;
};

const hasEntries = (maps: MapsLike) =>
  isDefined(maps?.byUniversalIdentifier) &&
  Object.keys(maps.byUniversalIdentifier).length > 0;

// Throws if any predicate is loaded: this distribution cannot evaluate them,
// and serving rows without them would widen access.
export const assertNoRowLevelPermissionPredicates = (
  holder: PredicateMapsHolder | undefined,
): void => {
  if (
    hasEntries(holder?.flatRowLevelPermissionPredicateMaps) ||
    hasEntries(holder?.flatRowLevelPermissionPredicateGroupMaps)
  ) {
    throw new RemovedFeatureError('RowLevelPermission', 'predicatesPresent');
  }
};

// Query hook: no row filter, after asserting that no predicate exists.
export const resolveRowLevelPermissionRecordFilter = ({
  internalContext,
}: {
  internalContext: PredicateMapsHolder;
  authContext?: unknown;
  objectMetadata?: unknown;
}): undefined => {
  assertNoRowLevelPermissionPredicates(internalContext);

  return undefined;
};

// Unreachable while resolveRowLevelPermissionRecordFilter returns undefined.
export const renderRowLevelPermissionFilterToSql = (_args: {
  recordFilter: unknown;
  tableAlias: string;
  objectMetadata: unknown;
  flatFieldMetadataMaps: unknown;
}): { sql: string; parameters: Record<string, unknown> } | undefined => {
  throw new RemovedFeatureError('RowLevelPermission', 'renderFilter');
};

// Write hook: nothing to validate, after asserting that no predicate exists.
export const validateRLSPredicatesForRecords = ({
  internalContext,
}: {
  records: unknown;
  objectMetadata: unknown;
  internalContext: PredicateMapsHolder;
  authContext?: unknown;
  shouldBypassPermissionChecks?: boolean;
  errorMessage?: string;
}): void => {
  assertNoRowLevelPermissionPredicates(internalContext);
};

// Subscription hook: no per-subscriber row filter, after the same assertion.
export const buildRowLevelPermissionRecordFilter = (
  args: PredicateMapsHolder & {
    flatFieldMetadataMaps?: unknown;
    objectMetadata?: unknown;
    roleIds?: unknown;
    workspaceMember?: unknown;
  },
): null => {
  assertNoRowLevelPermissionPredicates(args);

  return null;
};

// In-memory record/filter matching is not part of this distribution. A
// subscription that carries a filter therefore receives no live events
// (it must refetch), rather than events it may not be entitled to.
export const isRecordMatchingRLSRowLevelPermissionPredicate = (_args: {
  record: unknown;
  filter: unknown;
  flatObjectMetadata: unknown;
  flatFieldMetadataMaps: unknown;
  shouldIgnoreSoftDeleteDefaultFilter?: boolean;
}): boolean => false;
