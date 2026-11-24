import { Field, ObjectType } from '@nestjs/graphql';

import { UUIDScalarType } from 'src/engine/api/graphql/workspace-schema-builder/graphql-types/scalars';
import { SSOIdentityProviderDTO } from 'src/engine/core-modules/workspace/dtos/public-workspace-data.dto';
import { WorkspaceUrlsDTO } from 'src/engine/core-modules/workspace/dtos/workspace-urls.dto';

// The workspaces a person can sign in to or join, as the sign-in screens
// query them. Written for this distribution from the fields its callers
// and the web client use.
@ObjectType('AvailableWorkspace')
export class AvailableWorkspace {
  @Field(() => UUIDScalarType)
  id: string;

  @Field(() => String, { nullable: true })
  displayName?: string;

  @Field(() => String, { nullable: true })
  loginToken?: string;

  @Field(() => String, { nullable: true })
  inviteHash?: string;

  @Field(() => String, { nullable: true })
  personalInviteToken?: string;

  @Field(() => WorkspaceUrlsDTO)
  workspaceUrls: WorkspaceUrlsDTO;

  @Field(() => String, { nullable: true })
  logo?: string;

  @Field(() => [SSOIdentityProviderDTO])
  sso: SSOIdentityProviderDTO[];
}

@ObjectType('AvailableWorkspaces')
export class AvailableWorkspaces {
  @Field(() => [AvailableWorkspace])
  availableWorkspacesForSignIn: AvailableWorkspace[];

  @Field(() => [AvailableWorkspace])
  availableWorkspacesForSignUp: AvailableWorkspace[];
}
