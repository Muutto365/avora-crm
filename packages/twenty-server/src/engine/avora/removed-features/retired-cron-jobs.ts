// Upstream's scheduled jobs that this distribution does not run. Their
// processors are not provided to the worker and `cron:register:all` does not
// register them; it removes their schedules instead, so a schedule left in the
// queue store by an earlier registration stops at the next rollout.
//
// - CleanSuspendedWorkspacesJob soft-deletes a suspended workspace after
//   WORKSPACE_INACTIVE_DAYS_BEFORE_SOFT_DELETION days and destroys it after
//   WORKSPACE_INACTIVE_DAYS_BEFORE_DELETION. Here suspension is the tenant
//   lifecycle's reversible step and never leads to deletion; a workspace is
//   deleted only by the approved offboarding call.
// - CleanOnboardingWorkspacesJob deletes workspaces that are still being
//   created after seven days. A provisioned workspace whose activation was
//   interrupted waits in that state until provisioning is repeated; deleting
//   it would make the tenant unprovisionable.
//
// The names are the jobs' class names, which upstream uses as job names.
export const RETIRED_CRON_JOB_NAMES = [
  'CleanSuspendedWorkspacesJob',
  'CleanOnboardingWorkspacesJob',
] as const;

export type CronQueue = {
  removeCron(options: { jobName: string }): Promise<void>;
};

export const removeRetiredCronJobs = async (
  cronQueue: CronQueue,
): Promise<string[]> => {
  const removed: string[] = [];

  for (const jobName of RETIRED_CRON_JOB_NAMES) {
    await cronQueue.removeCron({ jobName });
    removed.push(jobName);
  }

  return removed;
};
