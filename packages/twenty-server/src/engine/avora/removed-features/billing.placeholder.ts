import { Injectable } from '@nestjs/common';

import { failClosed } from 'src/engine/avora/removed-features/fail-closed.util';
import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';

// Billing, credits and plans are not part of this distribution: they are
// handled outside the application. Each placeholder below answers only the
// questions open-source callers ask, with the answer that grants nothing;
// any other member refuses (see fail-closed.util).

export const NO_BILLING_SUBSCRIPTION = 'NO_BILLING_SUBSCRIPTION' as const;

// Only the "no subscription" case can occur here. The object branch keeps
// the callers' billing-only branches type-correct; they are unreachable
// because isBillingEnabled() is false.
export type CurrentBillingSubscription =
  | typeof NO_BILLING_SUBSCRIPTION
  | { currentPeriodStart: Date };

export enum BillingEntitlementKey {
  CUSTOM_DOMAIN = 'CUSTOM_DOMAIN',
}

@Injectable()
export class BillingService {
  constructor() {
    return failClosed(this, 'Billing');
  }

  // Callers run their billing branch only when this is true.
  isBillingEnabled(): boolean {
    return false;
  }

  // No entitlement is granted by this application.
  async hasEntitlement(
    _workspaceId: string,
    _entitlementKey: BillingEntitlementKey,
  ): Promise<boolean> {
    return false;
  }

  // Seats are billed outside the application, so every workspace created
  // here is treated as paid and becomes active. Answering false would leave
  // it in the onboarding state, which a cleanup job deletes after seven days
  // and which scheduled jobs skip. This grants no access: who may sign in is
  // decided at sign-in.
  async hasWorkspaceAnySubscription(_workspaceId: string): Promise<boolean> {
    return true;
  }

  // There is no plan-selection step to wait for. Inert: it gates an
  // onboarding screen, not access.
  async isSubscriptionIncompleteOnboardingStatus(
    _workspaceId: string,
  ): Promise<boolean> {
    return false;
  }

  async ensureBillingCustomer(_args: unknown): Promise<never> {
    throw new RemovedFeatureError('Billing', 'ensureBillingCustomer');
  }
}

@Injectable()
export class BillingUsageService {
  constructor() {
    return failClosed(this, 'BillingUsage');
  }

  // No credits exist, so credit-gated features are unavailable.
  async hasAvailableCredits(_workspaceId: string): Promise<boolean> {
    return false;
  }

  async hasAvailableCreditsOrThrow(_workspaceId: string): Promise<never> {
    throw new RemovedFeatureError('BillingUsage', 'hasAvailableCredits');
  }

  // Credit-gated features cannot be used.
  async canFeatureBeUsed(_workspaceId: string): Promise<boolean> {
    return false;
  }

  async decrementAvailableCreditsInCache(_args: unknown): Promise<never> {
    throw new RemovedFeatureError('BillingUsage', 'decrementAvailableCredits');
  }
}

// Reached only when the IS_BILLING_ENABLED setting is on; every member refuses.
@Injectable()
export class BillingSubscriptionService {
  constructor() {
    return failClosed(this, 'BillingSubscription');
  }

  async cancelSubscription(_workspaceId: string): Promise<never> {
    throw new RemovedFeatureError('BillingSubscription', 'cancelSubscription');
  }

  async assertSubscriptionCanceledOrNone(_workspaceId: string): Promise<never> {
    throw new RemovedFeatureError(
      'BillingSubscription',
      'assertSubscriptionCanceledOrNone',
    );
  }
}
