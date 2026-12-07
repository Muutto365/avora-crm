import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { type GqlContextType } from '@nestjs/graphql';

import { isClosedEndpoint } from 'src/engine/avora/closed-auth/closed-endpoints';
import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';
import { PublicEndpointGuard } from 'src/engine/guards/public-endpoint.guard';

const carriesPublicGuard = (target: object): boolean => {
  const guards: unknown = Reflect.getMetadata(GUARDS_METADATA, target);

  return Array.isArray(guards) && guards.includes(PublicEndpointGuard);
};

// Registered globally, so it runs before every controller's and resolver's
// own guards: a closed endpoint is refused whatever those would allow.
@Injectable()
export class ClosedEndpointsGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const endpointClass = context.getClass();
    const handler = context.getHandler();

    const closed = isClosedEndpoint({
      endpointClass,
      method: handler.name,
      isPublic: carriesPublicGuard(handler) || carriesPublicGuard(endpointClass),
    });

    if (!closed) {
      return true;
    }

    if (context.getType<GqlContextType>() === 'graphql') {
      throw new RemovedFeatureError(endpointClass.name, handler.name);
    }

    throw new NotFoundException('Not available in this distribution');
  }
}
