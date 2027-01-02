import { isDefined } from 'twenty-shared/utils';

import {
  type LeadReference,
  opportunityIdForLead,
  parseLeadReference,
} from 'src/engine/avora/booking-events/booking-event.util';
import {
  InvalidRequestError,
  readOccurredAt,
  readOneOf,
  readPattern,
  readRecord,
  readReference,
  readTimestamp,
} from 'src/engine/avora/commercial-state/commercial-state-request.util';
import {
  MESSAGE_KINDS,
  type MessageKind,
  OUTCOME_STATUSES,
  type OutcomeStatus,
} from 'src/engine/avora/sales-decisions/sales.types';

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;
const EXPERIMENT_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const POLICY_VERSION_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

type Caller = { tenantId: string; now: number };

// A lead's opportunity has an id that follows from its reference, so it can be
// named before the lead's own event has arrived.
export const readLead = (value: unknown, tenantId: string, field = 'lead_ref'): string => {
  const lead: LeadReference | undefined = parseLeadReference(value);

  if (!isDefined(lead) || lead.tenantId !== tenantId) {
    throw new InvalidRequestError(field);
  }

  return opportunityIdForLead(lead.reference);
};

// The lead of a request whose other fields another reader checks.
export const takeLead = (
  body: unknown,
  tenantId: string,
): { opportunityId: string; rest: unknown } => {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new InvalidRequestError('body');
  }

  const { lead_ref: lead, ...rest } = body as Record<string, unknown>;

  return { opportunityId: readLead(lead, tenantId), rest };
};

export type AssignmentRequest = {
  opportunityId: string;
  predecessorId: string | null;
  experimentKey: string;
  occurredAt: Date;
};

export const parseAssignmentRequest = (
  body: unknown,
  { tenantId, now }: Caller,
): AssignmentRequest => {
  const request = readRecord(body, 'body', [
    'lead_ref',
    'predecessor_lead_ref',
    'experiment',
    'occurred_at',
    'idempotency_key',
  ]);
  const opportunityId = readLead(request.lead_ref, tenantId);
  const predecessorId = isDefined(request.predecessor_lead_ref)
    ? readLead(request.predecessor_lead_ref, tenantId, 'predecessor_lead_ref')
    : null;

  if (predecessorId === opportunityId) {
    throw new InvalidRequestError('predecessor_lead_ref');
  }

  // Checked and not kept: there is one assignment whatever the key.
  readPattern(request.idempotency_key, IDEMPOTENCY_KEY_PATTERN, 'idempotency_key');

  return {
    opportunityId,
    predecessorId,
    experimentKey: readPattern(request.experiment, EXPERIMENT_KEY_PATTERN, 'experiment'),
    occurredAt: readOccurredAt(request.occurred_at, now),
  };
};

export type DecisionRequest = {
  opportunityId: string;
  kind: MessageKind;
  idempotencyKey: string;
  policyVersion: string;
  occurredAt: Date;
  expiresAt: Date;
};

export const parseDecisionRequest = (
  body: unknown,
  { tenantId, now }: Caller,
): DecisionRequest => {
  const request = readRecord(body, 'body', [
    'lead_ref',
    'kind',
    'idempotency_key',
    'policy_version',
    'occurred_at',
    'expires_at',
  ]);

  return {
    opportunityId: readLead(request.lead_ref, tenantId),
    kind: readOneOf(request.kind, MESSAGE_KINDS, 'kind'),
    idempotencyKey: readPattern(
      request.idempotency_key,
      IDEMPOTENCY_KEY_PATTERN,
      'idempotency_key',
    ),
    policyVersion: readPattern(request.policy_version, POLICY_VERSION_PATTERN, 'policy_version'),
    occurredAt: readOccurredAt(request.occurred_at, now),
    expiresAt: readTimestamp(request.expires_at, 'expires_at'),
  };
};

export type OutcomeRequest = {
  status: OutcomeStatus;
  messageRef: string | null;
  occurredAt: Date;
};

export const parseOutcomeRequest = (body: unknown, { tenantId, now }: Caller): OutcomeRequest => {
  const request = readRecord(body, 'body', ['status', 'message_ref', 'occurred_at']);

  return {
    status: readOneOf(request.status, OUTCOME_STATUSES, 'status'),
    messageRef: isDefined(request.message_ref)
      ? readReference(request.message_ref, tenantId, 'message_ref')
      : null,
    occurredAt: readOccurredAt(request.occurred_at, now),
  };
};
