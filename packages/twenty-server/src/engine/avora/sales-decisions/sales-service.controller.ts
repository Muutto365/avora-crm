import {
  BadRequestException,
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
  Query,
  UnauthorizedException,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';

import { isDefined } from 'twenty-shared/utils';
import { WorkspaceActivationStatus } from 'twenty-shared/workspace';
import { Repository } from 'typeorm';

import { type ServiceTokenVerifier } from 'src/engine/avora/booking-events/service-token.verifier';
import {
  parseObservations,
  parsePromise,
  serviceActor,
} from 'src/engine/avora/commercial-state/commercial-state-request.util';
import { answer } from 'src/engine/avora/commercial-state/commercial-state-response.util';
import { CommercialStateService } from 'src/engine/avora/commercial-state/commercial-state.service';
import { CommercialStateSettings } from 'src/engine/avora/commercial-state/commercial-state.settings';
import { isUuid } from 'src/engine/avora/identity/oidc-bearer.config';
import { DISPATCH_POLICY_VERSION } from 'src/engine/avora/sales-decisions/dispatch-policy.util';
import {
  parseAssignmentRequest,
  parseDecisionRequest,
  parseOutcomeRequest,
  readLead,
  takeLead,
} from 'src/engine/avora/sales-decisions/sales-request.util';
import {
  assignmentResponse,
  decisionResponse,
} from 'src/engine/avora/sales-decisions/sales-response.util';
import { SalesSettings } from 'src/engine/avora/sales-decisions/sales.settings';
import { erasedDecision, SalesStore } from 'src/engine/avora/sales-decisions/sales.store';
import { WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';
import { PublicEndpointGuard } from 'src/engine/guards/public-endpoint.guard';

type Caller = { tenantId: string; client: string; workspaceId: string; now: number };

// The sale for the services that work on it, each calling as itself and each
// route with a client list of its own. A person's token is never accepted
// here. A sale is named by its lead, which may not have arrived yet.
@Controller('internal/avora/v1/sales')
@UseGuards(PublicEndpointGuard)
export class SalesServiceController {
  private readonly logger = new Logger(SalesServiceController.name);

  constructor(
    @InjectRepository(WorkspaceEntity)
    private readonly workspaceRepository: Repository<WorkspaceEntity>,
    private readonly commercialState: CommercialStateService,
    private readonly store: SalesStore,
    private readonly stateSettings: CommercialStateSettings,
    private readonly settings: SalesSettings,
  ) {}

  @Get('state')
  async readState(
    @Headers('authorization') authorization: string | undefined,
    @Query('lead_ref') lead: unknown,
  ) {
    return answer(async () => {
      const { tenantId, workspaceId } = await this.caller(
        this.stateSettings.readers,
        authorization,
      );

      return this.commercialState.snapshotOfLead(tenantId, {
        workspaceId,
        opportunityId: readLead(lead, tenantId),
      });
    });
  }

  @Post('observations')
  @HttpCode(200)
  async recordObservations(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ) {
    return answer(async () => {
      const caller = await this.caller(this.stateSettings.writers, authorization);
      const { opportunityId, rest } = takeLead(body, caller.tenantId);
      const key = { workspaceId: caller.workspaceId, opportunityId };
      const observations = parseObservations(rest, caller);
      const outcomes = await this.commercialState.recordOfLead(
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
        state: await this.commercialState.snapshotOfLead(caller.tenantId, key),
      };
    });
  }

  @Put('promise')
  async setPromise(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ) {
    return answer(async () => {
      const caller = await this.caller(this.settings.promiseClients, authorization);
      const { opportunityId, rest } = takeLead(body, caller.tenantId);
      const key = { workspaceId: caller.workspaceId, opportunityId };
      const [{ status }] = await this.commercialState.recordOfLead(key, [
        parsePromise(rest, caller),
      ]);

      if (status === 'conflict') {
        throw new ConflictException('idempotency_conflict');
      }

      return { status, state: await this.commercialState.snapshotOfLead(caller.tenantId, key) };
    });
  }

  @Post('assignments')
  @HttpCode(200)
  async assign(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ) {
    return answer(async () => {
      const caller = await this.caller(this.settings.assignmentClients, authorization);
      const request = parseAssignmentRequest(body, caller);
      const { workspaceId } = caller;
      const key = { workspaceId, opportunityId: request.opportunityId };
      const assignment = (await this.commercialState.isErased(key))
        ? 'erased'
        : await this.commercialState.writeToLead(key, () =>
            this.store.assign(workspaceId, request),
          );

      return typeof assignment !== 'string'
        ? assignmentResponse(assignment)
        : {
            assignment_id: null,
            experiment: request.experimentKey,
            experiment_version: null,
            arm: null,
            variant: null,
            probability: null,
            assigned_at: null,
            reason: assignment,
          };
    });
  }

  @Post('decisions')
  @HttpCode(200)
  async decide(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ) {
    return answer(async () => {
      const caller = await this.caller(this.settings.decisionClients, authorization);
      const request = parseDecisionRequest(body, caller);

      if (request.policyVersion !== DISPATCH_POLICY_VERSION) {
        throw new UnprocessableEntityException('unknown_policy_version');
      }

      const { tenantId, workspaceId, client } = caller;
      const key = { workspaceId, opportunityId: request.opportunityId };

      if (await this.commercialState.isErased(key)) {
        return decisionResponse(erasedDecision(tenantId, key, request));
      }

      const decision = await this.commercialState.writeToLead(key, (live) =>
        this.store.decide(key, request, {
          tenantId,
          actor: serviceActor(client),
          live,
          isSendingEnabled: this.settings.isSendingEnabled(tenantId, request.kind),
        }),
      );

      return decisionResponse(decision);
    });
  }

  @Post('decisions/:decisionId/outcome')
  @HttpCode(200)
  async recordOutcome(
    @Headers('authorization') authorization: string | undefined,
    @Param('decisionId') decisionId: string,
    @Body() body: unknown,
  ) {
    return answer(async () => {
      const caller = await this.caller(this.settings.outcomeClients, authorization);

      if (!isUuid(decisionId)) {
        throw new BadRequestException('invalid_input');
      }

      return {
        decision_id: decisionId,
        status: await this.store.recordOutcome(
          caller.workspaceId,
          decisionId,
          parseOutcomeRequest(body, caller),
        ),
      };
    });
  }

  // The tenant is the token's, never the request's.
  private async caller(
    verifier: ServiceTokenVerifier,
    authorization: string | undefined,
  ): Promise<Caller> {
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

    const { tenantId, client } = verification.service;

    if (!this.stateSettings.isEnabledFor(tenantId)) {
      throw new NotFoundException('not_enabled');
    }

    const workspace = await this.workspaceRepository.findOne({
      where: { tenantId, activationStatus: WorkspaceActivationStatus.ACTIVE },
    });

    if (!isDefined(workspace)) {
      throw new NotFoundException('not_provisioned');
    }

    return { tenantId, client, workspaceId: workspace.id, now: Date.now() };
  }
}
