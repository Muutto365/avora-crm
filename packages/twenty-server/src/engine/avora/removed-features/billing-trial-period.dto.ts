import { Field, ObjectType } from '@nestjs/graphql';

// Kept so the client configuration keeps its shape. Always an empty list:
// there are no trials in this distribution.
@ObjectType('BillingTrialPeriod')
export class BillingTrialPeriodDTO {
  @Field(() => Number)
  duration: number;

  @Field(() => Boolean)
  isCreditCardRequired: boolean;
}
