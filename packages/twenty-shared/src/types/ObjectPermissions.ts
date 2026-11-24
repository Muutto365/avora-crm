import { type RestrictedFieldsPermissions } from './RestrictedFieldsPermissions';

export type ObjectPermissions = {
  canReadObjectRecords: boolean;
  canUpdateObjectRecords: boolean;
  canSoftDeleteObjectRecords: boolean;
  canDestroyObjectRecords: boolean;
  restrictedFields: RestrictedFieldsPermissions;
  // Row-level permissions are not part of this distribution: always empty.
  rowLevelPermissionPredicates: never[];
  rowLevelPermissionPredicateGroups: never[];
};
