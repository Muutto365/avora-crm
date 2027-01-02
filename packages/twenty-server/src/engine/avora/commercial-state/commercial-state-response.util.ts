import {
  BadRequestException,
  ConflictException,
  HttpException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';

import { isUuid } from 'src/engine/avora/identity/oidc-bearer.config';
import { InvalidRequestError } from 'src/engine/avora/commercial-state/commercial-state-request.util';
import { OpportunityNotFoundError } from 'src/engine/avora/commercial-state/commercial-state.service';
import { VersionConflictError } from 'src/engine/avora/commercial-state/commercial-state.store';

const logger = new Logger('CommercialState');

export const assertOpportunityId = (opportunityId: string): void => {
  if (!isUuid(opportunityId)) {
    throw new BadRequestException('invalid_input');
  }
};

// Anything unforeseen is "try again", never an empty or default state: a
// caller must not take a failure for "nothing is known".
export const answer = async <TResult>(work: () => Promise<TResult>): Promise<TResult> => {
  try {
    return await work();
  } catch (error) {
    if (error instanceof HttpException) {
      throw error;
    }

    if (error instanceof InvalidRequestError) {
      throw new BadRequestException(`invalid_input: ${error.message}`);
    }

    if (error instanceof OpportunityNotFoundError) {
      throw new NotFoundException('opportunity_not_found');
    }

    if (error instanceof VersionConflictError) {
      throw new ConflictException({
        statusCode: 409,
        message: 'version_conflict',
        version: error.version,
      });
    }

    logger.error(`Request failed: ${error instanceof Error ? error.name : 'error'}`);

    throw new ServiceUnavailableException();
  }
};
