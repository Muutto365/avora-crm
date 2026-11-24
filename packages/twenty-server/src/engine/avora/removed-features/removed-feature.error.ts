import { ForbiddenError } from 'src/engine/core-modules/graphql/utils/graphql-errors.util';

// Raised wherever code reaches a capability that is not part of this
// distribution. It is a refusal, never a silent success.
export class RemovedFeatureError extends ForbiddenError {
  constructor(feature: string, member?: string) {
    super(
      `${feature}${member ? `.${member}` : ''} is not available in this distribution`,
    );
  }
}
