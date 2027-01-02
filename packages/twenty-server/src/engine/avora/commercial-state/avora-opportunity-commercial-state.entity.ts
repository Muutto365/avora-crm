import { Column, Entity, PrimaryColumn } from 'typeorm';

import {
  type CommercialIntent,
  type CommercialResolution,
  type ContactRestriction,
  type UntilReason,
} from 'src/engine/avora/commercial-state/commercial-state.types';

// The table and its checks are created in engine/avora/schema.
@Entity({ name: 'avoraOpportunityCommercialState', schema: 'core' })
export class AvoraOpportunityCommercialStateEntity {
  @PrimaryColumn({ type: 'uuid' })
  workspaceId: string;

  @PrimaryColumn({ type: 'uuid' })
  opportunityId: string;

  // A bigint: the driver gives it as a string.
  @Column({ type: 'bigint', default: 0 })
  version: string;

  @Column({ type: 'text', default: 'unknown' })
  intent: CommercialIntent;

  @Column({ type: 'text', default: 'unanswered' })
  resolution: CommercialResolution;

  @Column({ type: 'date', nullable: true })
  resolutionUntil: string | null;

  @Column({ type: 'text', nullable: true })
  resolutionUntilReason: UntilReason | null;

  @Column({ type: 'text', array: true, default: '{}' })
  contactRestrictions: ContactRestriction[];

  @Column({ type: 'boolean', default: false })
  needsPerson: boolean;

  @Column({ type: 'boolean', default: false })
  replyUnsettled: boolean;

  @Column({ type: 'text', nullable: true })
  promiseTaskRef: string | null;

  @Column({ type: 'text', nullable: true })
  claimedBySubject: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  claimedAt: Date | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  createdAt: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updatedAt: Date;
}
