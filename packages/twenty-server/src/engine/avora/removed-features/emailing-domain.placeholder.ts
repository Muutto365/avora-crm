import { Injectable } from '@nestjs/common';

import { failClosed } from 'src/engine/avora/removed-features/fail-closed.util';
import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';

// Sending mail from workspace domains is handled outside the application.
@Injectable()
export class EmailGroupAccessService {
  constructor() {
    return failClosed(this, 'EmailGroupAccess');
  }

  // Access is always refused.
  validateEmailGroupAccessOrThrow(): void {
    throw new RemovedFeatureError('EmailGroupAccess', 'validate');
  }
}

// Every member refuses: no unsubscribe hostname is provisioned or removed.
@Injectable()
export class UnsubscribeHostnameService {
  // oxlint-disable-next-line typescript/no-explicit-any
  [member: string]: (...args: any[]) => never;

  constructor() {
    return failClosed(this, 'UnsubscribeHostname');
  }
}
