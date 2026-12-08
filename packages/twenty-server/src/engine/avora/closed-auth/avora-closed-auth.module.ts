import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';

import { ClosedEndpointsGuard } from 'src/engine/avora/closed-auth/closed-endpoints.guard';

@Module({
  providers: [{ provide: APP_GUARD, useClass: ClosedEndpointsGuard }],
})
export class AvoraClosedAuthModule {}
