// Plans are handled outside the application: no onboarding step requires
// one.
export const getIsPlanRequired = (_args: {
  isBillingEnabled: boolean;
  currentWorkspace: unknown;
}) => false;
