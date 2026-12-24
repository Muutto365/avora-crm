import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { AvoraBookingEventsModule } from 'src/engine/avora/booking-events/booking-events.module';
import { AvoraProvisioningController } from 'src/engine/avora/provisioning/avora-provisioning.controller';
import { AvoraProvisioningService } from 'src/engine/avora/provisioning/avora-provisioning.service';
import { SalesFieldsService } from 'src/engine/avora/provisioning/sales-fields.service';
import { CoreEntityCacheModule } from 'src/engine/core-entity-cache/core-entity-cache.module';
import { ApplicationModule } from 'src/engine/core-modules/application/application.module';
import { UserWorkspaceModule } from 'src/engine/core-modules/user-workspace/user-workspace.module';
import { UserWorkspaceEntity } from 'src/engine/core-modules/user-workspace/user-workspace.entity';
import { UserEntity } from 'src/engine/core-modules/user/user.entity';
import { WorkspaceModule } from 'src/engine/core-modules/workspace/workspace.module';
import { WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';
import { FieldMetadataModule } from 'src/engine/metadata-modules/field-metadata/field-metadata.module';
import { WorkspaceCacheModule } from 'src/engine/workspace-cache/workspace-cache.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([WorkspaceEntity, UserEntity, UserWorkspaceEntity]),
    ApplicationModule,
    UserWorkspaceModule,
    WorkspaceModule,
    WorkspaceCacheModule,
    CoreEntityCacheModule,
    AvoraBookingEventsModule,
    FieldMetadataModule,
  ],
  controllers: [AvoraProvisioningController],
  providers: [AvoraProvisioningService, SalesFieldsService],
})
export class AvoraProvisioningModule {}
