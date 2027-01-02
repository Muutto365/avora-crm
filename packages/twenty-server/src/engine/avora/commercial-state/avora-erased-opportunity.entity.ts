import { Column, Entity, PrimaryColumn } from 'typeorm';

// That an opportunity was erased for good, so that nothing which arrives late
// starts it over. An id, and nothing of the customer.
@Entity({ name: 'avoraErasedOpportunity', schema: 'core' })
export class AvoraErasedOpportunityEntity {
  @PrimaryColumn({ type: 'uuid' })
  workspaceId: string;

  @PrimaryColumn({ type: 'uuid' })
  opportunityId: string;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  erasedAt: Date;
}
