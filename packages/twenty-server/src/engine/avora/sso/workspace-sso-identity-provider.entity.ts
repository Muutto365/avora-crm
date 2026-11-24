import { registerEnumType } from '@nestjs/graphql';

import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import { WorkspaceRelatedEntity } from 'src/engine/workspace-manager/types/workspace-related-entity';

// Values follow the open-source migrations that create this table.
export enum SSOIdentityProviderStatus {
  Active = 'Active',
  Inactive = 'Inactive',
  Error = 'Error',
}

export enum IdentityProviderType {
  OIDC = 'OIDC',
  SAML = 'SAML',
}

registerEnumType(SSOIdentityProviderStatus, {
  name: 'SSOIdentityProviderStatus',
});
registerEnumType(IdentityProviderType, { name: 'IdentityProviderType' });

// Read-only mapping of the existing table so workspace relations resolve.
// Upstream's per-workspace SSO is not part of this distribution: nothing
// writes these rows and no sign-in flow uses them.
@Entity({ name: 'workspaceSSOIdentityProvider', schema: 'core' })
export class WorkspaceSSOIdentityProviderEntity extends WorkspaceRelatedEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;


  @Column({ nullable: false, type: 'varchar' })
  name: string;

  @Column({ nullable: false, type: 'varchar' })
  type: IdentityProviderType;

  @Column({ nullable: false, type: 'varchar' })
  status: SSOIdentityProviderStatus;

  @Column({ nullable: false, type: 'varchar' })
  issuer: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
