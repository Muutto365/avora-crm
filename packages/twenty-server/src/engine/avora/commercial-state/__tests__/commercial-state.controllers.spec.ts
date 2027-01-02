import { type ExecutionContext, Logger } from '@nestjs/common';

import { type Repository } from 'typeorm';

import {
  MESSAGE_ID,
  SHA256,
  SOURCE,
  TENANT,
} from 'src/engine/avora/commercial-state/__tests__/commercial-state-fixtures-for-spec';
import { CommercialStatePersonController } from 'src/engine/avora/commercial-state/commercial-state-person.controller';
import { CommercialStateServiceController } from 'src/engine/avora/commercial-state/commercial-state-service.controller';
import {
  type CommercialStateService,
  OpportunityNotFoundError,
} from 'src/engine/avora/commercial-state/commercial-state.service';
import {
  type CommercialStateSettings,
  parseCommercialStateTenants,
} from 'src/engine/avora/commercial-state/commercial-state.settings';
import { VersionConflictError } from 'src/engine/avora/commercial-state/commercial-state.store';
import {
  CrmPersonGuard,
  type CrmPersonRequest,
} from 'src/engine/avora/commercial-state/crm-person.guard';
import { type AvoraIdentityBindingEntity } from 'src/engine/avora/identity/avora-identity-binding.entity';
import { AuthException, AuthExceptionCode } from 'src/engine/core-modules/auth/auth.exception';
import { type AccessTokenService } from 'src/engine/core-modules/auth/token/services/access-token.service';
import { type WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';

const OPPORTUNITY_ID = '22222222-2222-4222-8222-222222222222';
const KEY = { workspaceId: 'workspace-a', opportunityId: OPPORTUNITY_ID };
const SNAPSHOT = { version: 3, digest: 'digest' };
const CLAIMED_AT = new Date('2027-01-02T10:00:00Z');

const setUp = ({
  isEnabled = true,
  workspace = { id: 'workspace-a' },
  permissions = {},
}: {
  isEnabled?: boolean;
  workspace?: { id: string } | null;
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
  const verifierFor = (client: string) => ({
    verify: jest.fn(async (token: string) =>
      token === client
        ? { ok: true, service: { client, tenantId: TENANT } }
        : { ok: false, reason: token === 'forged' ? 'JsonWebTokenError' : 'client not allowed' },
    ),
  });
  const settings = {
    isEnabledFor: (tenantId: string) => isEnabled && tenantId === TENANT,
    readers: verifierFor('router'),
    writers: verifierFor('extractor'),
  } as unknown as CommercialStateSettings;
  const findOne = jest.fn().mockResolvedValue(workspace);

  return {
    service,
    findOne,
    forServices: new CommercialStateServiceController(
      { findOne } as unknown as Repository<WorkspaceEntity>,
      service as unknown as CommercialStateService,
      settings,
    ),
    forPeople: new CommercialStatePersonController(
      service as unknown as CommercialStateService,
      settings,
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

const observations = (...entries: Record<string, unknown>[]) => ({
  schema_version: 1,
  revision: 'r1',
  occurred_at: '2026-12-31T10:00:00Z',
  observations: entries,
});

const price = {
  observation_id: MESSAGE_ID,
  tool: 'record_objection',
  params: { category: 'price' },
  source_ref: SOURCE,
  source_sha256: SHA256,
  start: 0,
  end: 5,
};

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  jest.spyOn(Logger.prototype, 'error').mockImplementation();
});

describe('CommercialStateServiceController', () => {
  it('answers the snapshot of the token’s own tenant', async () => {
    const { forServices, findOne, service } = setUp();

    await expect(forServices.readState(OPPORTUNITY_ID, 'Bearer router')).resolves.toBe(SNAPSHOT);
    expect(findOne).toHaveBeenCalledWith({
      where: expect.objectContaining({ tenantId: TENANT }),
    });
    expect(service.snapshot).toHaveBeenCalledWith(TENANT, KEY);
  });

  it('keeps readers and writers apart, and refuses everybody else', async () => {
    const { forServices, service } = setUp();

    for (const [authorization, status] of [
      [undefined, 401],
      ['Basic router', 401],
      ['Bearer ', 401],
      ['Bearer forged', 401],
      ['Bearer extractor', 403],
    ] as const) {
      await expect(forServices.readState(OPPORTUNITY_ID, authorization)).rejects.toMatchObject({
        status,
      });
    }

    await expect(
      forServices.recordObservations(OPPORTUNITY_ID, 'Bearer router', observations(price)),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      forServices.setPromise(OPPORTUNITY_ID, 'Bearer router', {}),
    ).rejects.toMatchObject({ status: 403 });
    expect(service.snapshot).not.toHaveBeenCalled();
    expect(service.record).not.toHaveBeenCalled();
  });

  it('answers 404 while off, without a workspace and for an unknown opportunity', async () => {
    await expect(
      setUp({ isEnabled: false }).forServices.readState(OPPORTUNITY_ID, 'Bearer router'),
    ).rejects.toMatchObject({ status: 404, message: 'not_enabled' });
    await expect(
      setUp({ workspace: null }).forServices.readState(OPPORTUNITY_ID, 'Bearer router'),
    ).rejects.toMatchObject({ status: 404, message: 'not_provisioned' });

    const { forServices, service } = setUp();

    service.snapshot.mockRejectedValue(new OpportunityNotFoundError());
    await expect(forServices.readState(OPPORTUNITY_ID, 'Bearer router')).rejects.toMatchObject({
      status: 404,
      message: 'opportunity_not_found',
    });
    await expect(forServices.readState('1', 'Bearer router')).rejects.toMatchObject({
      status: 400,
    });
  });

  it('answers 503 when it cannot tell, never a state', async () => {
    const { forServices, service } = setUp();

    service.snapshot.mockRejectedValue(new Error('down'));
    await expect(forServices.readState(OPPORTUNITY_ID, 'Bearer router')).rejects.toMatchObject({
      status: 503,
    });
  });

  it('answers each observation in its place, and the state after them', async () => {
    const { forServices, service } = setUp();

    service.record.mockResolvedValue([
      { id: 'change-1', status: 'recorded' },
      { id: null, status: 'conflict' },
    ]);
    await expect(
      forServices.recordObservations(
        OPPORTUNITY_ID,
        'Bearer extractor',
        observations(price, { tool: 'abstain' }, { ...price, observation_id: null, start: 1 }),
      ),
    ).resolves.toEqual({
      results: [
        { observation_id: MESSAGE_ID, id: 'change-1', status: 'recorded' },
        { observation_id: null, id: null, status: 'abstained' },
        { observation_id: null, id: null, status: 'conflict' },
      ],
      state: SNAPSHOT,
    });
    expect(service.record.mock.calls[0][0]).toEqual(KEY);
    expect(service.record.mock.calls[0][1]).toHaveLength(2);
  });

  it('records nothing of a request that is wrong in one place', async () => {
    const { forServices, service } = setUp();

    await expect(
      forServices.recordObservations(
        OPPORTUNITY_ID,
        'Bearer extractor',
        observations(price, { ...price, phrase: 'x' }),
      ),
    ).rejects.toMatchObject({
      status: 400,
      message: 'invalid_input: observation has a key that is not known',
    });
    expect(service.record).not.toHaveBeenCalled();
  });
});

describe('CommercialStatePersonController', () => {
  it('answers the winner of a claim the state, and a loser 409 with the holder', async () => {
    const { forPeople, service } = setUp();

    service.claim.mockResolvedValue({
      isHeldByCaller: true,
      claim: { subject: 'person-1', claimedAt: CLAIMED_AT },
    });
    await expect(forPeople.claim(OPPORTUNITY_ID, person)).resolves.toEqual({ state: SNAPSHOT });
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
    service.claim.mockResolvedValue({ isHeldByCaller: true });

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

describe('parseCommercialStateTenants', () => {
  it('is off without a tenant, and stops the server at one that is none', () => {
    expect(parseCommercialStateTenants({}).size).toBe(0);
    expect([
      ...parseCommercialStateTenants({ AVORA_COMMERCIAL_STATE_TENANTS: ` ${TENANT}, ` }),
    ]).toEqual([TENANT]);
    expect(() =>
      parseCommercialStateTenants({ AVORA_COMMERCIAL_STATE_TENANTS: 'all' }),
    ).toThrow('AVORA_COMMERCIAL_STATE_TENANTS');
  });
});
