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
  assertDistinctTypePrefixes,
  type LeadEvent,
  MAXIMUM_EVENT_BYTES,
  parseBookingEvent,
  parseLeadReference,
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
import { CommercialStateService } from 'src/engine/avora/commercial-state/commercial-state.service';
import { parseOidcBearerConfig } from 'src/engine/avora/identity/oidc-bearer.config';
import {
  type MessageEvent,
  parseMessageEvent,
  readMessageEventTypePrefix,
} from 'src/engine/avora/sales-decisions/message-event.util';
import { SalesMessagesService } from 'src/engine/avora/sales-decisions/sales-messages.service';
import { parseTenantList } from 'src/engine/avora/identity/tenant-list.util';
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
  private readonly viewConfigs = parseBookingViewClients(process.env);
  readonly viewClients = new BookingViewClients(this.viewConfigs);
  // Required once a producer is listed. With none, every caller is refused
  // before it would be read.
  readonly typePrefix: string | undefined =
    this.producers.length > 0 ? readBookingEventTypePrefix(process.env) : undefined;
  // Optional: without it, lead events are acknowledged and dropped.
  readonly leadTypePrefix: string | undefined =
    readBookingLeadEventTypePrefix(process.env);
  // Optional: without it, events about messages are acknowledged and dropped.
  readonly messageTypePrefix: string | undefined = readMessageEventTypePrefix(process.env);
  private readonly partnerRequestTenants = parseTenantList(
    process.env,
    'AVORA_PARTNER_REQUEST_TENANTS',
  );

  takesPartnerRequestsOf(tenantId: string): boolean {
    return this.partnerRequestTenants.has(tenantId);
  }

  constructor() {
    if (isDefined(this.typePrefix)) {
      assertDistinctTypePrefixes(this.typePrefix, this.leadTypePrefix);
    }

    // Not an error: a tenant may be configured later. Until then every lead
    // event is a final 422 for its tenant.
    if (
      isDefined(this.leadTypePrefix) &&
      ![...this.viewConfigs.values()].some((config) => isDefined(config.leadViewUrl))
    ) {
      new Logger(BookingEventsSettings.name).warn(
        'AVORA_BOOKING_LEAD_EVENT_TYPE_PREFIX is set but no tenant in AVORA_BOOKING_VIEW_CLIENTS has a lead_view_url',
      );
    }
  }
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
    private readonly commercialState: CommercialStateService,
    private readonly salesMessages: SalesMessagesService,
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

    const body = await readEventBody(request);
    const parsed =
      parseMessageEvent(body, this.settings.messageTypePrefix) ??
      parseBookingEvent(body, typePrefix, this.settings.leadTypePrefix, (tenantId) =>
        this.commercialState.isEnabledFor(tenantId),
      );

    if (parsed.kind === 'invalid') {
      throw new BadRequestException(`invalid_event: ${parsed.reason}`);
    }

    if (parsed.kind === 'not_configured') {
      this.logger.error(
        'A closed lead was refused: AVORA_BOOKING_LEAD_EVENT_TYPE_PREFIX is not set',
      );

      throw new ServiceUnavailableException();
    }

    if (parsed.kind === 'ignored') {
      // The type is the producer's text: logged bounded and inert.
      const type = (parsed.type ?? 'unknown').replace(/[^A-Za-z0-9._-]/g, '?').slice(0, 200);

      // Sending it again would not help, but somebody has to hear of it.
      if ('isFault' in parsed) {
        this.logger.error(`Event lost (${parsed.reason}): type ${type}`);
      } else {
        this.logger.log(`Event ignored (${parsed.reason}): type ${type}`);
      }

      response.status(202);

      return { status: 'ignored' };
    }

    if (parsed.kind === 'message') {
      return this.receiveMessage(parsed.event, verification.service.tenantId, response);
    }

    const tenantId =
      parsed.kind === 'lead' ? parsed.event.lead.tenantId : parsed.event.booking.tenantId;
    const { viewClient, workspaceId } = await this.tenantContext(
      tenantId,
      verification.service.tenantId,
    );

    if (parsed.kind === 'lead') {
      return this.receiveLead(parsed.event, viewClient, workspaceId, response);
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

    // The view is the only source of the booking's lead link. Its lead must
    // be in the booking's tenant and module, and an event that names a lead
    // must name the same one; data.lead never links on its own.
    const viewLead = parseLeadReference(view.view.lead);

    if (
      (isDefined(viewLead) &&
        (viewLead.tenantId !== event.booking.tenantId ||
          viewLead.module !== event.booking.module)) ||
      (isDefined(event.lead) &&
        isDefined(view.view.lead) &&
        event.lead.reference !== view.view.lead)
    ) {
      throw new UnprocessableEntityException('lead_mismatch');
    }

    let result: BookingWriteResult;

    try {
      result = await this.writer.write(workspaceId, event, {
        ...view.view,
        customer: this.settings.takesPartnerRequestsOf(tenantId) ? view.view.customer : null,
      });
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

    return { viewClient, workspaceId: await this.workspaceOf(tenantId) };
  }

  private async workspaceOf(tenantId: string): Promise<string> {
    const workspace = await this.workspaceRepository.findOne({
      where: {
        tenantId,
        activationStatus: WorkspaceActivationStatus.ACTIVE,
      },
    });

    if (!isDefined(workspace)) {
      throw new NotFoundException('not_provisioned');
    }

    return workspace.id;
  }

  private async receiveMessage(
    event: MessageEvent,
    callerTenantId: string,
    response: Response,
  ) {
    if (event.tenantId !== callerTenantId) {
      throw new ForbiddenException('tenant');
    }

    if (!this.commercialState.isEnabledFor(event.tenantId)) {
      response.status(202);

      return { status: 'ignored' };
    }

    const workspaceId = await this.workspaceOf(event.tenantId);

    try {
      await this.salesMessages.receive(workspaceId, event);
    } catch (error) {
      this.logger.error(
        `Message event ${event.id} not written: ${error instanceof Error ? error.name : 'error'}`,
      );

      throw new ServiceUnavailableException();
    }

    this.logger.log(`Message event ${event.id} (${event.name}) written`);

    return { status: 'written' };
  }

  private ignorePartnerRequest(event: LeadEvent, response: Response) {
    this.logger.log(
      `Lead event ${event.id} (${event.name}) ignored: this tenant's partner requests are not taken`,
    );
    response.status(202);

    return { status: 'ignored' };
  }

  private async receiveLead(
    event: LeadEvent,
    viewClient: BookingViewClient,
    workspaceId: string,
    response: Response,
  ) {
    const takesPartnerRequests = this.settings.takesPartnerRequestsOf(event.lead.tenantId);

    if (event.isPartnerRequest && !takesPartnerRequests) {
      return this.ignorePartnerRequest(event, response);
    }

    const view = await viewClient.readLead(event.lead.module, event.lead.leadId);

    // Not every kind of lead has a view: closing one that has none is nothing
    // to act on, not a failed delivery.
    if (
      !view.ok &&
      !view.retryable &&
      view.code === 'lead_not_found' &&
      (event.name === 'closed' || event.name === 'reopened')
    ) {
      const message = `Lead event ${event.id} (${event.name}) ignored: lead ${event.lead.leadId} has no view`;

      // What staff wrote on a closed one does not reach this server.
      if (event.name === 'closed') {
        this.logger.error(message);
      } else {
        this.logger.warn(message);
      }

      response.status(202);

      return { status: 'ignored' };
    }

    if (!view.ok) {
      this.logger.warn(`Lead view not read for event ${event.id}: ${view.reason}`);

      // The booking service stored the request with its event, so one it does
      // not find is one it cannot show yet.
      if (view.retryable || (event.isPartnerRequest && view.code === 'lead_not_found')) {
        throw new ServiceUnavailableException();
      }

      throw new UnprocessableEntityException(view.code);
    }

    if (view.view.lead !== event.lead.reference) {
      throw new UnprocessableEntityException('lead_mismatch');
    }

    if (view.view.kind === 'partner_request' && !takesPartnerRequests) {
      return this.ignorePartnerRequest(event, response);
    }

    if (
      isDefined(event.customer) &&
      isDefined(view.view.customer) &&
      event.customer.reference !== view.view.customer
    ) {
      throw new UnprocessableEntityException('customer_mismatch');
    }

    // The booking service may let go of a closing once its event has
    // succeeded, so a view too old to carry it is not a success: tried again
    // until the view does.
    if (
      event.name === 'closed' &&
      view.view.status === 'closed' &&
      view.view.closing === undefined
    ) {
      this.logger.warn(`Lead event ${event.id} not written: the view does not say how the lead was closed`);

      throw new ServiceUnavailableException();
    }

    let result: BookingWriteResult;

    try {
      result = await this.writer.writeLead(workspaceId, event, view.view);

      if (event.name === 'reopened' && view.view.status === 'open') {
        await this.commercialState.recordReopened(
          event.lead.tenantId,
          { workspaceId, opportunityId: result.opportunityId },
          event,
        );
      }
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
