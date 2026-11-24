import { Global, Module } from '@nestjs/common';

import {
  BillingService,
  BillingSubscriptionService,
  BillingUsageService,
} from 'src/engine/avora/removed-features/billing.placeholder';
import { DnsManagerService } from 'src/engine/avora/removed-features/dns-manager.placeholder';
import {
  EmailGroupAccessService,
  UnsubscribeHostnameService,
} from 'src/engine/avora/removed-features/emailing-domain.placeholder';
import { EnterprisePlanService } from 'src/engine/avora/removed-features/enterprise-plan.placeholder';

const REMOVED_FEATURE_PLACEHOLDERS = [
  BillingService,
  BillingSubscriptionService,
  BillingUsageService,
  DnsManagerService,
  EmailGroupAccessService,
  EnterprisePlanService,
  UnsubscribeHostnameService,
];

// Provides the fail-closed placeholders to every module that injects them.
@Global()
@Module({
  providers: REMOVED_FEATURE_PLACEHOLDERS,
  exports: REMOVED_FEATURE_PLACEHOLDERS,
})
export class RemovedFeaturesModule {}
