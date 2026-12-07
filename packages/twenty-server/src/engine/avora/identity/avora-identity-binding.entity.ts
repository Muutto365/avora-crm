import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

// Binds an identity-provider account (issuer, subject) to one user. A person
// is found by this pair only, never by email. The table is created by the
// 2.37 instance command add-avora-identity-binding-and-workspace-tenant-id.
@Entity({ name: 'avoraIdentityBinding', schema: 'core' })
@Index('IDX_AVORA_IDENTITY_BINDING_ISSUER_SUBJECT_UNIQUE', ['issuer', 'subject'], {
  unique: true,
})
@Index('IDX_AVORA_IDENTITY_BINDING_USER_ID_UNIQUE', ['userId'], {
  unique: true,
})
export class AvoraIdentityBindingEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ nullable: false, type: 'text' })
  issuer: string;

  @Column({ nullable: false, type: 'text' })
  subject: string;

  @Column({ nullable: false, type: 'uuid' })
  userId: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
