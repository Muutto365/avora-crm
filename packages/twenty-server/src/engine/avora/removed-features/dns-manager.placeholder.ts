import { Injectable } from '@nestjs/common';

import { failClosed } from 'src/engine/avora/removed-features/fail-closed.util';

// Custom hostnames are handled outside the application. Every member
// refuses (see fail-closed.util): no hostname is registered, checked,
// refreshed or deleted from here.
@Injectable()
export class DnsManagerService {
  // oxlint-disable-next-line typescript/no-explicit-any
  [member: string]: (...args: any[]) => Promise<never>;

  constructor() {
    return failClosed(this, 'DnsManager');
  }
}
