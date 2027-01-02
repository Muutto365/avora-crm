import { Logger } from '@nestjs/common';

import { type Repository } from 'typeorm';

import { opportunityIdForLead } from 'src/engine/avora/booking-events/booking-event.util';
import {
  MESSAGE_ID,
  SHA256,
  SOURCE,
  TENANT,
} from 'src/engine/avora/commercial-state/__tests__/commercial-state-fixtures-for-spec';
import { type CommercialStateService } from 'src/engine/avora/commercial-state/commercial-state.service';
import { type CommercialStateSettings } from 'src/engine/avora/commercial-state/commercial-state.settings';
import { DISPATCH_POLICY_VERSION } from 'src/engine/avora/sales-decisions/dispatch-policy.util';
import { SalesServiceController } from 'src/engine/avora/sales-decisions/sales-service.controller';
import { parseSendingKinds, type SalesSettings } from 'src/engine/avora/sales-decisions/sales.settings';
import { type SalesStore } from 'src/engine/avora/sales-decisions/sales.store';
import { type WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';

const LEAD = `booking:${TENANT}:lead/moving/5e0d2c1b-3a49-4f68-8b7c-6d5e4f3a2b1c`;
const KEY = { workspaceId: 'workspace-a', opportunityId: opportunityIdForLead(LEAD) };
const SNAPSHOT = { version: 3, digest: 'digest' };
const LIVE = { stage: 'PRICE_SEEN' };
const AT = new Date('2026-12-31T10:00:00Z');

const DECISION = {
  id: 'decision-1',
  action: 'DEFER',
  reason: 'wait_until',
  templateVariant: null,
  notBefore: AT,
  policyVersion: DISPATCH_POLICY_VERSION,
  stateVersion: '3',
  digest: 'digest',
  expiresAt: AT,
};

const observations = (...entries: Record<string, unknown>[]) => ({
  lead_ref: LEAD,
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
const assignment = {
  lead_ref: LEAD,
  experiment: 'scout_question',
  occurred_at: '2026-12-31T10:00:00Z',
  idempotency_key: 'assign-1',
};
const decision = {
  lead_ref: LEAD,
  kind: 'scout_sms',
  idempotency_key: 'decide-1',
  policy_version: DISPATCH_POLICY_VERSION,
  occurred_at: '2026-12-31T10:00:00Z',
  expires_at: '2099-01-01T10:00:00Z',
};
const outcome = { status: 'sent', message_ref: SOURCE, occurred_at: '2026-12-31T10:00:00Z' };

const setUp = ({
  isEnabled = true,
  workspace = { id: 'workspace-a' },
}: { isEnabled?: boolean; workspace?: { id: string } | null } = {}) => {
  const service = {
    snapshotOfLead: jest.fn().mockResolvedValue(SNAPSHOT),
    recordOfLead: jest.fn().mockResolvedValue([{ id: 'change-1', status: 'recorded' }]),
    isErased: jest.fn().mockResolvedValue(false),
    writeToLead: jest.fn((_: unknown, write: (live: unknown) => unknown) => write(LIVE)),
  };
  const store = {
    assign: jest.fn().mockResolvedValue('not_enrolling'),
    decide: jest.fn().mockResolvedValue(DECISION),
    recordOutcome: jest.fn().mockResolvedValue('recorded'),
  };
  // Each list holds one client, and the token is its name.
  const only = (client: string) => ({
    verify: jest.fn(async (token: string) =>
      token === client
        ? { ok: true, service: { client, tenantId: TENANT } }
        : { ok: false, reason: token === 'forged' ? 'JsonWebTokenError' : 'client not allowed' },
    ),
  });
  const controller = new SalesServiceController(
    { findOne: jest.fn().mockResolvedValue(workspace) } as unknown as Repository<WorkspaceEntity>,
    service as unknown as CommercialStateService,
    store as unknown as SalesStore,
    {
      isEnabledFor: (tenantId: string) => isEnabled && tenantId === TENANT,
      readers: only('reader'),
      writers: only('observer'),
    } as unknown as CommercialStateSettings,
    {
      assignmentClients: only('assigner'),
      decisionClients: only('sender'),
      outcomeClients: only('reporter'),
      promiseClients: only('planner'),
      isSendingEnabled: () => false,
    } as unknown as SalesSettings,
  );

  return { controller, service, store };
};

const callAll = (controller: SalesServiceController, token: string | undefined) => {
  const authorization = token === undefined ? undefined : `Bearer ${token}`;

  return {
    reader: () => controller.readState(authorization, LEAD),
    observer: () => controller.recordObservations(authorization, observations(price)),
    planner: () =>
      controller.setPromise(authorization, {
        lead_ref: LEAD,
        idempotency_key: MESSAGE_ID,
        occurred_at: '2026-12-31T10:00:00Z',
        task_ref: null,
      }),
    assigner: () => controller.assign(authorization, assignment),
    sender: () => controller.decide(authorization, decision),
    reporter: () => controller.recordOutcome(authorization, MESSAGE_ID, outcome),
  };
};

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  jest.spyOn(Logger.prototype, 'error').mockImplementation();
});

describe('SalesServiceController', () => {
  it('has a client list of its own for every route', async () => {
    const { controller } = setUp();
    const clients = ['reader', 'observer', 'planner', 'assigner', 'sender', 'reporter'] as const;

    for (const client of clients) {
      for (const [allowed, call] of Object.entries(callAll(controller, client))) {
        if (allowed === client) {
          await expect(call()).resolves.toBeDefined();
        } else {
          await expect(call()).rejects.toMatchObject({ status: 403 });
        }
      }
    }

    for (const token of [undefined, 'forged']) {
      for (const call of Object.values(callAll(controller, token))) {
        await expect(call()).rejects.toMatchObject({ status: 401 });
      }
    }
  });

  it('answers 404 on every route while off and without a workspace', async () => {
    for (const [options, message] of [
      [{ isEnabled: false }, 'not_enabled'],
      [{ workspace: null }, 'not_provisioned'],
    ] as const) {
      const { controller } = setUp(options);

      for (const client of ['reader', 'observer', 'assigner', 'sender', 'reporter'] as const) {
        await expect(callAll(controller, client)[client]()).rejects.toMatchObject({
          status: 404,
          message,
        });
      }
    }
  });

  it('finds the sale from its lead, and no lead of another tenant', async () => {
    const { controller, service } = setUp();

    await expect(controller.readState('Bearer reader', LEAD)).resolves.toBe(SNAPSHOT);
    expect(service.snapshotOfLead).toHaveBeenCalledWith(TENANT, KEY);

    for (const lead of [
      undefined,
      'lead 1',
      LEAD.replace('1d2c', '2d2c'),
      `crm:${TENANT}:opportunity/${KEY.opportunityId}`,
    ]) {
      await expect(controller.readState('Bearer reader', lead)).rejects.toMatchObject({
        status: 400,
        message: 'invalid_input: lead_ref',
      });
    }
  });

  it('answers each observation in its place, and the state after them', async () => {
    const { controller, service } = setUp();

    service.recordOfLead.mockResolvedValue([
      { id: 'change-1', status: 'recorded' },
      { id: null, status: 'conflict' },
    ]);
    await expect(
      controller.recordObservations(
        'Bearer observer',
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
    expect(service.recordOfLead).toHaveBeenCalledWith(KEY, expect.any(Array));
  });

  it('records nothing of a request that is wrong in one place', async () => {
    const { controller, service } = setUp();

    await expect(
      controller.recordObservations(
        'Bearer observer',
        observations(price, { ...price, phrase: 'x' }),
      ),
    ).rejects.toMatchObject({
      status: 400,
      message: 'invalid_input: observation has a key that is not known',
    });
    expect(service.recordOfLead).not.toHaveBeenCalled();
  });

  it.each(['not_enrolling', 'already_contacted', 'control_elsewhere'])(
    'says why a sale is in no group: %s',
    async (reason) => {
      const { controller, store } = setUp();

      store.assign.mockResolvedValue(reason);
      await expect(controller.assign('Bearer assigner', assignment)).resolves.toMatchObject({
        assignment_id: null,
        experiment: 'scout_question',
        arm: null,
        reason,
      });
    },
  );

  it('draws no group and approves no message for a sale that was erased', async () => {
    const { controller, service, store } = setUp();

    service.isErased.mockResolvedValue(true);
    await expect(controller.assign('Bearer assigner', assignment)).resolves.toMatchObject({
      assignment_id: null,
      reason: 'erased',
    });

    const answer = await controller.decide('Bearer sender', decision);

    expect(answer).toMatchObject({
      action: 'SUPPRESS',
      reason: 'erased',
      template_variant: null,
      not_before: null,
      state_version: 0,
      digest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect((await controller.decide('Bearer sender', decision)).decision_id).toBe(
      answer.decision_id,
    );
    expect(store.assign).not.toHaveBeenCalled();
    expect(store.decide).not.toHaveBeenCalled();
  });

  it('takes only a message for what was sent', async () => {
    const { controller, store } = setUp();

    await expect(
      controller.recordOutcome('Bearer reporter', MESSAGE_ID, {
        ...outcome,
        message_ref: outcome.message_ref.replace(':message/', ':call/'),
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(store.recordOutcome).not.toHaveBeenCalled();
  });

  it('hands a decision the live record and the sender’s name', async () => {
    const { controller, store } = setUp();

    await expect(controller.decide('Bearer sender', decision)).resolves.toEqual({
      decision_id: 'decision-1',
      action: 'DEFER',
      reason: 'wait_until',
      template_variant: null,
      not_before: '2026-12-31T10:00:00.000Z',
      policy_version: DISPATCH_POLICY_VERSION,
      state_version: 3,
      digest: 'digest',
      expires_at: '2026-12-31T10:00:00.000Z',
    });
    expect(store.decide).toHaveBeenCalledWith(KEY, expect.objectContaining({ kind: 'scout_sms' }), {
      tenantId: TENANT,
      actor: 'system:keycloak/sender',
      live: LIVE,
      isSendingEnabled: false,
    });
  });

  it('decides by no policy it does not know', async () => {
    const { controller, store } = setUp();

    await expect(
      controller.decide('Bearer sender', { ...decision, policy_version: 'sales-dispatch.v9' }),
    ).rejects.toMatchObject({ status: 422, message: 'unknown_policy_version' });
    expect(store.decide).not.toHaveBeenCalled();
  });

  it('answers 503 when it cannot tell, never a decision', async () => {
    const { controller, store } = setUp();

    store.decide.mockRejectedValue(new Error('down'));
    await expect(controller.decide('Bearer sender', decision)).rejects.toMatchObject({
      status: 503,
    });
  });
});

describe('parseSendingKinds', () => {
  it('sends nothing unless a tenant and a channel are named', () => {
    expect(parseSendingKinds({}).size).toBe(0);
    expect([...parseSendingKinds({ AVORA_SALES_SENDING: `${TENANT}/scout_sms` })]).toEqual([
      `${TENANT}/scout_sms`,
    ]);

    for (const value of [TENANT, `${TENANT}/all`, `${TENANT}/scout_sms/x`, 'true']) {
      expect(() => parseSendingKinds({ AVORA_SALES_SENDING: value })).toThrow(
        'AVORA_SALES_SENDING',
      );
    }
  });
});
