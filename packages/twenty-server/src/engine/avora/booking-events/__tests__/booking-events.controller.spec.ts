import { Readable } from 'stream';

import { type Request, type Response } from 'express';
import { type Repository } from 'typeorm';

import { type BookingCrmWriterService } from 'src/engine/avora/booking-events/booking-crm-writer.service';
import {
  BookingEventsController,
  type BookingEventsSettings,
  readEventBody,
} from 'src/engine/avora/booking-events/booking-events.controller';
import { type BookingViewResult } from 'src/engine/avora/booking-events/booking-view.client';
import { type ServiceVerificationResult } from 'src/engine/avora/booking-events/service-token.verifier';
import { type WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';

const TENANT_A = '1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const TENANT_B = '7a8b9c0d-1e2f-4a3b-9c5d-6e7f8a9b0c1d';
const BOOKING_ID = '22222222-2222-2222-2222-222222222222';
const reference = (tenant: string) => `booking:${tenant}:booking/moving/${BOOKING_ID}`;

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
}: {
  verification?: ServiceVerificationResult;
  viewResult?: BookingViewResult;
  hasViewClient?: boolean;
  workspace?: { id: string } | null;
  writerError?: Error;
} = {}) => {
  const read = jest.fn().mockResolvedValue(viewResult);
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
    viewClients: { forTenant: jest.fn(() => (hasViewClient ? { read } : undefined)) },
    typePrefix: 'com.example.booking.booking.',
  } as unknown as BookingEventsSettings;
  const findOne = jest.fn().mockResolvedValue(workspace);
  const controller = new BookingEventsController(
    { findOne } as unknown as Repository<WorkspaceEntity>,
    { write } as unknown as BookingCrmWriterService,
    settings,
  );
  const response = { status: jest.fn() } as unknown as Response;

  return { controller, response, read, write, findOne, settings };
};

describe('BookingEventsController', () => {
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
    expect(write).toHaveBeenCalledWith('workspace-a', expect.anything(), view());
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
