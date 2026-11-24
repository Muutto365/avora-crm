import { toRouteTemplate } from '@/avora/interface-analytics/toRouteTemplate';

describe('toRouteTemplate', () => {
  it('replaces matched route parameters with their names', () => {
    expect(
      toRouteTemplate('/object/company/6f1c2a7e-1d4b-4c55-9f3a-8a2b1c0d9e8f', {
        objectNameSingular: 'company',
        objectRecordId: '6f1c2a7e-1d4b-4c55-9f3a-8a2b1c0d9e8f',
      }),
    ).toBe('/object/:objectNameSingular/:objectRecordId');
  });

  it('keeps static segments', () => {
    expect(toRouteTemplate('/settings/profile', {})).toBe('/settings/profile');
  });

  it('replaces id-like segments that are not route parameters', () => {
    expect(
      toRouteTemplate('/x/6f1c2a7e-1d4b-4c55-9f3a-8a2b1c0d9e8f/123456', {}),
    ).toBe('/x/:id/:id');
  });

  it('never keeps an address', () => {
    expect(toRouteTemplate('/invite/someone%40example.com', {})).toBe(
      '/invite/:id',
    );
  });

  it('collapses a splat to *', () => {
    expect(
      toRouteTemplate('/settings/objects/company/fields', {
        '*': 'objects/company/fields',
      }),
    ).toBe('/settings/*');
  });
});
