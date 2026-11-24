// Page views of the web client, sent to the interface analytics ingest that
// the organisation's other product interfaces already report to. The event
// envelope follows that ingest's contract:
// - POST { events: [...] } to `${base}/api/ux-events`;
// - no session id (the ingest derives the session server-side);
// - nothing is stored on the device;
// - no values: routes are templates (see toRouteTemplate).
//
// Off unless the server is configured with INTERFACE_ANALYTICS_URL, which it
// writes into window._env_ at boot. No other destination is ever used.

type InterfaceAnalyticsEvent = {
  type: string;
  event_id: string;
  seq: number;
  ts: number;
  route: string;
  actor_type: 'human';
  interaction_surface: 'human_ui';
  site_env: string;
  app: 'crm';
} & Record<string, unknown>;

type RuntimeEnv = Record<string, string | undefined> | undefined;

type Sender = (endpoint: string, body: string) => void;

const MAX_QUEUED_EVENTS = 20;
const FLUSH_DELAY_MS = 2000;
const KNOWN_SITE_ENV = /^[a-z0-9_-]{1,32}$/;

export const resolveInterfaceAnalyticsEndpoint = (
  runtimeEnv: RuntimeEnv,
): string | null => {
  const base = runtimeEnv?.INTERFACE_ANALYTICS_URL?.trim().replace(/\/+$/, '');

  return typeof base === 'string' && /^https?:\/\/[^/\s]+/.test(base)
    ? `${base}/api/ux-events`
    : null;
};

export const resolveSiteEnv = (runtimeEnv: RuntimeEnv): string => {
  const siteEnv = runtimeEnv?.INTERFACE_ANALYTICS_SITE_ENV;

  return typeof siteEnv === 'string' && KNOWN_SITE_ENV.test(siteEnv)
    ? siteEnv
    : 'unknown';
};

const defaultSender: Sender = (endpoint, body) => {
  if (typeof navigator.sendBeacon === 'function') {
    const queued = navigator.sendBeacon(
      endpoint,
      new Blob([body], { type: 'application/json' }),
    );

    if (queued) {
      return;
    }
  }

  void fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    keepalive: true,
    credentials: 'omit',
  }).catch(() => undefined);
};

const createEventId = (): string =>
  typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

export const createInterfaceAnalytics = ({
  runtimeEnv,
  send = defaultSender,
  now = () => Date.now(),
}: {
  runtimeEnv: RuntimeEnv;
  send?: Sender;
  now?: () => number;
}) => {
  const endpoint = resolveInterfaceAnalyticsEndpoint(runtimeEnv);
  const siteEnv = resolveSiteEnv(runtimeEnv);
  const queue: InterfaceAnalyticsEvent[] = [];
  let seq = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const flush = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }

    if (queue.length === 0) {
      return;
    }

    const events = queue.splice(0);

    if (endpoint === null) {
      return;
    }

    try {
      send(endpoint, JSON.stringify({ events }));
    } catch {
      // Analytics must never break the interface.
    }
  };

  const push = (
    type: string,
    route: string,
    data: Record<string, unknown> = {},
  ) => {
    if (endpoint === null) {
      return;
    }

    seq += 1;
    queue.push({
      ...data,
      type,
      event_id: createEventId(),
      seq,
      ts: now(),
      route,
      actor_type: 'human',
      interaction_surface: 'human_ui',
      site_env: siteEnv,
      app: 'crm',
    });

    if (queue.length >= MAX_QUEUED_EVENTS) {
      flush();
    } else if (flushTimer === null) {
      flushTimer = setTimeout(flush, FLUSH_DELAY_MS);
    }
  };

  let sessionStartSent = false;

  const trackPageView = (routeTemplate: string) => {
    if (!sessionStartSent) {
      sessionStartSent = true;
      push('session_start', routeTemplate, {
        viewport_w: typeof window !== 'undefined' ? window.innerWidth : null,
      });
    }

    push('page_view', routeTemplate);
  };

  return {
    isEnabled: endpoint !== null,
    trackPageView,
    flush,
  };
};

export type InterfaceAnalytics = ReturnType<typeof createInterfaceAnalytics>;

let instance: InterfaceAnalytics | null = null;

export const getInterfaceAnalytics = (): InterfaceAnalytics => {
  if (instance === null) {
    instance = createInterfaceAnalytics({ runtimeEnv: window._env_ });

    if (instance.isEnabled) {
      window.addEventListener('pagehide', () => instance?.flush());
    }
  }

  return instance;
};
