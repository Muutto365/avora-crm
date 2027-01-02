import { BookingEventsController } from 'src/engine/avora/booking-events/booking-events.controller';
import { AvoraProvisioningController } from 'src/engine/avora/provisioning/avora-provisioning.controller';
import { SalesServiceController } from 'src/engine/avora/sales-decisions/sales-service.controller';
import { ApplicationOAuthResolver } from 'src/engine/core-modules/application/application-oauth/application-oauth.resolver';
import { AuthResolver } from 'src/engine/core-modules/auth/auth.resolver';
import { FileController } from 'src/engine/core-modules/file/controllers/file.controller';
import { HealthController } from 'src/engine/core-modules/health/controllers/health.controller';
import { ImpersonationResolver } from 'src/engine/core-modules/impersonation/impersonation.resolver';
import { OpenApiController } from 'src/engine/core-modules/open-api/open-api.controller';
import { ServerRouteTriggerController } from 'src/engine/core-modules/server-route-trigger/server-route-trigger.controller';
import { TwoFactorAuthenticationResolver } from 'src/engine/core-modules/two-factor-authentication/two-factor-authentication.resolver';
import { WorkspaceResolver } from 'src/engine/core-modules/workspace/workspace.resolver';
import { FrontComponentResolver } from 'src/engine/metadata-modules/front-component/front-component.resolver';
import { RouteTriggerController } from 'src/engine/metadata-modules/route-trigger/route-trigger.controller';

type EndpointClass = abstract new (...args: never[]) => unknown;

// The only tokenless (PublicEndpointGuard) handlers served, by class and
// method. Every other public handler is refused, including any that a
// future upstream release adds, even to a class listed here, until it is
// reviewed and listed.
export const PUBLIC_ENDPOINT_ALLOWLIST: ReadonlyMap<
  EndpointClass,
  ReadonlyArray<string>
> = new Map<EndpointClass, ReadonlyArray<string>>([
  // Liveness and readiness.
  [HealthController, ['check']],
  // Installed apps' public assets; signed file URLs use their own guard.
  [FileController, ['getApplicationRegistrationAsset', 'getPublicAssets']],
  // The API description; with a token it describes that workspace only.
  [OpenApiController, ['generateOpenApiSchemaCore', 'generateOpenApiSchemaMetaData']],
  // HTTP routes of installed apps' logic functions, which decide per
  // route whether a token is required.
  [ServerRouteTriggerController, ['get', 'post']],
  [RouteTriggerController, ['get', 'post', 'put', 'patch', 'delete']],
  // Tenant provisioning, behind its own service token.
  [
    AvoraProvisioningController,
    ['putTenant', 'suspendTenant', 'resumeTenant'],
  ],
  // Booking events from listed services, each behind its own service
  // account token.
  [BookingEventsController, ['receive']],
  // The state of a sale and the decisions on it, for listed services, each behind
  // its own service account token.
  [
    SalesServiceController,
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

// Sign-in is the identity provider's. Of upstream's sign-in, sign-up,
// password, login-token and token-renewal operations, only issuing a
// token for an existing API key stays.
const AUTH_RESOLVER_KEPT = new Set(['generateApiKeyToken']);

// Operations refused even for an authenticated caller.
const CLOSED_OPERATIONS = new Map<EndpointClass, (method: string) => boolean>([
  [AuthResolver, (method) => !AUTH_RESOLVER_KEPT.has(method)],
  // Two-factor authentication is the identity provider's.
  [TwoFactorAuthenticationResolver, () => true],
  // No one acts as another person.
  [ImpersonationResolver, () => true],
  // These mint application tokens that carry the caller's identity, with a
  // refresh token that renews itself: access that would outlive the
  // person's access at the identity provider. Installed apps' logic
  // functions still get their short-lived tokens from the server itself.
  [ApplicationOAuthResolver, () => true],
  [FrontComponentResolver, (method) => method === 'frontComponent'],
  // Workspaces are created, activated and deleted by provisioning only.
  [
    WorkspaceResolver,
    (method) =>
      method === 'activateWorkspace' || method === 'deleteCurrentWorkspace',
  ],
]);

export const isClosedEndpoint = ({
  endpointClass,
  method,
  isPublic,
}: {
  endpointClass: EndpointClass;
  method: string;
  isPublic: boolean;
}): boolean => {
  const isClosedOperation = CLOSED_OPERATIONS.get(endpointClass)?.(method);

  if (isClosedOperation === true) {
    return true;
  }

  return (
    isPublic &&
    !(PUBLIC_ENDPOINT_ALLOWLIST.get(endpointClass)?.includes(method) ?? false)
  );
};
