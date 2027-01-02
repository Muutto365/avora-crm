import { Command, CommandRunner } from 'nest-commander';

import {
  COMMERCIAL_STATE_SWEEP_CRON_PATTERN,
  CommercialStateSweepCronJob,
} from 'src/engine/avora/commercial-state/commercial-state-sweep.cron.job';
import { InjectMessageQueue } from 'src/engine/core-modules/message-queue/decorators/message-queue.decorator';
import { MessageQueue } from 'src/engine/core-modules/message-queue/message-queue.constants';
import { MessageQueueService } from 'src/engine/core-modules/message-queue/services/message-queue.service';

@Command({
  name: 'cron:avora:commercial-state-sweep',
  description: 'Starts a daily job that erases commercial state whose opportunity is gone',
})
export class CommercialStateSweepCronCommand extends CommandRunner {
  constructor(
    @InjectMessageQueue(MessageQueue.cronQueue)
    private readonly messageQueueService: MessageQueueService,
  ) {
    super();
  }

  async run(): Promise<void> {
    await this.messageQueueService.addCron<undefined>({
      jobName: CommercialStateSweepCronJob.name,
      data: undefined,
      options: { repeat: { pattern: COMMERCIAL_STATE_SWEEP_CRON_PATTERN } },
    });
  }
}
