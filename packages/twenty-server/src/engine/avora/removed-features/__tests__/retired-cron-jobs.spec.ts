import { readFileSync } from 'fs';
import { join, resolve } from 'path';

import {
  RETIRED_CRON_JOB_NAMES,
  removeRetiredCronJobs,
} from 'src/engine/avora/removed-features/retired-cron-jobs';

const SOURCE_ROOT = resolve(__dirname, '../../../..');

const readSource = (path: string) =>
  readFileSync(join(SOURCE_ROOT, path), 'utf8');

const CLEANER = 'engine/workspace-manager/workspace-cleaner';

// The workspace cleanup jobs delete suspended workspaces and workspaces
// still being created. Nothing may schedule or process them here: a
// workspace is deleted only by approved offboarding.
describe('retired workspace cleanup jobs', () => {
  it('retires exactly the suspended- and onboarding-workspace cleanup', () => {
    expect([...RETIRED_CRON_JOB_NAMES].sort()).toEqual([
      'CleanOnboardingWorkspacesJob',
      'CleanSuspendedWorkspacesJob',
    ]);
  });

  it.each([
    ['CleanSuspendedWorkspacesJob', 'clean-suspended-workspaces'],
    ['CleanOnboardingWorkspacesJob', 'clean-onboarding-workspaces'],
  ])(
    '%s is the name its job and its cron command use',
    (jobName, fileStem) => {
      expect(readSource(`${CLEANER}/crons/${fileStem}.job.ts`)).toContain(
        `export class ${jobName} `,
      );
      expect(
        readSource(`${CLEANER}/commands/${fileStem}.cron.command.ts`),
      ).toContain(`jobName: ${jobName}.name`);
    },
  );

  it('removes the schedule of every retired job', async () => {
    const removeCron = jest.fn().mockResolvedValue(undefined);

    await expect(removeRetiredCronJobs({ removeCron })).resolves.toEqual([
      ...RETIRED_CRON_JOB_NAMES,
    ]);
    expect(removeCron.mock.calls).toEqual(
      RETIRED_CRON_JOB_NAMES.map((jobName) => [{ jobName }]),
    );
  });

  it('cron:register:all neither registers them nor skips their removal', () => {
    const source = readSource(
      'database/commands/cron-register-all.command.ts',
    );

    expect(source).not.toMatch(/CleanSuspendedWorkspaces/);
    expect(source).not.toMatch(/CleanOnboardingWorkspaces/);
    expect(source).toContain('removeRetiredCronJobs(this.cronQueueService)');
  });

  it('the worker has no processor for them', () => {
    const source = readSource('engine/core-modules/message-queue/jobs.module.ts');

    for (const jobName of RETIRED_CRON_JOB_NAMES) {
      expect(source).not.toContain(jobName);
    }
  });

  it('the cleanup commands, scheduled or manual, are not wired', () => {
    const source = readSource(`${CLEANER}/workspace-cleaner.module.ts`);

    expect(source).not.toMatch(/CleanSuspendedWorkspaces\w*Command/);
    expect(source).not.toMatch(/CleanOnboardingWorkspaces\w*Command/);
  });
});
