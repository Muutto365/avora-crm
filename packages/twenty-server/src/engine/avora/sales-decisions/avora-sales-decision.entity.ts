import { Column, Entity, PrimaryColumn } from 'typeorm';

import {
  type DecisionAction,
  type DecisionReason,
  type MessageKind,
} from 'src/engine/avora/sales-decisions/sales.types';

// Append-only: a row goes only with its opportunity.
// The table and its checks are created by the 2.37 instance command
// add-avora-sales-experiments-and-decisions.
@Entity({ name: 'avoraSalesDecision', schema: 'core' })
export class AvoraSalesDecisionEntity {
  @PrimaryColumn({ type: 'uuid' })
  id: string;

  @Column({ type: 'uuid' })
  workspaceId: string;

  @Column({ type: 'uuid' })
  opportunityId: string;

  @Column({ type: 'text' })
  idempotencyKey: string;

  @Column({ type: 'text' })
  kind: MessageKind;

  @Column({ type: 'text' })
  action: DecisionAction;

  @Column({ type: 'text' })
  reason: DecisionReason;

  @Column({ type: 'text' })
  policyVersion: string;

  @Column({ type: 'text', nullable: true })
  templateVariant: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  notBefore: Date | null;

  @Column({ type: 'bigint' })
  stateVersion: string;

  @Column({ type: 'text' })
  digest: string;

  @Column({ type: 'text' })
  actor: string;

  @Column({ type: 'timestamptz' })
  occurredAt: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  decidedAt: Date;

  @Column({ type: 'timestamptz' })
  expiresAt: Date;
}
