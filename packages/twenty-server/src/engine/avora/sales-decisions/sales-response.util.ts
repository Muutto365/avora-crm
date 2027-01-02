import { type AvoraSalesAssignmentEntity } from 'src/engine/avora/sales-decisions/avora-sales-assignment.entity';
import { type AvoraSalesDecisionOutcomeEntity } from 'src/engine/avora/sales-decisions/avora-sales-decision-outcome.entity';
import { type AvoraSalesDecisionEntity } from 'src/engine/avora/sales-decisions/avora-sales-decision.entity';

export const assignmentResponse = (assignment: AvoraSalesAssignmentEntity) => ({
  assignment_id: assignment.id,
  experiment: assignment.experimentKey,
  experiment_version: assignment.experimentVersion,
  arm: assignment.arm,
  variant: assignment.variant,
  probability: assignment.probability,
  assigned_at: assignment.assignedAt.toISOString(),
});

export const decisionResponse = (
  decision: Pick<
    AvoraSalesDecisionEntity,
    | 'id'
    | 'action'
    | 'reason'
    | 'templateVariant'
    | 'notBefore'
    | 'policyVersion'
    | 'stateVersion'
    | 'digest'
    | 'expiresAt'
  >,
) => ({
  decision_id: decision.id,
  action: decision.action,
  reason: decision.reason,
  template_variant: decision.templateVariant,
  not_before: decision.notBefore?.toISOString() ?? null,
  policy_version: decision.policyVersion,
  state_version: Number(decision.stateVersion),
  digest: decision.digest,
  expires_at: decision.expiresAt.toISOString(),
});

// For the people who work the sale: also who asked, when, and what came of it.
export const loggedDecisionResponse = ({
  outcome,
  ...decision
}: AvoraSalesDecisionEntity & { outcome: AvoraSalesDecisionOutcomeEntity | null }) => ({
  ...decisionResponse(decision),
  kind: decision.kind,
  actor: decision.actor,
  occurred_at: decision.occurredAt.toISOString(),
  decided_at: decision.decidedAt.toISOString(),
  outcome:
    outcome === null
      ? null
      : {
          status: outcome.status,
          message_ref: outcome.messageRef,
          occurred_at: outcome.occurredAt.toISOString(),
          delivered_at: outcome.deliveredAt?.toISOString() ?? null,
        },
});
