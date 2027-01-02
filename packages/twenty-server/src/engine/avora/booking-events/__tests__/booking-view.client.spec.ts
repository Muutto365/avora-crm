import {
  allowedAdminUrl,
  BookingViewClient,
  BookingViewConfigError,
  bookingViewUrl,
  isCalendarDate,
  parseBookingView,
  parseBookingViewClients,
  parseLeadView,
  type BookingViewTenantConfig,
} from 'src/engine/avora/booking-events/booking-view.client';

const TENANT = '1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const REFERENCE = `booking:${TENANT}:booking/moving/22222222-2222-2222-2222-222222222222`;

const config: BookingViewTenantConfig = {
  tenantId: TENANT,
  viewUrl: 'https://booking.example.test/api/internal/v1/crm/bookings',
  tokenUrl: 'https://id.example.test/token',
  clientId: 'crm',
  clientSecretFile: '/run/secrets/crm',
  adminHosts: ['admin.example.test'],
};

const viewBody = (overrides: Record<string, unknown> = {}) => ({
  booking: REFERENCE,
  module: 'moving',
  status: 'confirmed',
  contact: { name: 'Testi', email: 'testi@example.test', phone: null, phone_as_typed: null },
  move_date: '2027-03-01',
  admin_url: 'https://admin.example.test/bookings/1?vertical=garbage',
  ux_session: 'analytics:x:session/1',
  ...overrides,
});

const jsonResponse = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const makeClient = (viewResponse: () => Response) => {
  const calls: string[] = [];
  const fetchFunction = jest.fn(async (url: string | URL | Request) => {
    const target = String(url);

    calls.push(target);

    return target === config.tokenUrl
      ? jsonResponse(200, { access_token: 'access', expires_in: 300 })
      : viewResponse();
  }) as unknown as typeof fetch;
  const client = new BookingViewClient(config, fetchFunction, () => 1_800_000_000_000, () => 'secret');

  return { client, calls };
};

describe('BookingViewClient', () => {
  it('builds the URL from the module and an encoded id, and drops what the CRM must not keep', async () => {
    const { client, calls } = makeClient(() => jsonResponse(200, viewBody()));

    const result = await client.read('moving', '22222222-2222-2222-2222-222222222222');

    expect(calls[1]).toBe(
      'https://booking.example.test/api/internal/v1/crm/bookings/moving/22222222-2222-2222-2222-222222222222',
    );
    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.view.admin_url).toBe('https://admin.example.test/bookings/1?vertical=garbage');
      expect(result.view).not.toHaveProperty('ux_session');
    }

    expect(bookingViewUrl(config.viewUrl, 'removal', 'a/b')).toBe(`${config.viewUrl}/removal/a%2Fb`);
  });

  it('strips invisible characters from the phone number', async () => {
    const { client } = makeClient(() =>
      jsonResponse(200, viewBody({
        contact: {
          name: 'Testi',
          email: 'testi@example.test',
          phone: '+358\u200b40\u202e1234567\u0007',
          phone_as_typed: null,
        },
      })),
    );

    const result = await client.read('moving', '22222222-2222-2222-2222-222222222222');

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.view.contact.phone).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/);
      expect(result.view.contact.phone).toBe('+358401234567');
    }
  });

  it('treats 404 as final and other failures as retryable', async () => {
    expect(await makeClient(() => jsonResponse(404, {})).client.read('moving', '1')).toEqual({
      ok: false,
      retryable: false,
      code: 'booking_not_found',
      reason: 'view answered 404',
    });
    expect(await makeClient(() => jsonResponse(503, {})).client.read('moving', '1')).toMatchObject({
      ok: false,
      retryable: true,
    });
    expect(await makeClient(() => jsonResponse(401, {})).client.read('moving', '1')).toMatchObject({
      ok: false,
      retryable: true,
    });
    expect(await makeClient(() => jsonResponse(403, {})).client.read('moving', '1')).toEqual({
      ok: false,
      retryable: false,
      code: 'view_forbidden',
      reason: 'view answered 403',
    });
  });

  it('treats a body that is not JSON, or an invalid move date, as final', async () => {
    expect(await makeClient(() => jsonResponse(200, '<html>')).client.read('moving', '1')).toMatchObject({
      ok: false,
      retryable: false,
      code: 'view_malformed',
    });
    expect(
      await makeClient(() => jsonResponse(200, viewBody({ move_date: 'next week' }))).client.read('moving', '1'),
    ).toMatchObject({ ok: false, retryable: false, code: 'view_malformed' });
    expect(
      await makeClient(() => jsonResponse(200, viewBody({ move_date: '2026-02-31' }))).client.read('moving', '1'),
    ).toMatchObject({ ok: false, retryable: false, code: 'view_malformed' });
  });

  it('reuses its token until it nears expiry', async () => {
    const { client, calls } = makeClient(() => jsonResponse(200, viewBody()));

    await client.read('moving', '1');
    await client.read('moving', '2');

    expect(calls.filter((url) => url === config.tokenUrl)).toHaveLength(1);
  });

  it('never follows a redirect from the view or the token endpoint', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const fetchFunction = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init });

      return String(url) === config.tokenUrl
        ? jsonResponse(200, { access_token: 'access', expires_in: 300 })
        : jsonResponse(200, viewBody());
    }) as unknown as typeof fetch;
    const client = new BookingViewClient(config, fetchFunction, () => 1_800_000_000_000, () => 'secret');

    await client.read('moving', '1');

    const token = seen.find((call) => call.url === config.tokenUrl);
    const view = seen.find((call) => call.url !== config.tokenUrl);

    // The token request carries the client secret: a 307/308 must not re-send it.
    expect(token?.init?.redirect).toBe('error');
    // The view request carries the bearer token and personal data.
    expect(view?.init?.redirect).toBe('error');
  });

  it.each([
    ['the token endpoint', true],
    ['the view', false],
  ])('treats a redirect refused by fetch at %s as a retryable failed read', async (_where, atToken) => {
    const fetchFunction = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const isToken = String(url) === config.tokenUrl;

      if (isToken === atToken && init?.redirect === 'error') {
        // What fetch does with redirect: 'error' when the answer is a 3xx.
        throw new TypeError('fetch failed: unexpected redirect');
      }

      return isToken
        ? jsonResponse(200, { access_token: 'access', expires_in: 300 })
        : jsonResponse(200, viewBody());
    }) as unknown as typeof fetch;
    const client = new BookingViewClient(config, fetchFunction, () => 1_800_000_000_000, () => 'secret');

    const result = await client.read('moving', '1');

    expect(result).toMatchObject({ ok: false, retryable: true, reason: atToken ? 'token' : 'unreachable' });
  });
});

describe('admin links', () => {
  it('keeps only https links on an allowed host without credentials or other parameters', () => {
    const hosts = ['admin.example.test'];

    expect(allowedAdminUrl('https://admin.example.test/b/1', hosts)).toBe('https://admin.example.test/b/1');
    expect(allowedAdminUrl('http://admin.example.test/b/1', hosts)).toBeNull();
    expect(allowedAdminUrl('https://evil.example/b/1', hosts)).toBeNull();
    expect(allowedAdminUrl('https://user:pass@admin.example.test/b/1', hosts)).toBeNull();
    expect(allowedAdminUrl('https://admin.example.test/b/1?token=abc', hosts)).toBeNull();
    expect(allowedAdminUrl('https://admin.example.test/b/1#t=abc', hosts)).toBeNull();
    expect(allowedAdminUrl('not a url', hosts)).toBeNull();
  });
});

describe('parseBookingView', () => {
  it('accepts only real calendar dates', () => {
    expect(isCalendarDate('2028-02-29')).toBe(true);
    expect(isCalendarDate('2027-02-29')).toBe(false);
    expect(isCalendarDate('2026-02-31')).toBe(false);
    expect(isCalendarDate('2026-13-01')).toBe(false);
    expect(isCalendarDate('2026-1-01')).toBe(false);
  });

  it('refuses another module and accepts a missing date', () => {
    expect(parseBookingView(viewBody({ module: 'garbage' }))).toBeUndefined();
    expect(parseBookingView(viewBody({ move_date: null }))?.move_date).toBeNull();
  });
});

describe('parseBookingViewClients', () => {
  const entry = {
    tenant_id: TENANT,
    view_url: config.viewUrl,
    token_url: config.tokenUrl,
    client_id: 'crm',
    client_secret_file: '/run/secrets/crm',
    admin_hosts: ['Admin.Example.Test'],
  };

  it('reads one entry per tenant', () => {
    const configs = parseBookingViewClients(
      { AVORA_BOOKING_VIEW_CLIENTS: JSON.stringify([entry]) },
      () => 'secret',
    );

    expect(configs.get(TENANT)).toEqual({ ...config, adminHosts: ['admin.example.test'] });
    expect(parseBookingViewClients({}, () => 'secret').size).toBe(0);
  });

  it('refuses a malformed setting', () => {
    for (const value of [
      'not json',
      JSON.stringify({}),
      JSON.stringify([{ ...entry, tenant_id: 'tenant-zero' }]),
      JSON.stringify([{ ...entry, view_url: 'http://booking.example.test' }]),
      JSON.stringify([entry, entry]),
    ]) {
      expect(() =>
        parseBookingViewClients({ AVORA_BOOKING_VIEW_CLIENTS: value }, () => 'secret'),
      ).toThrow(BookingViewConfigError);
    }
  });

  it('takes http to a cluster Service name only when AVORA_BOOKING_VIEW_ALLOW_CLUSTER_HTTP=true', () => {
    const clusterView = 'http://booking.booking.svc.cluster.local:8000/api/internal/v1/crm/bookings';
    const clusterLeads = 'http://booking.booking.svc:8000/api/internal/v1/crm/leads';
    const parse = (extra: Record<string, unknown>, allow?: string) =>
      parseBookingViewClients(
        {
          AVORA_BOOKING_VIEW_CLIENTS: JSON.stringify([{ ...entry, ...extra }]),
          ...(allow !== undefined ? { AVORA_BOOKING_VIEW_ALLOW_CLUSTER_HTTP: allow } : {}),
        },
        () => 'secret',
      );

    const configs = parse({ view_url: clusterView, lead_view_url: clusterLeads }, 'true');

    expect(configs.get(TENANT)?.viewUrl).toBe(clusterView);
    expect(configs.get(TENANT)?.leadViewUrl).toBe(clusterLeads);

    // Off (absent or "false"): https only, as before.
    expect(() => parse({ view_url: clusterView })).toThrow('view_url must use https');
    expect(() => parse({ view_url: clusterView }, 'false')).toThrow('view_url must use https');
    expect(() => parse({ lead_view_url: clusterLeads }, 'false')).toThrow('lead_view_url');

    // On: still never a public name, and never the token endpoint.
    for (const extra of [
      { view_url: 'http://booking.example.test/api' },
      { view_url: 'http://booking.svc.example.test/api' },
      { view_url: 'http://a.b.c.svc.cluster.local/api' },
      // The pattern is anchored at the end: a public name that merely
      // contains a Service-shaped prefix is refused.
      { view_url: 'http://x.y.svc.example.test/api' },
      { view_url: 'http://x.y.svc.cluster.local.example.test/api' },
      { lead_view_url: 'http://x.y.svc.cluster.local.example.test/leads' },
      { lead_view_url: 'http://booking.example.test/leads' },
      { token_url: 'http://keycloak.keycloak.svc.cluster.local:8080/token' },
    ]) {
      expect(() => parse(extra, 'true')).toThrow('must use https');
    }

    // No credentials in any URL.
    expect(() =>
      parse({ view_url: 'http://u:p@booking.booking.svc.cluster.local:8000/api' }, 'true'),
    ).toThrow('may not carry credentials');

    // With the flag off too, and on https and the token URL.
    expect(() => parse({ view_url: 'https://u:p@booking.example.test/api' })).toThrow(
      'may not carry credentials',
    );
    expect(() => parse({ view_url: 'https://u@booking.example.test/api' }, 'false')).toThrow(
      'may not carry credentials',
    );
    expect(() => parse({ token_url: 'https://u:p@id.example.test/token' })).toThrow(
      'may not carry credentials',
    );
  });

  it('refuses a malformed AVORA_BOOKING_VIEW_ALLOW_CLUSTER_HTTP', () => {
    for (const value of ['yes', '1', 'TRUE']) {
      expect(() =>
        parseBookingViewClients(
          {
            AVORA_BOOKING_VIEW_CLIENTS: JSON.stringify([entry]),
            AVORA_BOOKING_VIEW_ALLOW_CLUSTER_HTTP: value,
          },
          () => 'secret',
        ),
      ).toThrow('AVORA_BOOKING_VIEW_ALLOW_CLUSTER_HTTP');
    }
  });

  it('refuses admin_hosts that are not an array of host names', () => {
    for (const adminHosts of [
      'admin.example.test',
      [1],
      [''],
      {},
      ['https://admin.example.test'],
      ['*.example.test'],
      ['admin.example.test:8443'],
      ['admin.example.test/path'],
      ['-admin.example.test'],
    ]) {
      expect(() =>
        parseBookingViewClients(
          { AVORA_BOOKING_VIEW_CLIENTS: JSON.stringify([{ ...entry, admin_hosts: adminHosts }]) },
          () => 'secret',
        ),
      ).toThrow('admin_hosts');
    }
  });

  it('checks the client secret file at boot, without echoing it', () => {
    const value = JSON.stringify([entry]);
    const missing = () => {
      throw new Error('ENOENT: secret-value-should-not-appear');
    };

    expect(() => parseBookingViewClients({ AVORA_BOOKING_VIEW_CLIENTS: value }, missing)).toThrow(
      'client_secret_file is missing or unreadable',
    );
    expect(() => parseBookingViewClients({ AVORA_BOOKING_VIEW_CLIENTS: value }, () => '')).toThrow(
      'client_secret_file is empty',
    );

    try {
      parseBookingViewClients({ AVORA_BOOKING_VIEW_CLIENTS: value }, missing);
    } catch (error) {
      expect(String(error)).not.toContain('secret-value-should-not-appear');
    }
  });
});

describe('leads', () => {
  const LEAD = `booking:${TENANT}:lead/moving/3f0c7a52-9d1e-4b6a-8c2f-5e7d9a1b4c30`;
  const leadBody = (overrides: Record<string, unknown> = {}) => ({
    lead: LEAD,
    module: 'moving',
    status: 'open',
    booking: null,
    contact: { name: 'Testi', email: 'testi@example.test', phone: '+358\u200b401234567' },
    move_date: '2027-03-01',
    quoted_price: { amount: '363.95', currency: 'EUR' },
    route: { from_city: 'Jyväskylä', to_city: 'Tampere' },
    size: '2 rooms · 45 m²',
    has_additional_details: true,
    open_count: 2,
    ...overrides,
  });
  const leadClient = (leadViewUrl: string | undefined, viewResponse: () => Response) => {
    const calls: string[] = [];
    const leadConfig = { ...config, ...(leadViewUrl !== undefined ? { leadViewUrl } : {}) };
    const fetchFunction = jest.fn(async (url: string | URL | Request) => {
      const target = String(url);

      calls.push(target);

      return target === config.tokenUrl
        ? jsonResponse(200, { access_token: 'access', expires_in: 300 })
        : viewResponse();
    }) as unknown as typeof fetch;

    return {
      client: new BookingViewClient(leadConfig, fetchFunction, () => 1_800_000_000_000, () => 'secret'),
      calls,
    };
  };
  const LEAD_URL = 'https://booking.example.test/api/internal/v1/crm/leads';

  it('reads a lead from the tenant\'s lead view', async () => {
    const { client, calls } = leadClient(LEAD_URL, () => jsonResponse(200, leadBody()));

    const result = await client.readLead('moving', '3f0c7a52-9d1e-4b6a-8c2f-5e7d9a1b4c30');

    expect(calls[1]).toBe(`${LEAD_URL}/moving/3f0c7a52-9d1e-4b6a-8c2f-5e7d9a1b4c30`);
    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.view).toMatchObject({ lead: LEAD, status: 'open', open_count: 2 });
      expect(result.view.contact.phone).toBe('+358401234567');
    }
  });

  it('is final without a lead view, for an unknown lead and for a malformed one', async () => {
    const none = await leadClient(undefined, () => jsonResponse(200, leadBody())).client.readLead('moving', 'x');

    expect(none).toMatchObject({ ok: false, retryable: false, code: 'no_lead_view_for_tenant' });

    const missing = await leadClient(LEAD_URL, () => jsonResponse(404, {})).client.readLead('moving', 'x');

    expect(missing).toMatchObject({ ok: false, retryable: false, code: 'lead_not_found' });

    for (const body of [leadBody({ lead: 'booking:x:lead/moving/digest' }), leadBody({ status: 'won' })]) {
      const malformed = await leadClient(LEAD_URL, () => jsonResponse(200, body)).client.readLead('moving', 'x');

      expect(malformed).toMatchObject({ ok: false, retryable: false, code: 'view_malformed' });
    }

    expect(parseLeadView(leadBody({ move_date: '2026-02-31' }))).toBeUndefined();
  });

  it('reads a partner’s request without the person moved', () => {
    const customer = 'crm:1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d:company/5b1f0c7e-2a3d-4e5f-8a9b-0c1d2e3f4a5b';
    const partner = { kind: 'partner_request', customer, marketing_consent: 'granted' };
    const view = parseLeadView(leadBody(partner));

    expect(view).toMatchObject({
      kind: 'partner_request',
      customer,
      contact: { name: null, email: null, phone: null },
      marketing_consent: null,
      move_date: '2027-03-01',
    });
    expect(JSON.stringify(view)).not.toContain('esti');
    expect(parseLeadView(leadBody({ ...partner, customer: undefined }))).toMatchObject({
      kind: 'partner_request',
      customer: null,
      contact: { email: null },
    });
    expect(parseLeadView(leadBody({ ...partner, customer: 'Testi Oy' }))).toBeUndefined();
    expect(parseLeadView(leadBody({ partner_request: true }))).toMatchObject({
      kind: 'partner_request',
      contact: { email: null },
    });
    expect(parseLeadView(leadBody({ partner_request: false }))?.contact.email).toBe('testi@example.test');
    expect(parseLeadView(leadBody({ partner_request: 'yes' }))).toBeUndefined();
  });

  it('reads whose booking it is, when the customer is a partner', () => {
    const customer = 'crm:1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d:company/5b1f0c7e-2a3d-4e5f-8a9b-0c1d2e3f4a5b';
    const bookingBody = (value?: unknown) => ({
      booking: 'booking:x:booking/moving/1',
      module: 'moving',
      contact: { name: 'Testi', email: 'testi@example.test', phone: '1', phone_as_typed: '1' },
      ...(value === undefined ? {} : { customer: value }),
    });

    expect(parseBookingView(bookingBody(customer))?.customer).toBe(customer);
    expect(parseBookingView(bookingBody())?.customer).toBeNull();
    expect(parseBookingView(bookingBody('Testi Oy'))).toBeUndefined();
  });

  it('reads how a lead was closed, and nothing from a service that does not say', () => {
    const closing = {
      outcome: 'lost',
      note: 'Went elsewhere\nAsked twice',
      closed_at: '2026-12-29T12:00:00.123456+02:00',
      do_not_contact: true,
    };

    expect(parseLeadView(leadBody({ closing }))?.closing).toEqual({
      note: closing.note,
      closed_at: '2026-12-29T10:00:00.123Z',
      do_not_contact: true,
    });
    expect(parseLeadView(leadBody({ closing: null }))?.closing).toBeNull();
    expect(parseLeadView(leadBody())).not.toHaveProperty('closing');
    expect(parseLeadView(leadBody({ closing: { ...closing, closed_at: 'soon' } }))).toBeUndefined();
    expect(parseLeadView(leadBody({ closing: 'lost' }))).toBeUndefined();
    expect(parseLeadView(leadBody({ closing: { ...closing, note: null } }))?.closing?.note).toBeNull();

    for (const malformed of [
      { do_not_contact: undefined },
      { do_not_contact: null },
      { do_not_contact: 'true' },
      { note: undefined },
      { note: 7 },
    ]) {
      expect(parseLeadView(leadBody({ closing: { ...closing, ...malformed } }))).toBeUndefined();
    }
  });

  it('reads marketing consent only as the booking service states it', () => {
    for (const state of ['granted', 'denied', 'not_asked']) {
      expect(parseLeadView(leadBody({ marketing_consent: state }))?.marketing_consent).toBe(state);
    }

    for (const other of [undefined, null, true, 'yes']) {
      expect(parseLeadView(leadBody({ marketing_consent: other }))?.marketing_consent).toBeNull();
    }
  });

  it('reads a booking view\'s lead, and refuses the whole view when the lead is malformed', async () => {
    expect(parseBookingView(viewBody({ lead: LEAD }))?.lead).toBe(LEAD);
    expect(parseBookingView(viewBody())?.lead).toBeNull();
    expect(parseBookingView(viewBody({ lead: null }))?.lead).toBeNull();
    expect(parseBookingView(viewBody({ lead: 'some-digest' }))).toBeUndefined();
    expect(parseBookingView(viewBody({ lead: 42 }))).toBeUndefined();

    const { client } = makeClient(() => jsonResponse(200, viewBody({ lead: 'some-digest' })));

    await expect(client.read('moving', '22222222-2222-2222-2222-222222222222')).resolves.toMatchObject({
      ok: false,
      retryable: false,
      code: 'view_malformed',
    });
  });

  it('reads an optional https lead_view_url per tenant', () => {
    const entry = {
      tenant_id: TENANT,
      view_url: 'https://booking.example.test/api/internal/v1/crm/bookings',
      token_url: 'https://id.example.test/token',
      client_id: 'crm',
      client_secret_file: '/run/secrets/crm',
    };
    const parse = (extra: Record<string, unknown>) =>
      parseBookingViewClients(
        { AVORA_BOOKING_VIEW_CLIENTS: JSON.stringify([{ ...entry, ...extra }]) },
        () => 'secret',
      );

    expect(parse({}).get(TENANT)?.leadViewUrl).toBeUndefined();
    expect(parse({ lead_view_url: `${LEAD_URL}/` }).get(TENANT)?.leadViewUrl).toBe(LEAD_URL);
    expect(() => parse({ lead_view_url: 'http://booking.example.test/leads' })).toThrow('lead_view_url');
  });
});

describe('business removal requests in the lead view', () => {
  const LEAD = `booking:${TENANT}:lead/removal/7c2e9a10-4b3d-4f6e-9a1b-2c3d4e5f6a7b`;
  const body = (overrides: Record<string, unknown> = {}) => ({
    lead: LEAD,
    kind: 'b2b_request',
    module: 'removal',
    status: 'open',
    booking: null,
    company: { name: 'Testi Oy', business_id: '1572860-0' },
    contact: { name: 'Testi Henkilö', email: 'yritys@example.test', phone: '040 123 4567' },
    move_date: '2027-01-20',
    quoted_price: null,
    price_range: { low: '300', high: '450', currency: 'EUR', vat_included: false },
    inspection: { date: '2027-01-12', window: 'aamupaiva' },
    route: { from_city: 'Jyväskylä', to_city: null },
    size: '120 m²',
    ...overrides,
  });

  it('reads the company, the price range and the inspection', () => {
    expect(parseLeadView(body())).toMatchObject({
      kind: 'b2b_request',
      status: 'open',
      company: { name: 'Testi Oy', business_id: '1572860-0' },
      price_range: { low: '300', high: '450', currency: 'EUR', vat_included: false },
      inspection: { date: '2027-01-12', window: 'aamupaiva' },
    });
    expect(parseLeadView(body({ status: 'closed' }))?.status).toBe('closed');
  });

  it('refuses an impossible inspection date or an unknown status, and reads an unknown kind as none', () => {
    expect(parseLeadView(body({ inspection: { date: '2027-02-30', window: 'aamupaiva' } }))).toBeUndefined();
    expect(parseLeadView(body({ status: 'won' }))).toBeUndefined();
    expect(parseLeadView(body({ kind: 'other' }))?.kind).toBeNull();
  });
});
