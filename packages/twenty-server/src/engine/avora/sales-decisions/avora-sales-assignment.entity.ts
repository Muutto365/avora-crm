import { Column, Entity, PrimaryColumn } from 'typeorm';

import { type Arm } from 'src/engine/avora/sales-decisions/sales.types';

// Written once per sale and experiment, and never changed.
// The table and its checks are created by the 2.37 instance command
// add-avora-sales-experiments-and-decisions.
@Entity({ name: 'avoraSalesAssignment', schema: 'core' })
export class AvoraSalesAssignmentEntity {
  @PrimaryColumn({ type: 'uuid' })
  id: string;

  @Column({ type: 'uuid' })
  workspaceId: string;

  @Column({ type: 'uuid' })
  opportunityId: string;

  @Column({ type: 'text' })
  experimentKey: string;

  @Column({ type: 'integer' })
  experimentVersion: number;

  @Column({ type: 'text' })
  arm: Arm;

  @Column({ type: 'text', nullable: true })
  variant: string | null;

  @Column({ type: 'double precision' })
  probability: number;

  @Column({ type: 'uuid', nullable: true })
  inheritedFromId: string | null;

  @Column({ type: 'timestamptz' })
  occurredAt: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  assignedAt: Date;
}
