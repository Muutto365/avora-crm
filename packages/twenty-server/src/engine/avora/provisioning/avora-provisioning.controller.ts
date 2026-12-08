import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Param,
  Post,
  Put,
  Res,
  UseGuards,
} from '@nestjs/common';

import { type Response } from 'express';

import { isUuid } from 'src/engine/avora/identity/oidc-bearer.config';
import {
  AvoraProvisioningService,
  type SuspensionAction,
} from 'src/engine/avora/provisioning/avora-provisioning.service';
import { ProvisioningTokenGuard } from 'src/engine/avora/provisioning/provisioning-token.guard';
import { PublicEndpointGuard } from 'src/engine/guards/public-endpoint.guard';

// Visible ASCII, at most 200 characters: the platform's idempotency keys.
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,200}$/;
const MAXIMUM_DISPLAY_NAME_LENGTH = 100;

const isEmptyBody = (body: unknown): boolean =>
  body === undefined ||
  body === null ||
  body === '' ||
  (typeof body === 'object' &&
    !Array.isArray(body) &&
    Object.keys(body as object).length === 0);

const assertTenantRequest = (
  tenantId: string,
  idempotencyKey: string | undefined,
): void => {
  if (!isUuid(tenantId)) {
    throw new BadRequestException('invalid_input');
  }

  if (
    typeof idempotencyKey !== 'string' ||
    !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)
  ) {
    throw new BadRequestException('invalid_input');
  }
};

const readDisplayName = (body: unknown): string | undefined => {
  if (body === undefined || body === null || body === '') {
    return undefined;
  }

  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('invalid_input');
  }

  const { display_name: displayName, ...rest } = body as Record<
    string,
    unknown
  >;

  if (Object.keys(rest).length > 0) {
    throw new BadRequestException('invalid_input');
  }

  if (displayName === undefined) {
    return undefined;
  }

  if (
    typeof displayName !== 'string' ||
    displayName.trim().length === 0 ||
    displayName.length > MAXIMUM_DISPLAY_NAME_LENGTH
  ) {
    throw new BadRequestException('invalid_input');
  }

  return displayName.trim();
};

// Tokenless as far as people are concerned: no person's token is accepted
// here, only the provisioning service token (ProvisioningTokenGuard).
@Controller('internal/avora/v1/tenants')
@UseGuards(PublicEndpointGuard, ProvisioningTokenGuard)
export class AvoraProvisioningController {
  constructor(
    private readonly provisioningService: AvoraProvisioningService,
  ) {}

  @Put(':tenantId')
  @HttpCode(200)
  async putTenant(
    @Param('tenantId') tenantId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    assertTenantRequest(tenantId, idempotencyKey);

    const result = await this.provisioningService.ensureTenant({
      tenantId,
      displayName: readDisplayName(body),
    });

    if (result.created) {
      response.status(201);
    }

    return {
      tenant_id: result.tenantId,
      workspace_id: result.workspaceId,
      status: result.status,
    };
  }

  @Post(':tenantId/suspend')
  @HttpCode(200)
  async suspendTenant(
    @Param('tenantId') tenantId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ) {
    return this.changeSuspension(tenantId, idempotencyKey, body, 'suspend');
  }

  @Post(':tenantId/resume')
  @HttpCode(200)
  async resumeTenant(
    @Param('tenantId') tenantId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ) {
    return this.changeSuspension(tenantId, idempotencyKey, body, 'resume');
  }

  private async changeSuspension(
    tenantId: string,
    idempotencyKey: string | undefined,
    body: unknown,
    action: SuspensionAction,
  ) {
    assertTenantRequest(tenantId, idempotencyKey);

    if (!isEmptyBody(body)) {
      throw new BadRequestException('invalid_input');
    }

    const result = await this.provisioningService.setSuspension({
      tenantId,
      action,
    });

    return {
      tenant_id: result.tenantId,
      workspace_id: result.workspaceId,
      status: result.status,
    };
  }
}
