import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { BookingCrmWriterService } from 'src/engine/avora/booking-events/booking-crm-writer.service';
import { BookingPipelineService } from 'src/engine/avora/booking-events/booking-pipeline.service';
import {
  BookingEventsController,
  BookingEventsSettings,
} from 'src/engine/avora/booking-events/booking-events.controller';
import { AvoraCommercialStateModule } from 'src/engine/avora/commercial-state/avora-commercial-state.module';
import { SalesFieldsService } from 'src/engine/avora/provisioning/sales-fields.service';
import { WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';
import { FieldMetadataModule } from 'src/engine/metadata-modules/field-metadata/field-metadata.module';
import { WorkspaceCacheModule } from 'src/engine/workspace-cache/workspace-cache.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([WorkspaceEntity]),
    AvoraCommercialStateModule,
    FieldMetadataModule,
    WorkspaceCacheModule,
  ],
  controllers: [BookingEventsController],
  providers: [
    BookingCrmWriterService,
    BookingEventsSettings,
    BookingPipelineService,
    SalesFieldsService,
  ],
  exports: [BookingPipelineService, SalesFieldsService],
})
export class AvoraBookingEventsModule {}
