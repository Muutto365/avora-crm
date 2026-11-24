import { Injectable } from '@nestjs/common';

import { failClosed } from 'src/engine/avora/removed-features/fail-closed.util';

// Upstream's commercial licence checks are not part of this distribution.
// The licence is never valid; any other member refuses.
@Injectable()
export class EnterprisePlanService {
  constructor() {
    return failClosed(this, 'EnterprisePlan');
  }

  isValid(): boolean {
    return false;
  }
}
