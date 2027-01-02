import { parseTenantList } from 'src/engine/avora/identity/tenant-list.util';

const TENANT = '1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

describe('parseTenantList', () => {
  it('is empty unless tenants are listed, and refuses anything else', () => {
    expect(parseTenantList({}, 'TENANTS').size).toBe(0);
    expect([...parseTenantList({ TENANTS: ` ${TENANT}, ` }, 'TENANTS')]).toEqual([TENANT]);
    expect(() => parseTenantList({ TENANTS: 'all' }, 'TENANTS')).toThrow('TENANTS');
  });
});
