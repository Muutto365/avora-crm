import { WorkspaceActivationStatus } from 'twenty-shared/workspace';

import { OidcPersonResolverService } from 'src/engine/avora/identity/oidc-person-resolver.service';
import { type VerifiedOidcPerson } from 'src/engine/avora/identity/oidc-token-verifier';
import { assertWorkspaceNotSuspended } from 'src/engine/avora/identity/suspended-workspace.util';
import {
  AuthException,
  AuthExceptionCode,
} from 'src/engine/core-modules/auth/auth.exception';
import { getAuthExceptionRestStatus } from 'src/engine/core-modules/auth/utils/get-auth-exception-rest-status.util';

const TENANT_ID = 'a1b2c3d4-0000-4000-8000-00000000000a';

const person: VerifiedOidcPerson = {
  issuer: 'https://id.example.test/organizations',
  subject: 'person-1',
  tenantId: TENANT_ID,
  role: 'admin',
  firstName: 'Ada',
  lastName: 'Lovelace',
  email: 'ada@example.test',
};

const resolverFor = (
  workspace: { id: string; activationStatus: WorkspaceActivationStatus } | null,
) => {
  const untouched = () => {
    throw new Error('a refused sign-in must write nothing');
  };
  const refuseAll = new Proxy({}, { get: () => untouched });

  return new OidcPersonResolverService(
    refuseAll as never,
    refuseAll as never,
    refuseAll as never,
    { findOne: jest.fn().mockResolvedValue(workspace) } as never,
    refuseAll as never,
    refuseAll as never,
    refuseAll as never,
    refuseAll as never,
    refuseAll as never,
  );
};

describe('a suspended workspace', () => {
  it('refuses a person\'s sign-in with 403, before anything is written', async () => {
    const resolver = resolverFor({
      id: 'workspace-1',
      activationStatus: WorkspaceActivationStatus.SUSPENDED,
    });

    const refusal = await resolver.resolve(person).catch((error) => error);

    expect(refusal).toBeInstanceOf(AuthException);
    expect(refusal.code).toBe(AuthExceptionCode.FORBIDDEN_EXCEPTION);
    expect(refusal.message).toBe('Tenant is suspended');
    expect(getAuthExceptionRestStatus(refusal)).toBe(403);
  });

  it('refuses every other token (API keys, application tokens) with 403', () => {
    let refusal: unknown;

    try {
      assertWorkspaceNotSuspended({
        activationStatus: WorkspaceActivationStatus.SUSPENDED,
      });
    } catch (error) {
      refusal = error;
    }

    expect(refusal).toBeInstanceOf(AuthException);
    expect((refusal as AuthException).code).toBe(
      AuthExceptionCode.FORBIDDEN_EXCEPTION,
    );
    expect(getAuthExceptionRestStatus(refusal as AuthException)).toBe(403);
  });

  it.each([
    WorkspaceActivationStatus.ACTIVE,
    WorkspaceActivationStatus.PENDING_CREATION,
    WorkspaceActivationStatus.ONGOING_CREATION,
  ])('does not apply to a %s workspace', (activationStatus) => {
    expect(() =>
      assertWorkspaceNotSuspended({ activationStatus }),
    ).not.toThrow();
  });

  it('does not apply to a token without a workspace', () => {
    expect(() => assertWorkspaceNotSuspended(undefined)).not.toThrow();
  });
});
