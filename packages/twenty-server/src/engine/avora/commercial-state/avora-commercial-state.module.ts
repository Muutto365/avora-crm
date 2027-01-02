import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { AvoraErasedOpportunityEntity } from 'src/engine/avora/commercial-state/avora-erased-opportunity.entity';
import { AvoraOpportunityCommercialChangeEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-change.entity';
import { AvoraOpportunityCommercialStateEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-state.entity';
import { CommercialStateCleanupListener } from 'src/engine/avora/commercial-state/commercial-state-cleanup.listener';
import { CommercialStatePersonController } from 'src/engine/avora/commercial-state/commercial-state-person.controller';
import { CommercialStateServiceController } from 'src/engine/avora/commercial-state/commercial-state-service.controller';
import { CommercialStateService } from 'src/engine/avora/commercial-state/commercial-state.service';
import { CommercialStateSettings } from 'src/engine/avora/commercial-state/commercial-state.settings';
import { CommercialStateStore } from 'src/engine/avora/commercial-state/commercial-state.store';
import { CrmPersonGuard } from 'src/engine/avora/commercial-state/crm-person.guard';
import { AvoraIdentityBindingEntity } from 'src/engine/avora/identity/avora-identity-binding.entity';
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
  controllers: [CommercialStateServiceController, CommercialStatePersonController],
  providers: [
    CommercialStateCleanupListener,
    CommercialStateService,
    CommercialStateSettings,
    CommercialStateStore,
    CrmPersonGuard,
  ],
  exports: [CommercialStateService],
})
export class AvoraCommercialStateModule {}
