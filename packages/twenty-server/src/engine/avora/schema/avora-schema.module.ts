import { Module } from '@nestjs/common';

import { AvoraSchemaService } from 'src/engine/avora/schema/avora-schema.service';

@Module({
  providers: [AvoraSchemaService],
  exports: [AvoraSchemaService],
})
export class AvoraSchemaModule {}
