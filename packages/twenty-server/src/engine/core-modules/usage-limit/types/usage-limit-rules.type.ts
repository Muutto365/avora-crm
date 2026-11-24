import { type UsageResourceType } from 'src/engine/avora/usage/usage-types';
import { type FlatUsageLimit } from 'src/engine/core-modules/usage-limit/types/flat-usage-limit.type';

export type UsageLimitRules = {
  byResourceType: Partial<Record<UsageResourceType, FlatUsageLimit[]>>;
};
