import { readFileSync } from 'fs';

import { type BookingModule } from 'src/engine/avora/booking-events/booking-event.util';

// The booking service's view of one booking, read with this server's own
// client-credentials token from the identity provider. The booking service
// answers only service accounts it lists, and only for the token's tenant.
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
  ux_session: string | null;
  cancellation_reason: string | null;
  admin_url: string | null;
};

export type BookingViewResult =
  | { ok: true; view: BookingView }
  | { ok: false; retryable: boolean; reason: string };

export type BookingViewClientConfig = {
  viewUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecretFile: string;
};

const REQUEST_TIMEOUT_MS = 10_000;
const TOKEN_EXPIRY_MARGIN_MS = 30_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const stringOrNull = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

// Absent settings leave the consumer off: every event is then refused with
// a retryable error, so nothing is lost while it is being configured.
export const readBookingViewClientConfig = (
  env: Record<string, string | undefined>,
): BookingViewClientConfig | undefined => {
  const viewUrl = env.AVORA_BOOKING_VIEW_URL?.trim();
  const tokenUrl = env.AVORA_SERVICE_TOKEN_URL?.trim();
  const clientId = env.AVORA_SERVICE_CLIENT_ID?.trim();
  const clientSecretFile = env.AVORA_SERVICE_CLIENT_SECRET_FILE?.trim();

  if (!viewUrl || !tokenUrl || !clientId || !clientSecretFile) {
    return undefined;
  }

  return {
    viewUrl: viewUrl.replace(/\/+$/, ''),
    tokenUrl,
    clientId,
    clientSecretFile,
  };
};

export const parseBookingView = (body: unknown): BookingView | undefined => {
  if (!isRecord(body) || typeof body.booking !== 'string') {
    return undefined;
  }

  if (body.module !== 'moving' && body.module !== 'removal') {
    return undefined;
  }

  const contact = isRecord(body.contact) ? body.contact : {};
  const price = isRecord(body.quoted_price) ? body.quoted_price : undefined;
  const route = isRecord(body.route) ? body.route : undefined;

  return {
    booking: body.booking,
    module: body.module,
    status: stringOrNull(body.status),
    contact: {
      name: stringOrNull(contact.name),
      email: stringOrNull(contact.email),
      phone: stringOrNull(contact.phone),
      phone_as_typed: stringOrNull(contact.phone_as_typed),
    },
    move_date: stringOrNull(body.move_date),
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
    ux_session: stringOrNull(body.ux_session),
    cancellation_reason: stringOrNull(body.cancellation_reason),
    admin_url: stringOrNull(body.admin_url),
  };
};

export class BookingViewClient {
  private token: { value: string; expiresAt: number } | undefined;

  constructor(
    private readonly config: BookingViewClientConfig,
    private readonly fetchFunction: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async read(
    module: BookingModule,
    bookingId: string,
  ): Promise<BookingViewResult> {
    let accessToken: string;

    try {
      accessToken = await this.accessToken();
    } catch {
      return { ok: false, retryable: true, reason: 'token' };
    }

    let response: Response;

    try {
      response = await this.fetchFunction(
        `${this.config.viewUrl}/${module}/${encodeURIComponent(bookingId)}`,
        {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
    } catch {
      return { ok: false, retryable: true, reason: 'unreachable' };
    }

    if (response.status === 401) {
      this.token = undefined;
    }

    if (!response.ok) {
      return {
        ok: false,
        // A booking that does not exist (any more) is final; anything else
        // may pass once the booking service or its settings are fixed.
        retryable: response.status !== 404,
        reason: `view answered ${response.status}`,
      };
    }

    const view = parseBookingView(await response.json());

    return view === undefined
      ? { ok: false, retryable: false, reason: 'view is malformed' }
      : { ok: true, view };
  }

  private async accessToken(): Promise<string> {
    if (
      this.token !== undefined &&
      this.token.expiresAt - TOKEN_EXPIRY_MARGIN_MS > this.now()
    ) {
      return this.token.value;
    }

    // Read on every renewal, so a rotated secret applies without a restart.
    const secret = readFileSync(this.config.clientSecretFile, 'utf8').trim();
    const response = await this.fetchFunction(this.config.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.config.clientId,
        client_secret: secret,
      }).toString(),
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
