import { Module } from '@nestjs/common';

import { DomainServerConfigModule } from 'src/engine/core-modules/domain/domain-server-config/domain-server-config.module';
@Module({
  imports: [DomainServerConfigModule],
  providers: [],
  exports: [],
})
export class DnsManagerModule {}
