import { GUARDS_METADATA, METHOD_METADATA } from '@nestjs/common/constants';

import { readdirSync, readFileSync } from 'fs';
import { join, relative, resolve } from 'path';

import {
  isClosedEndpoint,
  PUBLIC_ENDPOINT_ALLOWLIST,
} from 'src/engine/avora/closed-auth/closed-endpoints';
import { ApplicationOAuthResolver } from 'src/engine/core-modules/application/application-oauth/application-oauth.resolver';
import { AuthResolver } from 'src/engine/core-modules/auth/auth.resolver';
import { GoogleAuthController } from 'src/engine/core-modules/auth/controllers/google-auth.controller';
import { FileController } from 'src/engine/core-modules/file/controllers/file.controller';
import { HealthController } from 'src/engine/core-modules/health/controllers/health.controller';
import { ImpersonationResolver } from 'src/engine/core-modules/impersonation/impersonation.resolver';
import { TwoFactorAuthenticationResolver } from 'src/engine/core-modules/two-factor-authentication/two-factor-authentication.resolver';
import { WorkspaceResolver } from 'src/engine/core-modules/workspace/workspace.resolver';
import { PublicEndpointGuard } from 'src/engine/guards/public-endpoint.guard';
import { FrontComponentResolver } from 'src/engine/metadata-modules/front-component/front-component.resolver';

const carriesPublicGuard = (target: object): boolean => {
  const guards: unknown = Reflect.getMetadata(GUARDS_METADATA, target);

  return Array.isArray(guards) && guards.includes(PublicEndpointGuard);
};

const SOURCE_ROOT = resolve(__dirname, '../../../..');

const listSourceFiles = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return entry.name === '__tests__' ? [] : listSourceFiles(path);
    }

    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')
      ? [path]
      : [];
  });

// Every file that marks a handler as tokenless. The guard refuses all of
// them except the allowlisted classes, but a new entry here (an upstream
// upgrade adding a public endpoint) must still be reviewed: this list is
// pinned so that the review cannot be skipped.
const PINNED_PUBLIC_ENDPOINT_FILES = [
  'engine/avora/booking-events/booking-events.controller.ts',
  'engine/avora/provisioning/avora-provisioning.controller.ts',
  'engine/avora/sales-decisions/sales-service.controller.ts',
  'engine/core-modules/application/application-marketplace/marketplace-public.resolver.ts',
  'engine/core-modules/application/application-oauth/controllers/oauth-discovery.controller.ts',
  'engine/core-modules/application/application-oauth/controllers/oauth-registration.controller.ts',
  'engine/core-modules/application/application-oauth/controllers/oauth-token.controller.ts',
  'engine/core-modules/application/application-registration/application-registration-claim.controller.ts',
  'engine/core-modules/application/application-registration/application-registration.resolver.ts',
  'engine/core-modules/application/connection-provider/connection-provider-oauth.controller.ts',
  'engine/core-modules/auth/auth.resolver.ts',
  'engine/core-modules/auth/controllers/google-apis-auth.controller.ts',
  'engine/core-modules/auth/controllers/google-auth.controller.ts',
  'engine/core-modules/auth/controllers/microsoft-apis-auth.controller.ts',
  'engine/core-modules/auth/controllers/microsoft-auth.controller.ts',
  'engine/core-modules/auth/controllers/oauth-propagator.controller.ts',
  'engine/core-modules/client-config/client-config.controller.ts',
  'engine/core-modules/email-verification/email-verification.resolver.ts',
  'engine/core-modules/event-logs/emit/event-log-emitter.resolver.ts',
  'engine/core-modules/file/controllers/file.controller.ts',
  'engine/core-modules/health/controllers/health.controller.ts',
  'engine/core-modules/open-api/open-api.controller.ts',
  'engine/core-modules/server-route-trigger/server-route-trigger.controller.ts',
  'engine/core-modules/two-factor-authentication/two-factor-authentication.resolver.ts',
  'engine/core-modules/well-known/controllers/well-known.controller.ts',
  'engine/core-modules/workflow/controllers/workflow-trigger.controller.ts',
  'engine/core-modules/workspace/workspace.resolver.ts',
  'engine/metadata-modules/route-trigger/route-trigger.controller.ts',
  'modules/connected-account-sync-webhooks/connected-account-sync-webhooks.controller.ts',
  'modules/emailing/controllers/unsubscribe.controller.ts',
  'modules/messaging-webhooks/messaging-webhooks.controller.ts',
];

describe('public endpoints', () => {
  it('pins every file that marks a handler as tokenless', () => {
    const marking = listSourceFiles(SOURCE_ROOT)
      .filter((path) => !path.endsWith('public-endpoint.guard.ts'))
      .filter((path) => /UseGuards\([^)]*PublicEndpointGuard/s.test(readFileSync(path, 'utf8')))
      .map((path) => relative(SOURCE_ROOT, path))
      .sort();

    expect(marking).toEqual([...PINNED_PUBLIC_ENDPOINT_FILES].sort());
  });

  it('serves these tokenless handlers only', () => {
    expect(
      [...PUBLIC_ENDPOINT_ALLOWLIST].map(([endpointClass, methods]) => [
        endpointClass.name,
        methods,
      ]),
    ).toEqual([
      ['HealthController', ['check']],
      ['FileController', ['getApplicationRegistrationAsset', 'getPublicAssets']],
      [
        'OpenApiController',
        ['generateOpenApiSchemaCore', 'generateOpenApiSchemaMetaData'],
      ],
      ['ServerRouteTriggerController', ['get', 'post']],
      ['RouteTriggerController', ['get', 'post', 'put', 'patch', 'delete']],
      [
        'AvoraProvisioningController',
        ['putTenant', 'suspendTenant', 'resumeTenant'],
      ],
      ['BookingEventsController', ['receive']],
      [
        'SalesServiceController',
        [
          'readState',
          'recordObservations',
          'setPromise',
          'assign',
          'decide',
          'recordOutcome',
        ],
      ],
    ]);
  });

  it('lists exactly the tokenless route handlers of each allowlisted class', () => {
    for (const [endpointClass, methods] of PUBLIC_ENDPOINT_ALLOWLIST) {
      const classIsPublic = carriesPublicGuard(endpointClass);
      const prototype = endpointClass.prototype as Record<string, unknown>;
      const publicHandlers = Object.getOwnPropertyNames(prototype)
        .filter((name) => name !== 'constructor')
        .filter((name) => {
          const handler = prototype[name];

          return (
            typeof handler === 'function' &&
            Reflect.getMetadata(METHOD_METADATA, handler as object) !==
              undefined &&
            (classIsPublic || carriesPublicGuard(handler))
          );
        });

      expect([endpointClass.name, publicHandlers.sort()]).toEqual([
        endpointClass.name,
        [...methods].sort(),
      ]);
    }
  });

  it('refuses a public handler of an allowlisted class that is not listed', () => {
    expect(
      isClosedEndpoint({
        endpointClass: FileController,
        method: 'someNewHandler',
        isPublic: true,
      }),
    ).toBe(true);
  });

  it.each([
    [GoogleAuthController, 'googleAuth', true],
    [AuthResolver, 'signUp', true],
    [AuthResolver, 'signIn', true],
    [AuthResolver, 'getLoginTokenFromCredentials', true],
    [AuthResolver, 'emailPasswordResetLink', true],
    [AuthResolver, 'checkUserExists', true],
    [WorkspaceResolver, 'getPublicWorkspaceDataByDomain', true],
    [HealthController, 'check', false],
  ])('a public %p.%s is closed: %s', (endpointClass, method, closed) => {
    expect(
      isClosedEndpoint({ endpointClass, method, isPublic: true }),
    ).toBe(closed);
  });

  it.each([
    [AuthResolver, 'signUpInNewWorkspace', true],
    [AuthResolver, 'renewToken', true],
    [AuthResolver, 'generatePlaygroundToken', true],
    [AuthResolver, 'authorizeApp', true],
    [AuthResolver, 'generateApiKeyToken', false],
    [TwoFactorAuthenticationResolver, 'initiateOTPProvisioning', true],
    [ImpersonationResolver, 'impersonate', true],
    [WorkspaceResolver, 'activateWorkspace', true],
    [WorkspaceResolver, 'deleteCurrentWorkspace', true],
    [WorkspaceResolver, 'updateWorkspace', false],
    [ApplicationOAuthResolver, 'generateApplicationToken', true],
    [ApplicationOAuthResolver, 'renewApplicationToken', true],
    [FrontComponentResolver, 'frontComponent', true],
    [FrontComponentResolver, 'frontComponents', false],
  ])('an authenticated %p.%s is closed: %s', (endpointClass, method, closed) => {
    expect(
      isClosedEndpoint({ endpointClass, method, isPublic: false }),
    ).toBe(closed);
  });
});
