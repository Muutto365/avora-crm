import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { BookingCrmWriterService } from 'src/engine/avora/booking-events/booking-crm-writer.service';
import {
  BookingEventsController,
  BookingEventsSettings,
} from 'src/engine/avora/booking-events/booking-events.controller';
import { WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';

@Module({
  imports: [TypeOrmModule.forFeature([WorkspaceEntity])],
  controllers: [BookingEventsController],
  providers: [BookingCrmWriterService, BookingEventsSettings],
})
export class AvoraBookingEventsModule {}
