import { Column, Entity, PrimaryColumn } from 'typeorm';

import { type OutcomeStatus } from 'src/engine/avora/sales-decisions/sales.types';

// The table and its checks are created by the 2.37 instance command
// add-avora-sales-experiments-and-decisions.
@Entity({ name: 'avoraSalesDecisionOutcome', schema: 'core' })
export class AvoraSalesDecisionOutcomeEntity {
  @PrimaryColumn({ type: 'uuid' })
  decisionId: string;

  @Column({ type: 'text' })
  status: OutcomeStatus;

  @Column({ type: 'text', nullable: true })
  messageRef: string | null;

  @Column({ type: 'timestamptz' })
  occurredAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  deliveredAt: Date | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  recordedAt: Date;
}
