import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Logger,
  NotFoundException,
  Param,
  Post,
  Put,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';

import { isDefined } from 'twenty-shared/utils';
import { WorkspaceActivationStatus } from 'twenty-shared/workspace';
import { Repository } from 'typeorm';

import {
  type ServiceTokenVerifier,
  type VerifiedService,
} from 'src/engine/avora/booking-events/service-token.verifier';
import {
  parseObservations,
  parsePromise,
} from 'src/engine/avora/commercial-state/commercial-state-request.util';
import {
  answer,
  assertOpportunityId,
} from 'src/engine/avora/commercial-state/commercial-state-response.util';
import { CommercialStateService } from 'src/engine/avora/commercial-state/commercial-state.service';
import { CommercialStateSettings } from 'src/engine/avora/commercial-state/commercial-state.settings';
import { WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';
import { PublicEndpointGuard } from 'src/engine/guards/public-endpoint.guard';

// The commercial state for the services that decide on contact and those that
// observe it, each calling as itself. A person's token is never accepted here.
@Controller('internal/avora/v1/opportunities/:opportunityId')
@UseGuards(PublicEndpointGuard)
export class CommercialStateServiceController {
  private readonly logger = new Logger(CommercialStateServiceController.name);

  constructor(
    @InjectRepository(WorkspaceEntity)
    private readonly workspaceRepository: Repository<WorkspaceEntity>,
    private readonly commercialState: CommercialStateService,
    private readonly settings: CommercialStateSettings,
  ) {}

  @Get('commercial-state')
  async readState(
    @Param('opportunityId') opportunityId: string,
    @Headers('authorization') authorization: string | undefined,
  ) {
    return answer(async () => {
      const { tenantId } = await this.verify(this.settings.readers, authorization);
      const workspaceId = await this.workspaceOf(tenantId);

      assertOpportunityId(opportunityId);

      return this.commercialState.snapshot(tenantId, { workspaceId, opportunityId });
    });
  }

  @Post('observations')
  @HttpCode(200)
  async recordObservations(
    @Param('opportunityId') opportunityId: string,
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ) {
    return answer(async () => {
      const { client, tenantId } = await this.verify(this.settings.writers, authorization);
      const workspaceId = await this.workspaceOf(tenantId);

      assertOpportunityId(opportunityId);

      const key = { workspaceId, opportunityId };
      const observations = parseObservations(body, { tenantId, client, now: Date.now() });
      const outcomes = await this.commercialState.record(
        key,
        observations.map(({ change }) => change).filter(isDefined),
      );
      const remaining = outcomes.values();

      return {
        results: observations.map(({ observationId, change }) => {
          const outcome = isDefined(change) ? remaining.next().value : undefined;

          return {
            observation_id: observationId,
            id: outcome?.id ?? null,
            status: outcome?.status ?? 'abstained',
          };
        }),
        state: await this.commercialState.snapshot(tenantId, key),
      };
    });
  }

  @Put('promise')
  async setPromise(
    @Param('opportunityId') opportunityId: string,
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ) {
    return answer(async () => {
      const { client, tenantId } = await this.verify(this.settings.writers, authorization);
      const workspaceId = await this.workspaceOf(tenantId);

      assertOpportunityId(opportunityId);

      const key = { workspaceId, opportunityId };
      const promise = parsePromise(body, { tenantId, client, now: Date.now() });
      const [{ status }] = await this.commercialState.record(key, [promise]);

      if (status === 'conflict') {
        throw new ConflictException('idempotency_conflict');
      }

      return { status, state: await this.commercialState.snapshot(tenantId, key) };
    });
  }

  private async verify(
    verifier: ServiceTokenVerifier,
    authorization: string | undefined,
  ): Promise<VerifiedService> {
    const token = authorization?.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length).trim()
      : '';

    if (token.length === 0) {
      throw new UnauthorizedException();
    }

    const verification = await verifier.verify(token);

    if (!verification.ok) {
      this.logger.warn(`Call refused: ${verification.reason}`);

      throw verification.reason === 'client not allowed'
        ? new ForbiddenException()
        : new UnauthorizedException();
    }

    return verification.service;
  }

  // The tenant is the token's, never the request's.
  private async workspaceOf(tenantId: string): Promise<string> {
    if (!this.settings.isEnabledFor(tenantId)) {
      throw new NotFoundException('not_enabled');
    }

    const workspace = await this.workspaceRepository.findOne({
      where: { tenantId, activationStatus: WorkspaceActivationStatus.ACTIVE },
    });

    if (!isDefined(workspace)) {
      throw new NotFoundException('not_provisioned');
    }

    return workspace.id;
  }
}
