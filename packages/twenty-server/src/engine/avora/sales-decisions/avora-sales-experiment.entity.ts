import { Column, Entity, PrimaryColumn } from 'typeorm';

import { type MessageKind } from 'src/engine/avora/sales-decisions/sales.types';

// A version is never changed but for whether it enrols: nothing here offers
// more, and a trigger of the table refuses it.
// The table and its checks are created by the 2.37 instance command
// add-avora-sales-experiments-and-decisions.
@Entity({ name: 'avoraSalesExperiment', schema: 'core' })
export class AvoraSalesExperimentEntity {
  @PrimaryColumn({ type: 'uuid' })
  workspaceId: string;

  @PrimaryColumn({ type: 'text' })
  key: string;

  @PrimaryColumn({ type: 'integer' })
  version: number;

  @Column({ type: 'text' })
  messageKind: MessageKind;

  @Column({ type: 'numeric', precision: 5, scale: 4 })
  controlProbability: string;

  @Column({ type: 'text', array: true })
  variants: string[];

  @Column({ type: 'text' })
  policyVersion: string;

  @Column({ type: 'boolean', default: false })
  enrolling: boolean;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  createdAt: Date;
}
