import { registerEnumType } from '@nestjs/graphql';

// Usage categories referenced by the open-source usage-limit and metering
// code. Stored as plain strings (the usageLimit columns are varchar).
export enum UsageResourceType {
  AI = 'AI',
  API = 'API',
  APP = 'APP',
  EMAIL = 'EMAIL',
  LOGIC_FUNCTION = 'LOGIC_FUNCTION',
  STORAGE = 'STORAGE',
  WORKFLOW = 'WORKFLOW',
}

export enum UsageOperationType {
  AI_CHAT_TOKEN = 'AI_CHAT_TOKEN',
  AI_WORKFLOW_TOKEN = 'AI_WORKFLOW_TOKEN',
  API_REQUEST = 'API_REQUEST',
  CODE_EXECUTION = 'CODE_EXECUTION',
  EMAIL_SEND = 'EMAIL_SEND',
  WEB_SEARCH = 'WEB_SEARCH',
  WORKFLOW_EXECUTION = 'WORKFLOW_EXECUTION',
}

export enum UsageUnit {
  INVOCATION = 'INVOCATION',
  TOKEN = 'TOKEN',
}

registerEnumType(UsageResourceType, { name: 'UsageResourceType' });
registerEnumType(UsageOperationType, { name: 'UsageOperationType' });
registerEnumType(UsageUnit, { name: 'UsageUnit' });

// Emitted after metered work. Nothing in this distribution consumes it.
export const USAGE_RECORDED = 'usage_recorded' as const;

export type UsageEvent = {
  resourceType: UsageResourceType;
  operationType: UsageOperationType;
  creditsUsedMicro: number;
  quantity: number;
  unit: UsageUnit;
  resourceId?: string | null;
  resourceContext?: string | null;
  userWorkspaceId?: string | null;
  periodStart?: Date;
};
