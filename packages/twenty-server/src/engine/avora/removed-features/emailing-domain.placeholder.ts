import { Injectable } from '@nestjs/common';

import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';
import { type EmailingDomainEntity } from 'src/engine/core-modules/emailing-domain/emailing-domain.entity';

// Sending mail from workspace domains is handled outside the application.
// Each placeholder declares exactly the members its callers use.
@Injectable()
export class EmailGroupAccessService {
  // Access is always refused.
  validateEmailGroupAccessOrThrow(): void {
    throw new RemovedFeatureError('EmailGroupAccess', 'validate');
  }
}

// No unsubscribe hostname is provisioned, removed or described.
@Injectable()
export class UnsubscribeHostnameService {
  async sync(
    _workspaceId: string,
    _emailingDomainId: string,
    _options: { provision: boolean },
  ): Promise<never> {
    throw new RemovedFeatureError('UnsubscribeHostname', 'sync');
  }

  async deprovision(_emailingDomain: EmailingDomainEntity): Promise<never> {
    throw new RemovedFeatureError('UnsubscribeHostname', 'deprovision');
  }

  async withDnsRecords(
    _emailingDomain: EmailingDomainEntity,
  ): Promise<EmailingDomainEntity> {
    throw new RemovedFeatureError('UnsubscribeHostname', 'withDnsRecords');
  }
}
