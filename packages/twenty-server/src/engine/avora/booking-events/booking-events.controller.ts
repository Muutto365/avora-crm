import {
  BadRequestException,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';

import { type Request, type Response } from 'express';
import { isDefined } from 'twenty-shared/utils';
import { WorkspaceActivationStatus } from 'twenty-shared/workspace';
import { Repository } from 'typeorm';

import {
  BookingCrmWriterService,
  type BookingWriteResult,
} from 'src/engine/avora/booking-events/booking-crm-writer.service';
import {
  type LeadEvent,
  MAXIMUM_EVENT_BYTES,
  parseBookingEvent,
  readBookingEventTypePrefix,
  readBookingLeadEventTypePrefix,
} from 'src/engine/avora/booking-events/booking-event.util';
import {
  type BookingViewClient,
  BookingViewClients,
  parseBookingViewClients,
} from 'src/engine/avora/booking-events/booking-view.client';
import {
  parseEventProducers,
  ServiceTokenVerifier,
} from 'src/engine/avora/booking-events/service-token.verifier';
import { parseOidcBearerConfig } from 'src/engine/avora/identity/oidc-bearer.config';
import { WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';
import { PublicEndpointGuard } from 'src/engine/guards/public-endpoint.guard';

// What the receiver is configured with, read from the environment once. A
// malformed setting stops the server at boot.
@Injectable()
export class BookingEventsSettings {
  readonly producers = parseEventProducers(process.env);
  readonly verifier = new ServiceTokenVerifier(
    parseOidcBearerConfig(process.env),
    this.producers,
  );
  readonly viewClients = new BookingViewClients(
    parseBookingViewClients(process.env),
  );
  // Required once a producer is listed. With none, every caller is refused
  // before it would be read.
  readonly typePrefix: string | undefined =
    this.producers.length > 0 ? readBookingEventTypePrefix(process.env) : undefined;
  // Optional: without it, lead events are acknowledged and dropped.
  readonly leadTypePrefix: string | undefined =
    readBookingLeadEventTypePrefix(process.env);
}

const tooLarge = () =>
  new HttpException('too_large', HttpStatus.PAYLOAD_TOO_LARGE);

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequestException('invalid_input');
  }
};

// The body parser takes `application/json` only and keeps its raw bytes; a
// CloudEvent in structured mode arrives as `application/cloudevents+json`,
// whose stream is unread and is read here. Both are bounded.
export const readEventBody = async (request: Request): Promise<unknown> => {
  const rawBody = (request as Request & { rawBody?: Buffer }).rawBody;

  if (Buffer.isBuffer(rawBody)) {
    if (rawBody.length > MAXIMUM_EVENT_BYTES) {
      throw tooLarge();
    }

    return parseJson(rawBody.toString('utf8'));
  }

  const parsed: unknown = request.body;

  if (typeof parsed === 'object' && parsed !== null && Object.keys(parsed).length > 0) {
    if (Buffer.byteLength(JSON.stringify(parsed)) > MAXIMUM_EVENT_BYTES) {
      throw tooLarge();
    }

    return parsed;
  }

  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request as AsyncIterable<Buffer | string>) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;

    size += buffer.length;

    if (size > MAXIMUM_EVENT_BYTES) {
      throw tooLarge();
    }

    chunks.push(buffer);
  }

  return parseJson(Buffer.concat(chunks).toString('utf8'));
};

// Booking events, one CloudEvent per request, from the services listed in
// AVORA_EVENT_PRODUCERS, each calling as itself. A person's token is never
// accepted here. Answers: 200 written, 202 not an event this server acts
// on, 400 malformed, 401 or 403 the caller, 404 no workspace for the tenant
// yet, 413 too large, 422 final (the booking cannot be read, or this tenant
// has no read credentials), 503 try again later.
@Controller('internal/avora/v1/events')
@UseGuards(PublicEndpointGuard)
export class BookingEventsController {
  private readonly logger = new Logger(BookingEventsController.name);

  constructor(
    @InjectRepository(WorkspaceEntity)
    private readonly workspaceRepository: Repository<WorkspaceEntity>,
    private readonly writer: BookingCrmWriterService,
    private readonly settings: BookingEventsSettings,
  ) {}

  @Post()
  @HttpCode(200)
  async receive(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const header = request.headers.authorization;
    const token =
      typeof header === 'string' && header.startsWith('Bearer ')
        ? header.slice('Bearer '.length).trim()
        : undefined;

    if (!isDefined(token) || token.length === 0) {
      throw new UnauthorizedException();
    }

    const verification = await this.settings.verifier.verify(token);

    if (!verification.ok) {
      this.logger.warn(`Event refused: ${verification.reason}`);

      throw verification.reason === 'client not allowed'
        ? new ForbiddenException()
        : new UnauthorizedException();
    }

    const typePrefix = this.settings.typePrefix;

    if (!isDefined(typePrefix)) {
      throw new ForbiddenException();
    }

    const parsed = parseBookingEvent(
      await readEventBody(request),
      typePrefix,
      this.settings.leadTypePrefix,
    );

    if (parsed.kind === 'invalid') {
      throw new BadRequestException(`invalid_event: ${parsed.reason}`);
    }

    if (parsed.kind === 'ignored') {
      response.status(202);

      return { status: 'ignored' };
    }

    const tenantId =
      parsed.kind === 'lead' ? parsed.event.lead.tenantId : parsed.event.booking.tenantId;
    const { viewClient, workspaceId } = await this.tenantContext(
      tenantId,
      verification.service.tenantId,
    );

    if (parsed.kind === 'lead') {
      return this.receiveLead(parsed.event, viewClient, workspaceId);
    }

    const { event } = parsed;

    const view = await viewClient.read(event.booking.module, event.booking.bookingId);

    if (!view.ok) {
      this.logger.warn(`Booking view not read for event ${event.id}: ${view.reason}`);

      if (view.retryable) {
        throw new ServiceUnavailableException();
      }

      throw new UnprocessableEntityException(view.code);
    }

    if (view.view.booking !== event.booking.reference) {
      throw new UnprocessableEntityException('booking_mismatch');
    }

    let result: BookingWriteResult;

    try {
      result = await this.writer.write(workspaceId, event, view.view);
    } catch (error) {
      this.logger.error(
        `Booking event ${event.id} not written: ${error instanceof Error ? error.name : 'error'}`,
      );

      throw new ServiceUnavailableException();
    }

    this.logger.log(
      `Booking event ${event.id} (${event.name}) written to opportunity ${result.opportunityId}`,
    );

    return {
      status: 'written',
      opportunity_id: result.opportunityId,
      created: result.created,
      stage_applied: result.stageApplied,
    };
  }

  // The tenant's read client and workspace, for the caller's tenant only.
  private async tenantContext(
    tenantId: string,
    callerTenantId: string,
  ): Promise<{ viewClient: BookingViewClient; workspaceId: string }> {
    // The tenant is the caller's, never the event's alone.
    if (tenantId !== callerTenantId) {
      throw new ForbiddenException('tenant');
    }

    const viewClient = this.settings.viewClients.forTenant(tenantId);

    // Final, not a retry loop: nothing changes until a person configures it.
    if (!isDefined(viewClient)) {
      this.logger.error(
        `Booking events refused for tenant ${tenantId}: no entry in AVORA_BOOKING_VIEW_CLIENTS`,
      );

      throw new UnprocessableEntityException('no_view_credentials_for_tenant');
    }

    const workspace = await this.workspaceRepository.findOne({
      where: {
        tenantId,
        activationStatus: WorkspaceActivationStatus.ACTIVE,
      },
    });

    if (!isDefined(workspace)) {
      throw new NotFoundException('not_provisioned');
    }

    return { viewClient, workspaceId: workspace.id };
  }

  private async receiveLead(
    event: LeadEvent,
    viewClient: BookingViewClient,
    workspaceId: string,
  ) {
    const view = await viewClient.readLead(event.lead.module, event.lead.leadId);

    if (!view.ok) {
      this.logger.warn(`Lead view not read for event ${event.id}: ${view.reason}`);

      if (view.retryable) {
        throw new ServiceUnavailableException();
      }

      throw new UnprocessableEntityException(view.code);
    }

    if (view.view.lead !== event.lead.reference) {
      throw new UnprocessableEntityException('lead_mismatch');
    }

    let result: BookingWriteResult;

    try {
      result = await this.writer.writeLead(workspaceId, event, view.view);
    } catch (error) {
      this.logger.error(
        `Lead event ${event.id} not written: ${error instanceof Error ? error.name : 'error'}`,
      );

      throw new ServiceUnavailableException();
    }

    this.logger.log(
      `Lead event ${event.id} (${event.name}) written to opportunity ${result.opportunityId}`,
    );

    return {
      status: 'written',
      opportunity_id: result.opportunityId,
      created: result.created,
      stage_applied: result.stageApplied,
    };
  }
}
