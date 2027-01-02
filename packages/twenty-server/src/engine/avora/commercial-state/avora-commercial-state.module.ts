import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { AvoraErasedOpportunityEntity } from 'src/engine/avora/commercial-state/avora-erased-opportunity.entity';
import { AvoraOpportunityCommercialChangeEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-change.entity';
import { AvoraOpportunityCommercialStateEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-state.entity';
import { CommercialStateCleanupListener } from 'src/engine/avora/commercial-state/commercial-state-cleanup.listener';
import { CommercialStatePersonController } from 'src/engine/avora/commercial-state/commercial-state-person.controller';
import { CommercialStateSweepCronCommand } from 'src/engine/avora/commercial-state/commercial-state-sweep.cron.command';
import { CommercialStateSweepCronJob } from 'src/engine/avora/commercial-state/commercial-state-sweep.cron.job';
import { CommercialStateService } from 'src/engine/avora/commercial-state/commercial-state.service';
import { CommercialStateSettings } from 'src/engine/avora/commercial-state/commercial-state.settings';
import { CommercialStateStore } from 'src/engine/avora/commercial-state/commercial-state.store';
import { CrmPersonGuard } from 'src/engine/avora/commercial-state/crm-person.guard';
import { AvoraIdentityBindingEntity } from 'src/engine/avora/identity/avora-identity-binding.entity';
import { SalesExperimentCommand } from 'src/engine/avora/sales-decisions/sales-experiment.command';
import { SalesMessagesService } from 'src/engine/avora/sales-decisions/sales-messages.service';
import { SalesServiceController } from 'src/engine/avora/sales-decisions/sales-service.controller';
import { SalesSettings } from 'src/engine/avora/sales-decisions/sales.settings';
import { SalesStore } from 'src/engine/avora/sales-decisions/sales.store';
import { TokenModule } from 'src/engine/core-modules/auth/token/token.module';
import { WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      AvoraErasedOpportunityEntity,
      AvoraIdentityBindingEntity,
      AvoraOpportunityCommercialChangeEntity,
      AvoraOpportunityCommercialStateEntity,
      WorkspaceEntity,
    ]),
    TokenModule,
  ],
  controllers: [CommercialStatePersonController, SalesServiceController],
  providers: [
    CommercialStateCleanupListener,
    CommercialStateService,
    CommercialStateSettings,
    CommercialStateStore,
    CommercialStateSweepCronCommand,
    CommercialStateSweepCronJob,
    CrmPersonGuard,
    SalesExperimentCommand,
    SalesMessagesService,
    SalesSettings,
    SalesStore,
  ],
  exports: [CommercialStateService, CommercialStateSweepCronCommand, SalesMessagesService],
})
export class AvoraCommercialStateModule {}
