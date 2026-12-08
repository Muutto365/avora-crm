import {
  BadRequestException,
  NotFoundException,
  RequestMethod,
} from '@nestjs/common';
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';

import { WorkspaceActivationStatus } from 'twenty-shared/workspace';

import { AvoraProvisioningController } from 'src/engine/avora/provisioning/avora-provisioning.controller';
import { type AvoraProvisioningService } from 'src/engine/avora/provisioning/avora-provisioning.service';
import { ProvisioningTokenGuard } from 'src/engine/avora/provisioning/provisioning-token.guard';
import { PublicEndpointGuard } from 'src/engine/guards/public-endpoint.guard';

const TENANT_ID = 'a1b2c3d4-0000-4000-8000-00000000000a';
const WORKSPACE_ID = 'b1b2c3d4-0000-4000-8000-00000000000a';
const KEY = 'op-1:step-1';

describe('AvoraProvisioningController suspend and resume', () => {
  const setSuspension = jest.fn();
  const controller = new AvoraProvisioningController({
    setSuspension,
  } as unknown as AvoraProvisioningService);

  beforeEach(() => {
    setSuspension.mockReset();
  });

  it.each([
    ['suspendTenant', ':tenantId/suspend'],
    ['resumeTenant', ':tenantId/resume'],
  ] as const)('%s is POST %s answering 200', (method, path) => {
    const handler = AvoraProvisioningController.prototype[method];

    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
      RequestMethod.POST,
    );
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(path);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(200);
  });

  it('sits behind the same guards as provisioning', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, AvoraProvisioningController),
    ).toEqual([PublicEndpointGuard, ProvisioningTokenGuard]);
    expect(Reflect.getMetadata(PATH_METADATA, AvoraProvisioningController)).toBe(
      'internal/avora/v1/tenants',
    );
  });

  it.each([
    ['suspendTenant', 'suspend', WorkspaceActivationStatus.SUSPENDED],
    ['resumeTenant', 'resume', WorkspaceActivationStatus.ACTIVE],
  ] as const)(
    '%s answers the tenant, its workspace and the status',
    async (method, action, status) => {
      setSuspension.mockResolvedValue({
        tenantId: TENANT_ID,
        workspaceId: WORKSPACE_ID,
        status,
      });

      await expect(controller[method](TENANT_ID, KEY, {})).resolves.toEqual({
        tenant_id: TENANT_ID,
        workspace_id: WORKSPACE_ID,
        status,
      });
      expect(setSuspension).toHaveBeenCalledWith({
        tenantId: TENANT_ID,
        action,
      });
    },
  );

  it.each([undefined, null, '', {}])('accepts an empty body (%p)', async (body) => {
    setSuspension.mockResolvedValue({
      tenantId: TENANT_ID,
      workspaceId: WORKSPACE_ID,
      status: WorkspaceActivationStatus.SUSPENDED,
    });

    await expect(
      controller.suspendTenant(TENANT_ID, KEY, body),
    ).resolves.toMatchObject({ status: WorkspaceActivationStatus.SUSPENDED });
  });

  it.each([
    ['a body key', { display_name: 'x' }],
    ['an unknown key', { reason: 'unpaid' }],
    ['an array', []],
    ['a string', 'suspend'],
    ['a number', 1],
  ])('refuses %s in the body (400 invalid_input)', async (_label, body) => {
    for (const method of ['suspendTenant', 'resumeTenant'] as const) {
      await expect(controller[method](TENANT_ID, KEY, body)).rejects.toEqual(
        new BadRequestException('invalid_input'),
      );
    }
    expect(setSuspension).not.toHaveBeenCalled();
  });

  it.each([
    ['no Idempotency-Key', TENANT_ID, undefined],
    ['an empty Idempotency-Key', TENANT_ID, ''],
    ['an Idempotency-Key with a space', TENANT_ID, 'op 1'],
    ['a tenant id that is not a UUID', 'not-a-tenant', KEY],
    ['a tenant id in upper case', TENANT_ID.toUpperCase(), KEY],
  ])('refuses %s (400 invalid_input)', async (_label, tenantId, key) => {
    for (const method of ['suspendTenant', 'resumeTenant'] as const) {
      await expect(controller[method](tenantId, key, {})).rejects.toEqual(
        new BadRequestException('invalid_input'),
      );
    }
    expect(setSuspension).not.toHaveBeenCalled();
  });

  it('passes an unknown tenant through as 404 not_found', async () => {
    setSuspension.mockRejectedValue(new NotFoundException('not_found'));

    await expect(controller.resumeTenant(TENANT_ID, KEY, {})).rejects.toEqual(
      new NotFoundException('not_found'),
    );
  });
});
