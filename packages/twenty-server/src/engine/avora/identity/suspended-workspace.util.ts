import { WorkspaceActivationStatus } from 'twenty-shared/workspace';

import {
  AuthException,
  AuthExceptionCode,
} from 'src/engine/core-modules/auth/auth.exception';

// Upstream lets a suspended workspace's API keys and application tokens
// through, so that its people can reach billing. Here suspension is the
// tenant lifecycle's and refuses everyone: people are refused at sign-in
// (OidcPersonResolverService), every other token here.
export const assertWorkspaceNotSuspended = (
  workspace: { activationStatus: WorkspaceActivationStatus } | undefined,
): void => {
  if (workspace?.activationStatus === WorkspaceActivationStatus.SUSPENDED) {
    throw new AuthException(
      'Tenant is suspended',
      AuthExceptionCode.FORBIDDEN_EXCEPTION,
    );
  }
};
