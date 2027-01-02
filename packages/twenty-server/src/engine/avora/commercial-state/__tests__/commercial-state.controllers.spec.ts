import { type ExecutionContext, Logger } from '@nestjs/common';

import { type Repository } from 'typeorm';

import {
  MESSAGE_ID,
  TENANT,
} from 'src/engine/avora/commercial-state/__tests__/commercial-state-fixtures-for-spec';
import { CommercialStatePersonController } from 'src/engine/avora/commercial-state/commercial-state-person.controller';
import { type CommercialStateService } from 'src/engine/avora/commercial-state/commercial-state.service';
import { type CommercialStateSettings } from 'src/engine/avora/commercial-state/commercial-state.settings';
import { VersionConflictError } from 'src/engine/avora/commercial-state/commercial-state.store';
import {
  CrmPersonGuard,
  type CrmPersonRequest,
} from 'src/engine/avora/commercial-state/crm-person.guard';
import { type AvoraIdentityBindingEntity } from 'src/engine/avora/identity/avora-identity-binding.entity';
import { type SalesStore } from 'src/engine/avora/sales-decisions/sales.store';
import { AuthException, AuthExceptionCode } from 'src/engine/core-modules/auth/auth.exception';
import { type AccessTokenService } from 'src/engine/core-modules/auth/token/services/access-token.service';
import { type WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';

const OPPORTUNITY_ID = '22222222-2222-4222-8222-222222222222';
const KEY = { workspaceId: 'workspace-a', opportunityId: OPPORTUNITY_ID };
const SNAPSHOT = { version: 3, digest: 'digest' };
const CLAIMED_AT = new Date('2027-01-02T10:00:00Z');

const setUp = ({
  isEnabled = true,
  permissions = {},
}: {
  isEnabled?: boolean;
  permissions?: { canRead?: boolean; canUpdate?: boolean; canReadPeople?: boolean };
} = {}) => {
  const service = {
    snapshot: jest.fn().mockResolvedValue(SNAPSHOT),
    snapshotWithHistory: jest.fn(),
    record: jest.fn().mockResolvedValue([{ id: 'change-1', status: 'recorded' }]),
    correct: jest.fn().mockResolvedValue({ id: 'change-1', status: 'recorded' }),
    claim: jest.fn(),
    release: jest.fn().mockResolvedValue({ isReleased: true }),
    opportunityPermissions: jest.fn().mockResolvedValue({
      canRead: true,
      canUpdate: true,
      canReadPeople: true,
      ...permissions,
    }),
  };
  const settings = {
    isEnabledFor: (tenantId: string) => isEnabled && tenantId === TENANT,
  } as unknown as CommercialStateSettings;

  return {
    service,
    forPeople: new CommercialStatePersonController(
      service as unknown as CommercialStateService,
      settings,
      { log: jest.fn().mockResolvedValue({ assignments: [], decisions: [] }) } as unknown as SalesStore,
    ),
  };
};

const person = {
  crmPerson: {
    workspaceId: 'workspace-a',
    tenantId: TENANT,
    userWorkspaceId: 'user-workspace-1',
    subject: 'person-1',
  },
} as CrmPersonRequest;

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  jest.spyOn(Logger.prototype, 'error').mockImplementation();
});

describe('CommercialStatePersonController', () => {
  it('answers the winner of a claim the state, and a loser 409 with the holder', async () => {
    const { forPeople, service } = setUp();

    service.claim.mockResolvedValue({
      isHeldByCaller: true,
      claim: { subject: 'person-1', claimedAt: CLAIMED_AT },
      messagesInFlight: [{ decisionId: 'decision-1', kind: 'scout_sms', expiresAt: CLAIMED_AT }],
    });
    await expect(forPeople.claim(OPPORTUNITY_ID, person)).resolves.toEqual({
      state: SNAPSHOT,
      messages_in_flight: [
        {
          decision_id: 'decision-1',
          kind: 'scout_sms',
          expires_at: '2027-01-02T10:00:00.000Z',
        },
      ],
    });
    expect(service.claim).toHaveBeenCalledWith(KEY, 'person-1');

    service.claim.mockResolvedValue({
      isHeldByCaller: false,
      claim: { subject: 'person-2', claimedAt: CLAIMED_AT },
    });
    await expect(forPeople.claim(OPPORTUNITY_ID, person)).rejects.toMatchObject({
      status: 409,
      response: {
        message: 'claimed_by_other',
        holder: { subject: 'person-2', claimed_at: '2027-01-02T10:00:00.000Z' },
      },
    });
  });

  it('releases the caller’s own claim, or the named holder’s', async () => {
    const { forPeople, service } = setUp();

    await forPeople.release(OPPORTUNITY_ID, person, undefined);
    await forPeople.release(OPPORTUNITY_ID, person, { held_by: 'person-2' });
    expect(service.release.mock.calls.map(([, parties]) => parties)).toEqual([
      { subject: 'person-1', heldBy: 'person-1' },
      { subject: 'person-1', heldBy: 'person-2' },
    ]);
  });

  it('answers a correction of an older state 409 with the version now', async () => {
    const { forPeople, service } = setUp();

    service.correct.mockRejectedValue(new VersionConflictError(5));
    await expect(
      forPeople.correct(OPPORTUNITY_ID, person, {
        idempotency_key: MESSAGE_ID,
        expected_version: 3,
        set: { axis: 'intent', value: 'undecided' },
      }),
    ).rejects.toMatchObject({
      status: 409,
      response: { message: 'version_conflict', version: 5 },
    });
  });

  it('asks the person’s role: reading is not changing', async () => {
    const reader = setUp({ permissions: { canRead: true, canUpdate: false } });

    await expect(reader.forPeople.claim(OPPORTUNITY_ID, person)).rejects.toMatchObject({
      status: 403,
    });
    await expect(reader.forPeople.release(OPPORTUNITY_ID, person, {})).rejects.toMatchObject({
      status: 403,
    });
    await expect(reader.forPeople.correct(OPPORTUNITY_ID, person, {})).rejects.toMatchObject({
      status: 403,
    });
    expect(reader.service.claim).not.toHaveBeenCalled();

    const nobody = setUp({ permissions: { canRead: false, canUpdate: false } });

    await expect(nobody.forPeople.readHistory(OPPORTUNITY_ID, person)).rejects.toMatchObject({
      status: 403,
    });
  });

  it('keeps the contact’s mark from somebody who may not read people', async () => {
    const snapshot = { version: 3, do_not_contact: true, digest: 'digest', evidence_refs: [] };
    const { forPeople, service } = setUp({ permissions: { canReadPeople: false } });

    service.snapshot.mockResolvedValue(snapshot);
    service.snapshotWithHistory.mockResolvedValue({ snapshot, changes: [] });
    service.claim.mockResolvedValue({ isHeldByCaller: true, messagesInFlight: [] });

    for (const { state } of [
      await forPeople.readHistory(OPPORTUNITY_ID, person),
      await forPeople.claim(OPPORTUNITY_ID, person),
      await forPeople.release(OPPORTUNITY_ID, person, {}),
    ]) {
      expect(state).toMatchObject({ version: 3, do_not_contact: null });
      // It covers the mark, and would give it away.
      expect(state.digest).not.toBe('digest');
    }
  });

  it('answers 404 while off, and 401 without a verified person', async () => {
    await expect(
      setUp({ isEnabled: false }).forPeople.claim(OPPORTUNITY_ID, person),
    ).rejects.toMatchObject({ status: 404, message: 'not_enabled' });
    await expect(
      setUp().forPeople.claim(OPPORTUNITY_ID, {} as CrmPersonRequest),
    ).rejects.toMatchObject({ status: 401 });
  });
});

describe('CrmPersonGuard', () => {
  const activate = async (authenticated: unknown, subject: string | null = 'person-1') => {
    const request = {} as CrmPersonRequest;
    const validateTokenByRequest =
      authenticated instanceof Error
        ? jest.fn().mockRejectedValue(authenticated)
        : jest.fn().mockResolvedValue(authenticated);
    const findOne = jest.fn().mockResolvedValue(subject === null ? null : { subject });
    const guard = new CrmPersonGuard(
      { validateTokenByRequest } as unknown as AccessTokenService,
      { findOne } as unknown as Repository<AvoraIdentityBindingEntity>,
      {
        findOne: jest.fn().mockResolvedValue({ id: 'workspace-a', tenantId: TENANT }),
      } as unknown as Repository<WorkspaceEntity>,
    );

    await guard.canActivate({
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext);

    return request.crmPerson;
  };
  const signedIn = {
    user: { id: 'user-1' },
    userWorkspaceId: 'user-workspace-1',
    workspace: { id: 'workspace-a' },
  };

  it('knows a signed-in person by their subject at the identity provider', async () => {
    await expect(activate(signedIn)).resolves.toEqual(person.crmPerson);
  });

  it('refuses an API key, and a user the identity provider did not name', async () => {
    await expect(
      activate({ apiKey: { id: 'key-1' }, workspace: signedIn.workspace }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(activate(signedIn, null)).rejects.toMatchObject({ status: 403 });
  });

  it('tells a bad token from a forbidden person and from an outage', async () => {
    await expect(
      activate(new AuthException('x', AuthExceptionCode.UNAUTHENTICATED)),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      activate(new AuthException('x', AuthExceptionCode.FORBIDDEN_EXCEPTION)),
    ).rejects.toMatchObject({ status: 403 });
    await expect(activate(new Error('down'))).rejects.toMatchObject({ status: 503 });
  });
});
