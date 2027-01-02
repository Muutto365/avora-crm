import { type AvoraOpportunityCommercialChangeEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-change.entity';
import { observationKey } from 'src/engine/avora/commercial-state/commercial-state-request.util';
import {
  type ChangeKind,
  type CommercialChange,
  type ObservationTool,
  withoutSource,
} from 'src/engine/avora/commercial-state/commercial-state.types';

export const TENANT = '1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
export const MESSAGE_ID = '0193a5b2-7c41-7d10-8e2f-4a5b6c7d8e9f';
export const SOURCE = `kyyhky:${TENANT}:message/${MESSAGE_ID}`;
export const SHA256 = 'a'.repeat(64);

export const at = (time: string): Date => new Date(`2026-11-04T${time}:00Z`);

// One observation as the parser hands it on. The source is its time of day, so
// two of them are two messages.
export const observed = (
  tool: ObservationTool,
  code: string | null,
  time: string,
  overrides: Partial<CommercialChange> = {},
): CommercialChange => {
  const sourceRef = `kyyhky:${TENANT}:message/0193a5b2-7c41-7d10-8e2f-00000000${time.replace(':', '')}`;

  return {
    idempotencyKey: observationKey([sourceRef, 'r1', tool, 0, 5]),
    kind: tool,
    code,
    until: null,
    untilReason: null,
    taskRef: null,
    actor: 'system:keycloak/extractor',
    occurredAt: at(time),
    sourceRef,
    sourceTurn: null,
    spanStart: 0,
    spanEnd: 5,
    revision: 'r1',
    supersedesId: null,
    ...overrides,
  };
};

export const decided = (
  kind: ChangeKind,
  code: string | null,
  time: string,
  overrides: Partial<CommercialChange> = {},
): CommercialChange => ({
  ...withoutSource,
  idempotencyKey: `${kind}:${code}:${time.replace(':', '-')}`,
  kind,
  code,
  until: null,
  untilReason: null,
  taskRef: null,
  actor: 'human:person-1',
  occurredAt: at(time),
  supersedesId: null,
  ...overrides,
});

// As if recorded, in this order.
export const asRecorded = (
  changes: readonly (CommercialChange & { id?: string })[],
): AvoraOpportunityCommercialChangeEntity[] =>
  changes.map((change, index) => ({
    id: `change-${index}`,
    workspaceId: 'workspace',
    opportunityId: 'opportunity',
    recordedAt: at('23:00'),
    ...change,
    resultingVersion: String(index + 1),
  }));
