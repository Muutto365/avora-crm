import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

import {
  type ChangeKind,
  type UntilReason,
} from 'src/engine/avora/commercial-state/commercial-state.types';

// Append-only: rows are inserted, and go only with their opportunity. The
// table, its checks and its cascade are created by the 2.37 instance command
// add-avora-opportunity-commercial-state.
@Entity({ name: 'avoraOpportunityCommercialChange', schema: 'core' })
@Index('IDX_AVORA_COMMERCIAL_CHANGE_OPPORTUNITY', ['workspaceId', 'opportunityId'])
export class AvoraOpportunityCommercialChangeEntity {
  @PrimaryColumn({ type: 'uuid' })
  id: string;

  @Column({ type: 'uuid' })
  workspaceId: string;

  @Column({ type: 'uuid' })
  opportunityId: string;

  @Column({ type: 'text' })
  idempotencyKey: string;

  @Column({ type: 'bigint' })
  resultingVersion: string;

  @Column({ type: 'text' })
  kind: ChangeKind;

  @Column({ type: 'text', nullable: true })
  code: string | null;

  @Column({ type: 'date', nullable: true })
  until: string | null;

  @Column({ type: 'text', nullable: true })
  untilReason: UntilReason | null;

  @Column({ type: 'text', nullable: true })
  taskRef: string | null;

  @Column({ type: 'text' })
  actor: string;

  @Column({ type: 'timestamptz' })
  occurredAt: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  recordedAt: Date;

  @Column({ type: 'text', nullable: true })
  sourceRef: string | null;

  @Column({ type: 'text', nullable: true })
  sourceSha256: string | null;

  @Column({ type: 'integer', nullable: true })
  sourceTurn: number | null;

  @Column({ type: 'integer', nullable: true })
  spanStart: number | null;

  @Column({ type: 'integer', nullable: true })
  spanEnd: number | null;

  @Column({ type: 'text', nullable: true })
  revision: string | null;

  @Column({ type: 'uuid', nullable: true })
  supersedesId: string | null;
}
