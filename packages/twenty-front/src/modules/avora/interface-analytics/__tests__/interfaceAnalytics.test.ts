import {
  createInterfaceAnalytics,
  resolveInterfaceAnalyticsEndpoint,
  resolveSiteEnv,
} from '@/avora/interface-analytics/interfaceAnalytics';

describe('interface analytics', () => {
  it('is off without a configured ingest and sends nothing', () => {
    const send = jest.fn();
    const analytics = createInterfaceAnalytics({ runtimeEnv: {}, send });

    analytics.trackPageView('/objects/:objectNamePlural');
    analytics.flush();

    expect(analytics.isEnabled).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a malformed ingest address', () => {
    expect(
      resolveInterfaceAnalyticsEndpoint({ INTERFACE_ANALYTICS_URL: 'javascript:x' }),
    ).toBeNull();
    expect(
      resolveInterfaceAnalyticsEndpoint({
        INTERFACE_ANALYTICS_URL: 'https://ingest.example/',
      }),
    ).toBe('https://ingest.example/api/ux-events');
  });

  it('reports an unknown environment as unknown', () => {
    expect(resolveSiteEnv({ INTERFACE_ANALYTICS_SITE_ENV: 'Prod!' })).toBe(
      'unknown',
    );
    expect(resolveSiteEnv({ INTERFACE_ANALYTICS_SITE_ENV: 'production' })).toBe(
      'production',
    );
  });

  it('sends page views with the ingest envelope and no session id', () => {
    const send = jest.fn();
    const analytics = createInterfaceAnalytics({
      runtimeEnv: {
        INTERFACE_ANALYTICS_URL: 'https://ingest.example',
        INTERFACE_ANALYTICS_SITE_ENV: 'production',
      },
      send,
      now: () => 1000,
    });

    analytics.trackPageView('/objects/:objectNamePlural');
    analytics.trackPageView('/object/:objectNameSingular/:objectRecordId');
    analytics.flush();

    expect(send).toHaveBeenCalledTimes(1);
    const [endpoint, body] = send.mock.calls[0];
    const { events } = JSON.parse(body);

    expect(endpoint).toBe('https://ingest.example/api/ux-events');
    expect(events.map((event: { type: string }) => event.type)).toEqual([
      'session_start',
      'page_view',
      'page_view',
    ]);
    expect(events[2]).toMatchObject({
      type: 'page_view',
      route: '/object/:objectNameSingular/:objectRecordId',
      actor_type: 'human',
      interaction_surface: 'human_ui',
      site_env: 'production',
      app: 'crm',
      seq: 3,
      ts: 1000,
    });
    for (const event of events) {
      expect(event).not.toHaveProperty('session_id');
    }
  });
});
