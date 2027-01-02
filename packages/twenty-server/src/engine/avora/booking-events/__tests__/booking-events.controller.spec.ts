import { Readable } from 'stream';

import { Logger } from '@nestjs/common';

import { type Request, type Response } from 'express';
import { type Repository } from 'typeorm';

import { type BookingCrmWriterService } from 'src/engine/avora/booking-events/booking-crm-writer.service';
import {
  BookingEventsController,
  type BookingEventsSettings,
  readEventBody,
} from 'src/engine/avora/booking-events/booking-events.controller';
import {
  type BookingViewResult,
  type LeadView,
  type LeadViewResult,
} from 'src/engine/avora/booking-events/booking-view.client';
import { type ServiceVerificationResult } from 'src/engine/avora/booking-events/service-token.verifier';
import { type CommercialStateService } from 'src/engine/avora/commercial-state/commercial-state.service';
import { type SalesMessagesService } from 'src/engine/avora/sales-decisions/sales-messages.service';
import { type WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';

const TENANT_A = '1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const TENANT_B = '7a8b9c0d-1e2f-4a3b-9c5d-6e7f8a9b0c1d';
const BOOKING_ID = '22222222-2222-2222-2222-222222222222';
const reference = (tenant: string) => `booking:${tenant}:booking/moving/${BOOKING_ID}`;
const LEAD_ID = '3f0c7a52-9d1e-4b6a-8c2f-5e7d9a1b4c30';
const leadReference = (tenant: string) => `booking:${tenant}:lead/moving/${LEAD_ID}`;

const leadEventBody = (tenant = TENANT_A) => ({
  specversion: '1.0',
  id: '0193a5b2-0000-7000-8000-000000000020',
  source: '/booking',
  type: 'com.example.booking.lead.agreement_opened',
  subject: leadReference(tenant),
  time: '2026-12-15T10:30:00Z',
  datacontenttype: 'application/json',
  tenantid: tenant,
  data: {
    lead: leadReference(tenant),
    module: 'moving',
    occurred_at: '2026-12-15T10:29:58Z',
    actor: 'system:booking/funnel',
  },
});

const leadView = (lead = leadReference(TENANT_A)): LeadView => ({
  lead,
  module: 'moving',
  status: 'open',
  booking: null,
  contact: { name: 'Testi', email: 'testi@example.test', phone: null },
  move_date: '2027-03-01',
  quoted_price: null,
  route: null,
  size: null,
  has_additional_details: null,
  open_count: 1,
  marketing_consent: null,
  kind: 'agreement',
  company: null,
  price_range: null,
  inspection: null,
});

const event = (tenant = TENANT_A) => ({
  specversion: '1.0',
  id: '0193a5b2-7c41-7d10-8e2f-4a5b6c7d8e9f',
  source: '/booking',
  type: 'com.example.booking.booking.created',
  subject: reference(tenant),
  time: '2026-12-15T10:30:00Z',
  datacontenttype: 'application/json',
  tenantid: tenant,
  data: {
    booking: reference(tenant),
    module: 'moving',
    occurred_at: '2026-12-15T10:29:58Z',
    actor: 'system:booking/funnel',
  },
});

const view = (booking = reference(TENANT_A)) => ({
  booking,
  module: 'moving' as const,
  status: 'confirmed',
  contact: { name: 'Testi', email: 'testi@example.test', phone: null, phone_as_typed: null },
  move_date: '2027-03-01',
  arrival: null,
  quoted_price: null,
  route: null,
  size: null,
  has_additional_details: null,
  source: null,
  cancellation_reason: null,
  admin_url: null,
  lead: null,
});

// null: no Authorization header (undefined would take the default).
const request = (body: unknown, authorization: string | null = 'Bearer token') =>
  ({
    headers: authorization === null ? {} : { authorization },
    rawBody: Buffer.from(JSON.stringify(body)),
    body,
  }) as unknown as Request;

const setUp = ({
  verification = { ok: true, service: { client: 'booking', tenantId: TENANT_A } },
  viewResult = { ok: true, view: view() },
  hasViewClient = true,
  workspace = { id: 'workspace-a' },
  writerError,
  leadViewResult = { ok: true, view: leadView() },
  leadTypePrefix = 'com.example.booking.lead.',
  messageTypePrefix = 'com.example.messages.message.',
  isStateEnabled = true,
  partnerRequestTenants = [],
}: {
  verification?: ServiceVerificationResult;
  viewResult?: BookingViewResult;
  hasViewClient?: boolean;
  workspace?: { id: string } | null;
  writerError?: Error;
  leadViewResult?: LeadViewResult;
  // null: not configured (undefined would take the default).
  leadTypePrefix?: string | null;
  messageTypePrefix?: string | null;
  isStateEnabled?: boolean;
  partnerRequestTenants?: string[];
} = {}) => {
  const read = jest.fn().mockResolvedValue(viewResult);
  const readLead = jest.fn().mockResolvedValue(leadViewResult);
  const writeLead = jest.fn().mockResolvedValue({
    opportunityId: 'opportunity-lead',
    personId: null,
    created: true,
    stageApplied: true,
  });
  const write = writerError
    ? jest.fn().mockRejectedValue(writerError)
    : jest.fn().mockResolvedValue({
        opportunityId: 'opportunity-1',
        personId: null,
        created: true,
        stageApplied: true,
      });
  const settings = {
    verifier: { verify: jest.fn().mockResolvedValue(verification) },
    viewClients: { forTenant: jest.fn(() => (hasViewClient ? { read, readLead } : undefined)) },
    typePrefix: 'com.example.booking.booking.',
    leadTypePrefix: leadTypePrefix ?? undefined,
    messageTypePrefix: messageTypePrefix ?? undefined,
    takesPartnerRequestsOf: (tenantId: string) => partnerRequestTenants.includes(tenantId),
  } as unknown as BookingEventsSettings;
  const findOne = jest.fn().mockResolvedValue(workspace);
  const recordReopened = jest.fn().mockResolvedValue(undefined);
  const receive = jest.fn().mockResolvedValue(undefined);
  const controller = new BookingEventsController(
    { findOne } as unknown as Repository<WorkspaceEntity>,
    { write, writeLead } as unknown as BookingCrmWriterService,
    settings,
    { isEnabledFor: () => isStateEnabled, recordReopened } as unknown as CommercialStateService,
    { receive } as unknown as SalesMessagesService,
  );
  const response = { status: jest.fn() } as unknown as Response;

  return { controller, response, read, write, findOne, settings, readLead, receive, recordReopened, writeLead };
};

describe('BookingEventsController', () => {
  describe('a message event', () => {
    const messageEvent = (tenant = TENANT_A) => ({
      ...event(tenant),
      type: 'com.example.messages.message.received',
      subject: `messages:${tenant}:message/${BOOKING_ID}`,
      data: {
        occurred_at: '2026-12-15T10:29:58Z',
        channel: 'sms',
        correlation: 'matched',
        caller_ref: leadReference(tenant),
      },
    });

    it('is handed on for the caller’s tenant, without reading a view', async () => {
      const { controller, response, receive, read, readLead } = setUp();

      await expect(controller.receive(request(messageEvent()), response)).resolves.toEqual({
        status: 'written',
      });
      expect(receive).toHaveBeenCalledWith(
        'workspace-a',
        expect.objectContaining({ name: 'received', messageId: BOOKING_ID }),
      );
      expect(read).not.toHaveBeenCalled();
      expect(readLead).not.toHaveBeenCalled();
    });

    it.each([
      ['no type is configured', { messageTypePrefix: null }],
      ['the tenant is not enabled', { isStateEnabled: false }],
    ])('is acknowledged and dropped while %s', async (_, options) => {
      const { controller, response, receive } = setUp(options);

      await expect(controller.receive(request(messageEvent()), response)).resolves.toEqual({
        status: 'ignored',
      });
      expect(response.status).toHaveBeenCalledWith(202);
      expect(receive).not.toHaveBeenCalled();
    });

    it('is refused for another tenant than the caller’s', async () => {
      const { controller, response, receive } = setUp();

      await expect(
        controller.receive(request(messageEvent(TENANT_B)), response),
      ).rejects.toMatchObject({ status: 403 });
      expect(receive).not.toHaveBeenCalled();
    });

    it('is reported as lost when it is matched and names no lead', async () => {
      const { controller, response, receive } = setUp();
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const nameless = messageEvent();

      await expect(
        controller.receive(
          request({ ...nameless, data: { ...nameless.data, caller_ref: null } }),
          response,
        ),
      ).resolves.toEqual({ status: 'ignored' });
      expect(receive).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('Event lost'));
      error.mockRestore();
    });

    it('is asked for again when it could not be written', async () => {
      const { controller, response, receive } = setUp();

      receive.mockRejectedValue(new Error('down'));
      await expect(controller.receive(request(messageEvent()), response)).rejects.toMatchObject({
        status: 503,
      });
    });
  });

  it('writes a booking event of the caller’s tenant', async () => {
    const { controller, response, write, findOne, settings, read } = setUp();

    await expect(controller.receive(request(event()), response)).resolves.toMatchObject({
      status: 'written',
      opportunity_id: 'opportunity-1',
    });
    expect(settings.viewClients.forTenant).toHaveBeenCalledWith(TENANT_A);
    expect(findOne).toHaveBeenCalledWith({
      where: { tenantId: TENANT_A, activationStatus: 'ACTIVE' },
    });
    expect(read).toHaveBeenCalledWith('moving', BOOKING_ID);
    expect(write).toHaveBeenCalledWith('workspace-a', expect.anything(), { ...view(), customer: null });
  });

  it('answers 401 without a token or for a refused one, 403 for an unlisted service', async () => {
    await expect(setUp().controller.receive(request(event(), null), setUp().response)).rejects.toMatchObject({ status: 401 });

    const delegated = setUp({ verification: { ok: false, reason: 'delegated token' } });

    await expect(delegated.controller.receive(request(event()), delegated.response)).rejects.toMatchObject({ status: 401 });

    const unlisted = setUp({ verification: { ok: false, reason: 'client not allowed' } });

    await expect(unlisted.controller.receive(request(event()), unlisted.response)).rejects.toMatchObject({ status: 403 });
  });

  it('refuses an event of tenant B from a caller of tenant A', async () => {
    const { controller, response, read } = setUp();

    await expect(controller.receive(request(event(TENANT_B)), response)).rejects.toMatchObject({
      status: 403,
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses a view of another booking (booking_mismatch)', async () => {
    const { controller, response, write } = setUp({
      viewResult: { ok: true, view: view(`booking:${TENANT_A}:booking/moving/other`) },
    });

    await expect(controller.receive(request(event()), response)).rejects.toMatchObject({
      status: 422,
      message: 'booking_mismatch',
    });
    expect(write).not.toHaveBeenCalled();
  });

  it('answers a final 422 for a tenant without read credentials, never a retry loop', async () => {
    const { controller, response } = setUp({ hasViewClient: false });

    await expect(controller.receive(request(event()), response)).rejects.toMatchObject({
      status: 422,
      message: 'no_view_credentials_for_tenant',
    });
  });

  it('answers 422 with the code for a final view error and 503 for a retryable one', async () => {
    const final = setUp({
      viewResult: { ok: false, retryable: false, code: 'view_malformed', reason: 'x' },
    });

    await expect(final.controller.receive(request(event()), final.response)).rejects.toMatchObject({
      status: 422,
      message: 'view_malformed',
    });

    const retryable = setUp({ viewResult: { ok: false, retryable: true, reason: 'unreachable' } });

    await expect(retryable.controller.receive(request(event()), retryable.response)).rejects.toMatchObject({ status: 503 });
  });

  it('answers 503 when the write fails, so the producer retries', async () => {
    const { controller, response } = setUp({ writerError: new Error('connection reset') });

    await expect(controller.receive(request(event()), response)).rejects.toMatchObject({
      status: 503,
    });
  });

  it('refuses every caller while no producer is configured', async () => {
    const unconfigured = setUp();

    (unconfigured.settings as { typePrefix: string | undefined }).typePrefix = undefined;
    await expect(unconfigured.controller.receive(request(event()), unconfigured.response)).rejects.toMatchObject({ status: 403 });
  });

  it('answers 202 for an event it does not act on, 404 for an unprovisioned tenant', async () => {
    const ignored = setUp();

    await expect(
      ignored.controller.receive(request({ ...event(), source: '/elsewhere' }), ignored.response),
    ).resolves.toEqual({ status: 'ignored' });
    expect(ignored.response.status).toHaveBeenCalledWith(202);

    const unprovisioned = setUp({ workspace: null });

    await expect(unprovisioned.controller.receive(request(event()), unprovisioned.response)).rejects.toMatchObject({ status: 404 });
  });
});

describe('BookingEventsController and leads', () => {
  it('writes a lead event of the caller’s tenant from the lead view', async () => {
    const { controller, response, readLead, writeLead, write } = setUp();

    await expect(controller.receive(request(leadEventBody()), response)).resolves.toMatchObject({
      status: 'written',
      opportunity_id: 'opportunity-lead',
    });
    expect(readLead).toHaveBeenCalledWith('moving', LEAD_ID);
    expect(writeLead).toHaveBeenCalledWith('workspace-a', expect.anything(), leadView());
    expect(write).not.toHaveBeenCalled();
  });

  it('refuses a lead of tenant B, and a view of another lead (lead_mismatch)', async () => {
    const other = setUp();

    await expect(other.controller.receive(request(leadEventBody(TENANT_B)), other.response)).rejects.toMatchObject({
      status: 403,
    });
    expect(other.readLead).not.toHaveBeenCalled();

    const mismatch = setUp({
      leadViewResult: {
        ok: true,
        view: leadView(`booking:${TENANT_A}:lead/moving/0193a5b2-0000-7000-8000-0000000000ff`),
      },
    });

    await expect(mismatch.controller.receive(request(leadEventBody()), mismatch.response)).rejects.toMatchObject({
      status: 422,
    });
    expect(mismatch.writeLead).not.toHaveBeenCalled();
  });

  it('cross-checks a booking event\'s lead against the view, which alone links it', async () => {
    const otherLead = leadReference(TENANT_A).replace('3f0c7a52', '4a1d8b63');
    const withLead = (lead: string) => {
      const body = event();

      return { ...body, data: { ...body.data, lead } };
    };

    // The event names a lead, the view another: final.
    const mismatch = setUp({ viewResult: { ok: true, view: { ...view(), lead: leadReference(TENANT_A) } } });

    await expect(mismatch.controller.receive(request(withLead(otherLead)), mismatch.response)).rejects.toMatchObject({
      status: 422,
    });
    expect(mismatch.write).not.toHaveBeenCalled();

    // The same lead: written.
    const same = setUp({ viewResult: { ok: true, view: { ...view(), lead: leadReference(TENANT_A) } } });

    await expect(
      same.controller.receive(request(withLead(leadReference(TENANT_A))), same.response),
    ).resolves.toMatchObject({ status: 'written' });

    // The event names a lead, the view none: written, and the writer gets
    // the view's null, so nothing links to the lead.
    const unlinked = setUp();

    await expect(
      unlinked.controller.receive(request(withLead(leadReference(TENANT_A))), unlinked.response),
    ).resolves.toMatchObject({ status: 'written' });
    expect(unlinked.write.mock.calls[0][2].lead).toBeNull();

    // A view whose lead is another tenant's: final.
    const foreign = setUp({ viewResult: { ok: true, view: { ...view(), lead: leadReference(TENANT_B) } } });

    await expect(foreign.controller.receive(request(event()), foreign.response)).rejects.toMatchObject({
      status: 422,
    });
    expect(foreign.write).not.toHaveBeenCalled();
  });

  it('answers 422 for a final lead view error and 503 for a retryable one', async () => {
    const final = setUp({
      leadViewResult: { ok: false, retryable: false, code: 'no_lead_view_for_tenant', reason: 'x' },
    });

    await expect(final.controller.receive(request(leadEventBody()), final.response)).rejects.toMatchObject({
      status: 422,
    });

    const retry = setUp({ leadViewResult: { ok: false, retryable: true, reason: 'unreachable' } });

    await expect(retry.controller.receive(request(leadEventBody()), retry.response)).rejects.toMatchObject({
      status: 503,
    });
  });

  it.each(['closed', 'reopened'])(
    'answers 202 when a lead without a view is %s, and 422 when another event has none',
    async (name) => {
      const leadViewResult: LeadViewResult = {
        ok: false,
        retryable: false,
        code: 'lead_not_found',
        reason: 'x',
      };
      const { controller, response, writeLead } = setUp({ leadViewResult });
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const body = { ...leadEventBody(), type: `com.example.booking.lead.${name}` };

      expect(await controller.receive(request(body), response)).toEqual({ status: 'ignored' });
      expect(response.status).toHaveBeenCalledWith(202);
      expect(writeLead).not.toHaveBeenCalled();
      expect(error.mock.calls.flat()).toEqual(
        name === 'closed' ? [expect.stringContaining(LEAD_ID)] : [],
      );
      error.mockRestore();
      await expect(controller.receive(request(leadEventBody()), response)).rejects.toMatchObject({
        status: 422,
      });
    },
  );

  it('joins the leads of a move for the tenants of the commercial state only', async () => {
    const root = leadReference(TENANT_A).replace(LEAD_ID, '5e0d2c1b-3a49-4f68-8b7c-6d5e4f3a2b1c');
    const body = leadEventBody();
    const closed = {
      ...body,
      type: 'com.example.booking.lead.closed',
      data: { ...body.data, opportunity_lead: root, opportunity_open: true },
    };

    for (const isStateEnabled of [true, false]) {
      const { controller, response, writeLead } = setUp({ isStateEnabled });

      await controller.receive(request(closed), response);

      const [, event] = writeLead.mock.calls[0];

      expect(event.opportunityLead?.reference).toBe(isStateEnabled ? root : undefined);
      expect(event.isOpportunityOpen).toBe(isStateEnabled ? true : undefined);
    }
  });

  it('tells the commercial state of a lead opened again, and only then', async () => {
    const body = leadEventBody();
    const reopened = { ...body, type: 'com.example.booking.lead.reopened' };
    const { controller, recordReopened, response } = setUp();

    await controller.receive(request(body), response);
    expect(recordReopened).not.toHaveBeenCalled();

    await controller.receive(request(reopened), response);
    expect(recordReopened).toHaveBeenCalledTimes(1);
    expect(recordReopened).toHaveBeenCalledWith(
      TENANT_A,
      { workspaceId: 'workspace-a', opportunityId: 'opportunity-lead' },
      expect.objectContaining({ id: body.id, name: 'reopened' }),
    );
  });

  it('has a reopening sent again when its commercial state is not written', async () => {
    const { controller, recordReopened, response } = setUp();

    recordReopened.mockRejectedValue(new Error('down'));
    await expect(
      controller.receive(
        request({ ...leadEventBody(), type: 'com.example.booking.lead.reopened' }),
        response,
      ),
    ).rejects.toMatchObject({ status: 503 });
  });

  describe('of a partner’s request', () => {
    const customer = `crm:${TENANT_A}:company/5b1f0c7e-2a3d-4e5f-8a9b-0c1d2e3f4a5b`;
    const partnerEvent = (name: string, data: Record<string, unknown>) => {
      const body = leadEventBody();

      return {
        ...body,
        type: `com.example.booking.lead.${name}`,
        data: { ...body.data, ...data },
      };
    };

    const partnerView = (overrides: Partial<LeadView> = {}): LeadViewResult => ({
      ok: true,
      view: { ...leadView(), kind: 'partner_request', customer, ...overrides },
    });

    it.each([
      ['its own event', partnerEvent('partner_requested', { customer })],
      ['an event with its flag', partnerEvent('closed', { outcome: 'lost', partner_request: true })],
      ['an event that only the view tells it by', partnerEvent('closed', { outcome: 'lost' })],
    ])('does nothing with %s unless the tenant’s are taken', async (_, body) => {
      const off = setUp({ leadViewResult: partnerView(), partnerRequestTenants: [TENANT_B] });

      await expect(off.controller.receive(request(body), off.response)).resolves.toEqual({
        status: 'ignored',
      });
      expect(off.response.status).toHaveBeenCalledWith(202);
      expect(off.writeLead).not.toHaveBeenCalled();

      const on = setUp({
        leadViewResult: partnerView({ closing: null }),
        partnerRequestTenants: [TENANT_A],
      });

      await on.controller.receive(request(body), on.response);
      expect(on.writeLead).toHaveBeenCalledTimes(1);
    });

    it.each([
      [[], null],
      [[TENANT_A], customer],
    ])('reads a booking’s customer only where they are taken (%j)', async (tenants, expected) => {
      const { controller, response, write } = setUp({
        viewResult: { ok: true, view: { ...view(), customer } },
        partnerRequestTenants: tenants,
      });

      await controller.receive(request(event()), response);
      expect(write.mock.calls[0][2].customer).toBe(expected);
    });

    it('is dropped while the tenant’s are not taken, also one that cannot be shown', async () => {
      const { controller, response, readLead, writeLead } = setUp({
        leadViewResult: { ok: false, retryable: false, code: 'lead_not_found', reason: 'x' },
      });

      await expect(
        controller.receive(request(partnerEvent('partner_requested', { customer })), response),
      ).resolves.toEqual({ status: 'ignored' });
      expect(response.status).toHaveBeenCalledWith(202);
      expect(readLead).not.toHaveBeenCalled();
      expect(writeLead).not.toHaveBeenCalled();
    });

    it('is tried again while the booking service cannot show it', async () => {
      const { controller, response, writeLead } = setUp({
        leadViewResult: { ok: false, retryable: false, code: 'lead_not_found', reason: 'x' },
        partnerRequestTenants: [TENANT_A],
      });

      await expect(
        controller.receive(request(partnerEvent('partner_requested', { customer })), response),
      ).rejects.toMatchObject({ status: 503 });
      expect(writeLead).not.toHaveBeenCalled();
    });

    it('refuses a view that names another customer', async () => {
      const { controller, response } = setUp({
        leadViewResult: partnerView({ customer: customer.replace('5b1f', '6b1f') }),
        partnerRequestTenants: [TENANT_A],
      });

      await expect(
        controller.receive(request(partnerEvent('partner_requested', { customer })), response),
      ).rejects.toMatchObject({ status: 422, message: 'customer_mismatch' });
    });
  });

  it('tries a closing again while the view of the closed lead does not carry it', async () => {
    const closing = { note: 'x', closed_at: '2026-12-29T10:00:00.000Z', do_not_contact: false };
    const deliver = (name: string, view: Partial<LeadView>) => {
      const context = setUp({ leadViewResult: { ok: true, view: { ...leadView(), ...view } } });
      const body = { ...leadEventBody(), type: `com.example.booking.lead.${name}` };

      return { ...context, answer: context.controller.receive(request(body), context.response) };
    };

    const old = deliver('closed', { status: 'closed' });

    await expect(old.answer).rejects.toMatchObject({ status: 503 });
    expect(old.writeLead).not.toHaveBeenCalled();

    // Told of the closing, told there is none, no longer closed, or another
    // event of the lead: written.
    for (const { answer } of [
      deliver('closed', { status: 'closed', closing }),
      deliver('closed', { status: 'closed', closing: null }),
      deliver('closed', { status: 'open' }),
      deliver('closed', { status: 'converted' }),
      deliver('agreement_opened', { status: 'closed' }),
    ]) {
      await expect(answer).resolves.toMatchObject({ status: 'written' });
    }
  });

  it('acknowledges and drops lead events while no lead prefix is configured', async () => {
    const { controller, response, readLead } = setUp({ leadTypePrefix: null });

    await expect(controller.receive(request(leadEventBody()), response)).resolves.toEqual({ status: 'ignored' });
    expect(response.status).toHaveBeenCalledWith(202);
    expect(readLead).not.toHaveBeenCalled();
  });

  it('has a closed lead sent again while no lead prefix is configured', async () => {
    const { controller, response, readLead } = setUp({ leadTypePrefix: null });
    const closed = { ...leadEventBody(), type: 'com.example.booking.lead.closed' };

    await expect(controller.receive(request(closed), response)).rejects.toMatchObject({ status: 503 });
    expect(readLead).not.toHaveBeenCalled();
    // Another service's event is not this server's to act on.
    await expect(
      controller.receive(request({ ...closed, source: 'https://other.example.test' }), response),
    ).resolves.toEqual({ status: 'ignored' });
  });
});

describe('readEventBody', () => {
  const big = 'x'.repeat(64 * 1024 + 1);

  it('bounds a body the JSON parser already read, by its raw bytes', async () => {
    await expect(readEventBody(request({ padding: big }))).rejects.toMatchObject({ status: 413 });
  });

  it('bounds a pre-parsed body without raw bytes', async () => {
    const parsedOnly = { headers: {}, body: { padding: big } } as unknown as Request;

    await expect(readEventBody(parsedOnly)).rejects.toMatchObject({ status: 413 });
  });

  it('reads and bounds an unparsed CloudEvents stream', async () => {
    const small = Object.assign(Readable.from([Buffer.from(JSON.stringify(event()))]), {
      headers: {},
    }) as unknown as Request;

    await expect(readEventBody(small)).resolves.toEqual(event());

    const large = Object.assign(Readable.from([Buffer.from(big)]), {
      headers: {},
    }) as unknown as Request;

    await expect(readEventBody(large)).rejects.toMatchObject({ status: 413 });
  });

  it('answers 400 for a body that is not JSON', async () => {
    const notJson = { headers: {}, rawBody: Buffer.from('not json'), body: {} } as unknown as Request;

    await expect(readEventBody(notJson)).rejects.toMatchObject({ status: 400 });
  });
});
