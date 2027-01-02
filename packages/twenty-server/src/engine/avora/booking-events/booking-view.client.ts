import { readFileSync } from 'fs';

import { isDefined } from 'twenty-shared/utils';

import {
  type BookingModule,
  INVISIBLE_CHARACTERS,
  isUuid,
  type LeadEvent,
  parseCompanyReference,
  parseLeadReference,
} from 'src/engine/avora/booking-events/booking-event.util';

// A DNS host name: dot-separated labels of letters, digits and inner hyphens.
const HOST_NAME_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

// A phone number reaches the Person record and the notes: invisible
// characters are removed (not spaced, as in names: a number has no words).
const phoneOrNull = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }

  const stripped = value.replace(INVISIBLE_CHARACTERS, '').trim();

  return stripped.length > 0 ? stripped : null;
};

// The booking service's view of one booking, read with this server's own
// client-credentials token from the identity provider. The booking service
// answers only service accounts it lists, and only for the token's tenant,
// so each tenant has its own credentials (AVORA_BOOKING_VIEW_CLIENTS).
export type BookingView = {
  booking: string;
  module: BookingModule;
  status: string | null;
  contact: {
    name: string | null;
    email: string | null;
    phone: string | null;
    phone_as_typed: string | null;
  };
  move_date: string | null;
  arrival: string | null;
  quoted_price: { amount: string; currency: string } | null;
  route: { from_city: string | null; to_city: string | null } | null;
  size: string | null;
  has_additional_details: boolean | null;
  source: string | null;
  cancellation_reason: string | null;
  admin_url: string | null;
  // The lead the booking converted from, kept by the booking service for
  // good: a booking event writes to that lead's opportunity.
  lead: string | null;
  // The CRM company that is the customer, when it is not the contact: a
  // partner's booking, whose contact is only the person moved.
  customer?: string | null;
};

// How a person closed a lead. The note lives on the customer's record here;
// the event that reports the closing never carries it.
export type LeadClosing = {
  note: string | null;
  closed_at: string;
  // The customer asked not to be contacted.
  do_not_contact: boolean;
};

// The same contact and sales summary for a lead, before any booking exists.
// A business removal request (kind `b2b_request`) adds its company, the
// price range and the inspection the business asked for.
export type LeadView = {
  lead: string;
  kind: 'agreement' | 'b2b_request' | 'partner_request' | null;
  module: BookingModule;
  status: 'open' | 'converted' | 'closed';
  // The booking the lead converted to, when it did.
  booking: string | null;
  contact: { name: string | null; email: string | null; phone: string | null };
  move_date: string | null;
  quoted_price: { amount: string; currency: string } | null;
  route: { from_city: string | null; to_city: string | null } | null;
  size: string | null;
  has_additional_details: boolean | null;
  open_count: number | null;
  // Whether the customer allowed marketing, as the booking service holds it;
  // null when it does not say. A lead is never consent by itself.
  marketing_consent: 'granted' | 'denied' | 'not_asked' | null;
  company: { name: string | null; business_id: string | null } | null;
  price_range: { low: string; high: string; currency: string; vat_included: boolean } | null;
  inspection: { date: string; window: string | null } | null;
  // null: the lead is not closed. Absent: a booking service that does not say.
  closing?: LeadClosing | null;
  // The CRM company that is the customer of a partner's request.
  customer?: string | null;
};

type FailedRead =
  | { ok: false; retryable: true; reason: string }
  | { ok: false; retryable: false; code: string; reason: string };

// `code` is the error code the receiver answers with when not retryable.
export type BookingViewResult = { ok: true; view: BookingView } | FailedRead;

export type LeadViewResult = { ok: true; view: LeadView } | FailedRead;

export type BookingViewTenantConfig = {
  tenantId: string;
  viewUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecretFile: string;
  adminHosts: string[];
  // Where the tenant's leads are read; without it, lead events are final.
  leadViewUrl?: string;
};

export class BookingViewConfigError extends Error {}

const REQUEST_TIMEOUT_MS = 10_000;
const TOKEN_EXPIRY_MARGIN_MS = 30_000;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
// The only query parameter an admin link may carry.
const ADMIN_URL_QUERY_KEYS = new Set(['vertical']);

const MALFORMED = {
  ok: false,
  retryable: false,
  code: 'view_malformed',
  reason: 'view is malformed',
} as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const stringOrNull = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

const requireString = (index: number, entry: Record<string, unknown>, key: string): string => {
  const value = entry[key];

  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BookingViewConfigError(`AVORA_BOOKING_VIEW_CLIENTS entry ${index}: ${key} is required`);
  }

  return value.trim();
};

// A Kubernetes Service name inside the cluster: <service>.<namespace>.svc
// or the same under .svc.cluster.local.
const CLUSTER_SERVICE_HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.svc(?:\.cluster\.local)?$/;

const requireHttpsUrl = (
  index: number,
  entry: Record<string, unknown>,
  key: string,
  allowClusterHttp = false,
): string => {
  const value = requireString(index, entry, key);
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new BookingViewConfigError(`AVORA_BOOKING_VIEW_CLIENTS entry ${index}: ${key} is not a URL`);
  }

  const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const isClusterService =
    allowClusterHttp && CLUSTER_SERVICE_HOST_PATTERN.test(url.hostname);

  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (isLoopback || isClusterService))) {
    throw new BookingViewConfigError(
      `AVORA_BOOKING_VIEW_CLIENTS entry ${index}: ${key} must use https` +
        (allowClusterHttp
          ? ' (http only on loopback or a cluster Service name)'
          : ''),
    );
  }

  if (url.username !== '' || url.password !== '') {
    throw new BookingViewConfigError(
      `AVORA_BOOKING_VIEW_CLIENTS entry ${index}: ${key} may not carry credentials`,
    );
  }

  return value.replace(/\/+$/, '');
};

// AVORA_BOOKING_VIEW_ALLOW_CLUSTER_HTTP=true lets view_url and lead_view_url
// (never token_url, where the client secret goes) use plain http to a
// Kubernetes Service name (<service>.<namespace>.svc[.cluster.local]), for a
// booking service reached inside the cluster only, as
// AVORA_OIDC_ALLOW_HTTP_JWKS does for the key set. Absent or "false": https
// only. Any other value stops boot.
const parseAllowClusterHttp = (env: Record<string, string | undefined>): boolean => {
  const raw = env.AVORA_BOOKING_VIEW_ALLOW_CLUSTER_HTTP?.trim();

  if (raw === undefined || raw.length === 0 || raw === 'false') {
    return false;
  }

  if (raw === 'true') {
    return true;
  }

  throw new BookingViewConfigError('AVORA_BOOKING_VIEW_ALLOW_CLUSTER_HTTP must be "true" or "false"');
};

// One entry per tenant whose booking service this server reads:
// [{"tenant_id", "view_url", "token_url", "client_id", "client_secret_file",
// "admin_hosts": ["admin.example.com"], "lead_view_url" (optional)}].
// Absent: no tenant has credentials.
// Present but invalid: the server does not start.
const readSecretFile = (path: string): string => readFileSync(path, 'utf8').trim();

// The secret is checked at boot (it exists, is readable and is not empty)
// and read again on every token renewal, so rotation needs no restart. Its
// value is never logged or kept here.
const assertSecretFile = (
  index: number,
  path: string,
  readSecret: (path: string) => string,
): void => {
  let secret: string;

  try {
    secret = readSecret(path);
  } catch {
    throw new BookingViewConfigError(
      `AVORA_BOOKING_VIEW_CLIENTS entry ${index}: client_secret_file is missing or unreadable`,
    );
  }

  if (secret.length === 0) {
    throw new BookingViewConfigError(
      `AVORA_BOOKING_VIEW_CLIENTS entry ${index}: client_secret_file is empty`,
    );
  }
};

export const parseBookingViewClients = (
  env: Record<string, string | undefined>,
  readSecret: (path: string) => string = readSecretFile,
): Map<string, BookingViewTenantConfig> => {
  const raw = env.AVORA_BOOKING_VIEW_CLIENTS?.trim();
  const configs = new Map<string, BookingViewTenantConfig>();
  const allowClusterHttp = parseAllowClusterHttp(env);

  if (raw === undefined || raw.length === 0) {
    return configs;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BookingViewConfigError('AVORA_BOOKING_VIEW_CLIENTS is not valid JSON');
  }

  if (!Array.isArray(parsed)) {
    throw new BookingViewConfigError('AVORA_BOOKING_VIEW_CLIENTS must be a JSON array');
  }

  parsed.forEach((entry: unknown, index: number) => {
    if (!isRecord(entry)) {
      throw new BookingViewConfigError(`AVORA_BOOKING_VIEW_CLIENTS entry ${index} is not an object`);
    }

    const tenantId = entry.tenant_id;

    if (!isUuid(tenantId)) {
      throw new BookingViewConfigError(
        `AVORA_BOOKING_VIEW_CLIENTS entry ${index}: tenant_id must be a lowercase UUID`,
      );
    }

    if (configs.has(tenantId)) {
      throw new BookingViewConfigError(`AVORA_BOOKING_VIEW_CLIENTS lists tenant ${tenantId} twice`);
    }

    const rawAdminHosts = entry.admin_hosts ?? [];

    // Plain host names only: no scheme, port, path or wildcard.
    if (
      !Array.isArray(rawAdminHosts) ||
      !rawAdminHosts.every(
        (host) => typeof host === 'string' && HOST_NAME_PATTERN.test(host),
      )
    ) {
      throw new BookingViewConfigError(
        `AVORA_BOOKING_VIEW_CLIENTS entry ${index}: admin_hosts must be an array of host names`,
      );
    }

    const adminHosts = rawAdminHosts as string[];
    const clientSecretFile = requireString(index, entry, 'client_secret_file');

    assertSecretFile(index, clientSecretFile, readSecret);

    configs.set(tenantId, {
      tenantId,
      viewUrl: requireHttpsUrl(index, entry, 'view_url', allowClusterHttp),
      tokenUrl: requireHttpsUrl(index, entry, 'token_url'),
      clientId: requireString(index, entry, 'client_id'),
      clientSecretFile,
      adminHosts: adminHosts.map((host) => host.toLowerCase()),
      ...(entry.lead_view_url !== undefined
        ? { leadViewUrl: requireHttpsUrl(index, entry, 'lead_view_url', allowClusterHttp) }
        : {}),
    });
  });

  return configs;
};

// An admin link is kept only when it is https, on an allowed host, with no
// credentials, fragment or query parameter other than ADMIN_URL_QUERY_KEYS,
// so a link can never carry a token into the CRM.
export const allowedAdminUrl = (
  value: string | null,
  adminHosts: readonly string[],
): string | null => {
  if (value === null) {
    return null;
  }

  let url: URL;

  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (
    url.protocol !== 'https:' ||
    !adminHosts.includes(url.hostname.toLowerCase()) ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== '' ||
    [...url.searchParams.keys()].some((key) => !ADMIN_URL_QUERY_KEYS.has(key))
  ) {
    return null;
  }

  return url.toString();
};

// A real calendar date: Date.parse rolls 2026-02-31 over into March, so the
// parsed date must give back the same year, month and day.
export const isCalendarDate = (value: unknown): value is string => {
  if (typeof value !== 'string' || !ISO_DATE_PATTERN.test(value)) {
    return false;
  }

  const parsed = new Date(`${value}T00:00:00Z`);

  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

// The person a partner has moved is not our customer. Who they are stops here,
// before anything that writes could take them for the contact.
const NO_CONTACT = { name: null, email: null, phone: null };

export const withoutRecipient = {
  booking: (view: BookingView, customer: string): BookingView => ({
    ...view,
    customer,
    contact: { ...NO_CONTACT, phone_as_typed: null },
  }),
  lead: (view: LeadView, customer: string | null): LeadView => ({
    ...view,
    kind: 'partner_request',
    customer,
    contact: NO_CONTACT,
    marketing_consent: null,
  }),
};

// What an event alone says of a partner's request, for a booking service that
// has no view of one.
export const partnerViewFromEvent = (
  event: LeadEvent,
  status: LeadView['status'],
  customer: string,
): LeadView => ({
  lead: event.lead.reference,
  kind: 'partner_request',
  module: event.lead.module,
  status,
  booking: null,
  contact: NO_CONTACT,
  move_date: null,
  quoted_price: null,
  route: null,
  size: null,
  has_additional_details: null,
  open_count: null,
  marketing_consent: null,
  company: null,
  price_range: null,
  inspection: null,
  closing: null,
  customer,
});

// undefined: the view is malformed.
export const parseBookingView = (body: unknown): BookingView | undefined => {
  if (!isRecord(body) || typeof body.booking !== 'string') {
    return undefined;
  }

  if (body.module !== 'moving' && body.module !== 'removal') {
    return undefined;
  }

  const moveDate = body.move_date;

  if (moveDate !== null && moveDate !== undefined && !isCalendarDate(moveDate)) {
    return undefined;
  }

  // The view is the only source of a booking's lead link: a lead that is
  // there but not a lead reference makes the whole view malformed.
  const hasLead = body.lead !== undefined && body.lead !== null;
  const lead = hasLead ? parseLeadReference(body.lead) : undefined;

  if (hasLead && lead === undefined) {
    return undefined;
  }

  // Refused whole: read as absent, it would make the person moved the customer.
  const hasCustomer = isDefined(body.customer);
  const customer = hasCustomer ? parseCompanyReference(body.customer) : undefined;

  if (hasCustomer && customer === undefined) {
    return undefined;
  }

  const contact = isRecord(body.contact) ? body.contact : {};
  const price = isRecord(body.quoted_price) ? body.quoted_price : undefined;
  const route = isRecord(body.route) ? body.route : undefined;

  const view: BookingView = {
    booking: body.booking,
    module: body.module,
    status: stringOrNull(body.status),
    contact: {
      name: stringOrNull(contact.name),
      email: stringOrNull(contact.email),
      phone: phoneOrNull(contact.phone),
      phone_as_typed: stringOrNull(contact.phone_as_typed),
    },
    move_date: typeof moveDate === 'string' ? moveDate : null,
    arrival: stringOrNull(body.arrival),
    quoted_price:
      price !== undefined &&
      typeof price.amount === 'string' &&
      typeof price.currency === 'string'
        ? { amount: price.amount, currency: price.currency }
        : null,
    route:
      route !== undefined
        ? {
            from_city: stringOrNull(route.from_city),
            to_city: stringOrNull(route.to_city),
          }
        : null,
    size: stringOrNull(body.size),
    has_additional_details:
      typeof body.has_additional_details === 'boolean'
        ? body.has_additional_details
        : null,
    source: stringOrNull(body.source),
    cancellation_reason: stringOrNull(body.cancellation_reason),
    admin_url: stringOrNull(body.admin_url),
    lead: lead?.reference ?? null,
  };

  return customer === undefined ? view : withoutRecipient.booking(view, customer.reference);
};

const priceOrNull = (value: unknown) =>
  isRecord(value) && typeof value.amount === 'string' && typeof value.currency === 'string'
    ? { amount: value.amount, currency: value.currency }
    : null;

const routeOrNull = (value: unknown) =>
  isRecord(value)
    ? { from_city: stringOrNull(value.from_city), to_city: stringOrNull(value.to_city) }
    : null;

// undefined: the closing is malformed.
const parseClosing = (value: unknown): LeadClosing | undefined => {
  if (
    !isRecord(value) ||
    typeof value.closed_at !== 'string' ||
    Number.isNaN(Date.parse(value.closed_at)) ||
    typeof value.do_not_contact !== 'boolean' ||
    (value.note !== null && typeof value.note !== 'string')
  ) {
    return undefined;
  }

  return {
    note: value.note,
    // One spelling of the time: it identifies the closing.
    closed_at: new Date(value.closed_at).toISOString(),
    do_not_contact: value.do_not_contact,
  };
};

// undefined: the view is malformed.
export const parseLeadView = (body: unknown): LeadView | undefined => {
  if (!isRecord(body) || parseLeadReference(body.lead) === undefined) {
    return undefined;
  }

  if (body.module !== 'moving' && body.module !== 'removal') {
    return undefined;
  }

  if (body.status !== 'open' && body.status !== 'converted' && body.status !== 'closed') {
    return undefined;
  }

  const inspection = isRecord(body.inspection) ? body.inspection : undefined;

  if (inspection !== undefined && !isCalendarDate(inspection.date)) {
    return undefined;
  }

  // Refused whole, as a malformed date is: dropped quietly, it could lose a
  // customer's request not to be contacted.
  const hasClosing = isDefined(body.closing);
  const closing = hasClosing ? parseClosing(body.closing) : undefined;

  if (hasClosing && closing === undefined) {
    return undefined;
  }

  const company = isRecord(body.company) ? body.company : undefined;
  const range = isRecord(body.price_range) ? body.price_range : undefined;

  const moveDate = body.move_date;

  if (moveDate !== null && moveDate !== undefined && !isCalendarDate(moveDate)) {
    return undefined;
  }

  const isPartnerRequest = body.kind === 'partner_request';
  const hasCustomer = isPartnerRequest && isDefined(body.customer);
  const customer = hasCustomer ? parseCompanyReference(body.customer) : undefined;

  if (hasCustomer && customer === undefined) {
    return undefined;
  }

  const contact = isRecord(body.contact) ? body.contact : {};

  const view: LeadView = {
    lead: body.lead as string,
    kind: body.kind === 'agreement' || body.kind === 'b2b_request' ? body.kind : null,
    module: body.module,
    status: body.status,
    booking: stringOrNull(body.booking),
    contact: {
      name: stringOrNull(contact.name),
      email: stringOrNull(contact.email),
      phone: phoneOrNull(contact.phone),
    },
    move_date: typeof moveDate === 'string' ? moveDate : null,
    quoted_price: priceOrNull(body.quoted_price),
    route: routeOrNull(body.route),
    size: stringOrNull(body.size),
    has_additional_details:
      typeof body.has_additional_details === 'boolean' ? body.has_additional_details : null,
    open_count: typeof body.open_count === 'number' ? body.open_count : null,
    marketing_consent:
      body.marketing_consent === 'granted' ||
      body.marketing_consent === 'denied' ||
      body.marketing_consent === 'not_asked'
        ? body.marketing_consent
        : null,
    company:
      company !== undefined
        ? { name: stringOrNull(company.name), business_id: stringOrNull(company.business_id) }
        : null,
    price_range:
      range !== undefined &&
      typeof range.low === 'string' &&
      typeof range.high === 'string' &&
      typeof range.currency === 'string'
        ? {
            low: range.low,
            high: range.high,
            currency: range.currency,
            vat_included: range.vat_included === true,
          }
        : null,
    inspection:
      inspection !== undefined
        ? { date: inspection.date as string, window: stringOrNull(inspection.window) }
        : null,
    ...(body.closing === undefined ? {} : { closing: closing ?? null }),
  };

  return isPartnerRequest
    ? withoutRecipient.lead(view, customer?.reference ?? null)
    : view;
};

export const bookingViewUrl = (
  viewUrl: string,
  module: BookingModule,
  bookingId: string,
): string => `${viewUrl}/${module}/${encodeURIComponent(bookingId)}`;

export class BookingViewClient {
  private token: { value: string; expiresAt: number } | undefined;

  constructor(
    private readonly config: BookingViewTenantConfig,
    private readonly fetchFunction: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly readSecret: (path: string) => string = readSecretFile,
  ) {}

  async read(
    module: BookingModule,
    bookingId: string,
  ): Promise<BookingViewResult> {
    const body = await this.fetchView(
      bookingViewUrl(this.config.viewUrl, module, bookingId),
      'booking_not_found',
    );

    if (!body.ok) {
      return body;
    }

    const view = parseBookingView(body.body);

    if (view === undefined) {
      return MALFORMED;
    }

    return {
      ok: true,
      view: { ...view, admin_url: allowedAdminUrl(view.admin_url, this.config.adminHosts) },
    };
  }

  async readLead(module: BookingModule, leadId: string): Promise<LeadViewResult> {
    // Final: nothing changes until a person configures it.
    if (!isDefined(this.config.leadViewUrl)) {
      return {
        ok: false,
        retryable: false,
        code: 'no_lead_view_for_tenant',
        reason: 'no lead_view_url',
      };
    }

    const body = await this.fetchView(
      bookingViewUrl(this.config.leadViewUrl, module, leadId),
      'lead_not_found',
    );

    if (!body.ok) {
      return body;
    }

    const view = parseLeadView(body.body);

    return view === undefined ? MALFORMED : { ok: true, view };
  }

  private async fetchView(
    url: string,
    notFoundCode: string,
  ): Promise<{ ok: true; body: unknown } | FailedRead> {
    let accessToken: string;

    try {
      accessToken = await this.accessToken();
    } catch {
      return { ok: false, retryable: true, reason: 'token' };
    }

    let response: Response;

    try {
      response = await this.fetchFunction(url, {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        // Never follow a redirect: it would carry the bearer token and the
        // view's personal data to wherever the answer points.
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, retryable: true, reason: 'unreachable' };
    }

    if (response.status === 401) {
      this.token = undefined;
    }

    if (response.status === 403) {
      // This server's client is not allowed to read the tenant's bookings:
      // a setting to fix, not a reason to retry forever.
      return {
        ok: false,
        retryable: false,
        code: 'view_forbidden',
        reason: 'view answered 403',
      };
    }

    if (response.status === 404) {
      // The record does not exist (any more) for this tenant: final.
      return {
        ok: false,
        retryable: false,
        code: notFoundCode,
        reason: 'view answered 404',
      };
    }

    if (!response.ok) {
      return { ok: false, retryable: true, reason: `view answered ${response.status}` };
    }

    try {
      return { ok: true, body: await response.json() };
    } catch {
      return {
        ok: false,
        retryable: false,
        code: 'view_malformed',
        reason: 'view is not JSON',
      };
    }
  }

  private async accessToken(): Promise<string> {
    if (
      this.token !== undefined &&
      this.token.expiresAt - TOKEN_EXPIRY_MARGIN_MS > this.now()
    ) {
      return this.token.value;
    }

    // Read on every renewal, so a rotated secret applies without a restart.
    const secret = this.readSecret(this.config.clientSecretFile);
    const response = await this.fetchFunction(this.config.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.config.clientId,
        client_secret: secret,
      }).toString(),
      // Never follow a redirect: a 307 or 308 would send the client secret
      // again, to wherever the answer points.
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`token request answered ${response.status}`);
    }

    const body: unknown = await response.json();

    if (!isRecord(body) || typeof body.access_token !== 'string') {
      throw new Error('token response has no access_token');
    }

    const lifetimeSeconds =
      typeof body.expires_in === 'number' ? body.expires_in : 60;

    this.token = {
      value: body.access_token,
      expiresAt: this.now() + lifetimeSeconds * 1000,
    };

    return this.token.value;
  }
}

// One client per configured tenant, built once.
export class BookingViewClients {
  private readonly clients = new Map<string, BookingViewClient>();

  constructor(
    configs: Map<string, BookingViewTenantConfig>,
    makeClient: (config: BookingViewTenantConfig) => BookingViewClient = (config) =>
      new BookingViewClient(config),
  ) {
    for (const [tenantId, config] of configs) {
      this.clients.set(tenantId, makeClient(config));
    }
  }

  forTenant(tenantId: string): BookingViewClient | undefined {
    return this.clients.get(tenantId);
  }
}
