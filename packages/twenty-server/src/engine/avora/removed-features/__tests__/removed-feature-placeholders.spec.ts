import {
  BillingEntitlementKey,
  BillingService,
  BillingSubscriptionService,
  BillingUsageService,
} from 'src/engine/avora/removed-features/billing.placeholder';
import { DnsManagerService } from 'src/engine/avora/removed-features/dns-manager.placeholder';
import {
  EmailGroupAccessService,
  UnsubscribeHostnameService,
} from 'src/engine/avora/removed-features/emailing-domain.placeholder';
import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';

const declaredMembers = (instance: object) =>
  Object.getOwnPropertyNames(Object.getPrototypeOf(instance))
    .filter((name) => name !== 'constructor')
    .sort();

// Reads a member the placeholder does not declare, as a caller written
// against upstream's richer service might.
const readUndeclared = (instance: object, name: string) =>
  (instance as Record<string, unknown>)[name];

describe('removed-feature placeholders', () => {
  describe('declare only the members open-source callers use', () => {
    it.each([
      [
        new BillingService(),
        [
          'ensureBillingCustomer',
          'hasEntitlement',
          'hasWorkspaceAnySubscription',
          'isBillingEnabled',
          'isSubscriptionIncompleteOnboardingStatus',
        ],
      ],
      [
        new BillingUsageService(),
        [
          'canFeatureBeUsed',
          'decrementAvailableCreditsInCache',
          'hasAvailableCredits',
          'hasAvailableCreditsOrThrow',
        ],
      ],
      [
        new BillingSubscriptionService(),
        ['assertSubscriptionCanceledOrNone', 'cancelSubscription'],
      ],
      [
        new DnsManagerService(),
        [
          'deleteHostnameSilently',
          'getHostnameWithRecords',
          'isHostnameWorking',
          'refreshHostname',
          'registerHostname',
          'updateHostname',
        ],
      ],
      [new EmailGroupAccessService(), ['validateEmailGroupAccessOrThrow']],
      [
        new UnsubscribeHostnameService(),
        ['deprovision', 'sync', 'withDnsRecords'],
      ],
    ])('%p', (instance, expectedMembers) => {
      expect(declaredMembers(instance)).toEqual([...expectedMembers].sort());
    });
  });

  describe('undeclared members are absent, never truthy', () => {
    it.each([
      [new BillingService(), 'isEnabled'],
      [new BillingUsageService(), 'hasCredits'],
      [new DnsManagerService(), 'isHostnameRegistered'],
      [new EmailGroupAccessService(), 'hasAccess'],
      [new UnsubscribeHostnameService(), 'isProvisioned'],
    ])('%p.%s', (instance, name) => {
      expect(readUndeclared(instance, name)).toBeUndefined();
      expect(name in instance).toBe(false);
      expect(Boolean(readUndeclared(instance, name))).toBe(false);
    });
  });

  describe('answers grant nothing', () => {
    it('billing is off and entitles nothing', async () => {
      const billingService = new BillingService();

      expect(billingService.isBillingEnabled()).toBe(false);
      await expect(
        billingService.hasEntitlement('workspace', BillingEntitlementKey.CUSTOM_DOMAIN),
      ).resolves.toBe(false);
      await expect(
        billingService.isSubscriptionIncompleteOnboardingStatus('workspace'),
      ).resolves.toBe(false);
      await expect(
        billingService.ensureBillingCustomer({}),
      ).rejects.toBeInstanceOf(RemovedFeatureError);
    });

    it('activates workspaces created here (documented exception)', async () => {
      await expect(
        new BillingService().hasWorkspaceAnySubscription('workspace'),
      ).resolves.toBe(true);
    });

    it('credit-gated features are unavailable', async () => {
      const billingUsageService = new BillingUsageService();

      await expect(billingUsageService.hasAvailableCredits('w')).resolves.toBe(false);
      await expect(billingUsageService.canFeatureBeUsed('w')).resolves.toBe(false);
      await expect(
        billingUsageService.hasAvailableCreditsOrThrow('w'),
      ).rejects.toBeInstanceOf(RemovedFeatureError);
      await expect(
        billingUsageService.decrementAvailableCreditsInCache({}),
      ).rejects.toBeInstanceOf(RemovedFeatureError);
    });

    it('subscription operations refuse', async () => {
      const service = new BillingSubscriptionService();

      await expect(service.cancelSubscription('w')).rejects.toBeInstanceOf(
        RemovedFeatureError,
      );
      await expect(
        service.assertSubscriptionCanceledOrNone('w'),
      ).rejects.toBeInstanceOf(RemovedFeatureError);
    });

    it('every hostname operation refuses', async () => {
      const service = new DnsManagerService();

      for (const call of [
        () => service.registerHostname('a.example'),
        () => service.updateHostname('a.example', 'b.example'),
        () => service.deleteHostnameSilently('a.example'),
        () => service.getHostnameWithRecords('a.example'),
        () => service.refreshHostname('a.example'),
        () => service.isHostnameWorking('a.example'),
      ]) {
        await expect(call()).rejects.toBeInstanceOf(RemovedFeatureError);
      }
    });

    it('mail-domain access and unsubscribe hostnames refuse', async () => {
      expect(() =>
        new EmailGroupAccessService().validateEmailGroupAccessOrThrow(),
      ).toThrow(RemovedFeatureError);

      const unsubscribe = new UnsubscribeHostnameService();
      const domain = {} as Parameters<typeof unsubscribe.deprovision>[0];

      await expect(
        unsubscribe.sync('w', 'd', { provision: true }),
      ).rejects.toBeInstanceOf(RemovedFeatureError);
      await expect(unsubscribe.deprovision(domain)).rejects.toBeInstanceOf(
        RemovedFeatureError,
      );
      await expect(unsubscribe.withDnsRecords(domain)).rejects.toBeInstanceOf(
        RemovedFeatureError,
      );
    });
  });
});
