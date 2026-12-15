import {
  BadRequestException,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpException,
  HttpStatus,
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

import { BookingCrmWriterService } from 'src/engine/avora/booking-events/booking-crm-writer.service';
import {
  MAXIMUM_EVENT_BYTES,
  parseBookingEvent,
} from 'src/engine/avora/booking-events/booking-event.util';
import {
  BookingViewClient,
  readBookingViewClientConfig,
} from 'src/engine/avora/booking-events/booking-view.client';
import {
  parseEventProducers,
  ServiceTokenVerifier,
} from 'src/engine/avora/booking-events/service-token.verifier';
import { parseOidcBearerConfig } from 'src/engine/avora/identity/oidc-bearer.config';
import { WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';
import { PublicEndpointGuard } from 'src/engine/guards/public-endpoint.guard';

// The body parser takes `application/json` only; a CloudEvent in structured
// mode arrives as `application/cloudevents+json`, so its stream is unread
// and is read here, bounded.
export const readEventBody = async (request: Request): Promise<unknown> => {
  const parsed: unknown = request.body;

  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    Object.keys(parsed).length > 0
  ) {
    return parsed;
  }

  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request as AsyncIterable<Buffer | string>) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;

    size += buffer.length;

    if (size > MAXIMUM_EVENT_BYTES) {
      throw new HttpException('too_large', HttpStatus.PAYLOAD_TOO_LARGE);
    }

    chunks.push(buffer);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BadRequestException('invalid_input');
  }
};

// Booking events, one CloudEvent per request, from the services listed in
// AVORA_EVENT_PRODUCERS, each calling as itself. A person's token is never
// accepted here. Answers: 200 written, 202 not an event this server acts
// on, 400 malformed, 401 or 403 the caller, 404 no workspace for the
// tenant yet, 422 the booking cannot be read, 503 try again later.
@Controller('internal/avora/v1/events')
@UseGuards(PublicEndpointGuard)
export class BookingEventsController {
  private readonly logger = new Logger(BookingEventsController.name);
  private readonly verifier = new ServiceTokenVerifier(
    parseOidcBearerConfig(process.env),
    parseEventProducers(process.env),
  );
  private readonly viewClientConfig = readBookingViewClientConfig(process.env);
  private readonly viewClient = isDefined(this.viewClientConfig)
    ? new BookingViewClient(this.viewClientConfig)
    : undefined;

  constructor(
    @InjectRepository(WorkspaceEntity)
    private readonly workspaceRepository: Repository<WorkspaceEntity>,
    private readonly writer: BookingCrmWriterService,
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

    const verification = await this.verifier.verify(token);

    if (!verification.ok) {
      this.logger.warn(`Event refused: ${verification.reason}`);

      throw verification.reason === 'client not allowed'
        ? new ForbiddenException()
        : new UnauthorizedException();
    }

    const parsed = parseBookingEvent(await readEventBody(request));

    if (parsed.kind === 'invalid') {
      throw new BadRequestException(`invalid_event: ${parsed.reason}`);
    }

    if (parsed.kind === 'ignored') {
      response.status(202);

      return { status: 'ignored' };
    }

    const { event } = parsed;

    // The tenant is the caller's, never the event's alone.
    if (event.booking.tenantId !== verification.service.tenantId) {
      throw new ForbiddenException('tenant');
    }

    const workspace = await this.workspaceRepository.findOne({
      where: {
        tenantId: event.booking.tenantId,
        activationStatus: WorkspaceActivationStatus.ACTIVE,
      },
    });

    if (!isDefined(workspace)) {
      throw new NotFoundException('not_provisioned');
    }

    if (!isDefined(this.viewClient)) {
      this.logger.error(
        'Booking events refused: AVORA_BOOKING_VIEW_URL or the service client settings are unset',
      );

      throw new ServiceUnavailableException();
    }

    const view = await this.viewClient.read(
      event.booking.module,
      event.booking.bookingId,
    );

    if (!view.ok) {
      this.logger.warn(`Booking view not read for event ${event.id}: ${view.reason}`);

      throw view.retryable
        ? new ServiceUnavailableException()
        : new UnprocessableEntityException('booking_unreadable');
    }

    if (view.view.booking !== event.booking.reference) {
      throw new UnprocessableEntityException('booking_mismatch');
    }

    const result = await this.writer.write(workspace.id, event, view.view);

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
}
