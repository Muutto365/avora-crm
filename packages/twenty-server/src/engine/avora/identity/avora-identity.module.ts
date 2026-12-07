import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { AvoraIdentityBindingEntity } from 'src/engine/avora/identity/avora-identity-binding.entity';
import {
  OIDC_BEARER_CONFIG,
  OidcBearerAuthService,
} from 'src/engine/avora/identity/oidc-bearer-auth.service';
import { parseOidcBearerConfig } from 'src/engine/avora/identity/oidc-bearer.config';
import { OidcPersonResolverService } from 'src/engine/avora/identity/oidc-person-resolver.service';
import { UserWorkspaceModule } from 'src/engine/core-modules/user-workspace/user-workspace.module';
import { UserWorkspaceEntity } from 'src/engine/core-modules/user-workspace/user-workspace.entity';
import { UserEntity } from 'src/engine/core-modules/user/user.entity';
import { WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';
import { RoleTargetModule } from 'src/engine/metadata-modules/role-target/role-target.module';
import { RoleEntity } from 'src/engine/metadata-modules/role/role.entity';
import { WorkspaceCacheModule } from 'src/engine/workspace-cache/workspace-cache.module';

// Global so the token service, which every authenticated route goes
// through, can use it without a module cycle (the membership services it
// needs depend on the token module themselves).
@Global()
@Module({
  imports: [
    TypeOrmModule.forFeature([
      AvoraIdentityBindingEntity,
      UserEntity,
      UserWorkspaceEntity,
      WorkspaceEntity,
      RoleEntity,
    ]),
    UserWorkspaceModule,
    RoleTargetModule,
    WorkspaceCacheModule,
  ],
  providers: [
    {
      provide: OIDC_BEARER_CONFIG,
      // Parsed once at start: an invalid configuration stops the process.
      useFactory: () => parseOidcBearerConfig(process.env),
    },
    OidcPersonResolverService,
    OidcBearerAuthService,
  ],
  exports: [OidcBearerAuthService],
})
export class AvoraIdentityModule {}
