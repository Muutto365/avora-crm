import { InjectRepository } from '@nestjs/typeorm';

import { Command, CommandRunner, Option } from 'nest-commander';
import { isDefined } from 'twenty-shared/utils';
import { Repository } from 'typeorm';

import { CommandLogger } from 'src/database/commands/logger';
import { MESSAGE_KINDS, type MessageKind } from 'src/engine/avora/sales-decisions/sales.types';
import { SalesStore } from 'src/engine/avora/sales-decisions/sales.store';
import { WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';

type SalesExperimentOptions = {
  tenant: string;
  key: string;
  kind?: string;
  control?: string;
  variants?: string[];
  routingPolicy?: string;
  experimentVersion?: number;
};

@Command({
  name: 'avora:sales-experiment',
  arguments: '<action>',
  description:
    '"define" adds a version that enrols nobody; "enrol" and "pause" turn enrolment of one version on and off. The newest version is the one in use.',
})
export class SalesExperimentCommand extends CommandRunner {
  private readonly logger = new CommandLogger({
    verbose: false,
    constructorName: SalesExperimentCommand.name,
  });

  constructor(
    @InjectRepository(WorkspaceEntity)
    private readonly workspaceRepository: Repository<WorkspaceEntity>,
    private readonly store: SalesStore,
  ) {
    super();
  }

  @Option({ flags: '--tenant <tenant>', description: 'Tenant id', required: true })
  parseTenant(value: string): string {
    return value;
  }

  @Option({ flags: '--key <key>', description: 'Experiment key', required: true })
  parseKey(value: string): string {
    return value;
  }

  @Option({ flags: '--kind <kind>', description: `define: ${MESSAGE_KINDS.join(' or ')}` })
  parseKind(value: string): string {
    return value;
  }

  @Option({ flags: '--control <share>', description: 'define: control share, such as 0.5' })
  parseControl(value: string): string {
    return value;
  }

  @Option({ flags: '--variants <variants>', description: 'define: comma-separated' })
  parseVariants(value: string): string[] {
    return value.split(',').map((variant) => variant.trim());
  }

  @Option({ flags: '--routing-policy <version>', description: 'define: routing policy version' })
  parseRoutingPolicy(value: string): string {
    return value;
  }

  @Option({ flags: '--experiment-version <version>', description: 'enrol, pause: the version' })
  parseExperimentVersion(value: string): number {
    return Number(value);
  }

  async run([action]: string[], options: SalesExperimentOptions): Promise<void> {
    const workspace = await this.workspaceRepository.findOne({
      where: { tenantId: options.tenant },
    });

    if (!isDefined(workspace)) {
      throw new Error('This tenant has no workspace');
    }

    const experiment = { workspaceId: workspace.id, key: options.key };

    if (action === 'define') {
      const { kind, control, variants, routingPolicy } = options;
      const messageKind: MessageKind | undefined = MESSAGE_KINDS.find((known) => known === kind);

      if (
        !isDefined(messageKind) ||
        !isDefined(control) ||
        !isDefined(variants) ||
        !isDefined(routingPolicy)
      ) {
        throw new Error('define needs --kind, --control, --variants and --routing-policy');
      }

      const version = await this.store.defineExperiment({
        ...experiment,
        messageKind,
        controlProbability: control,
        variants,
        policyVersion: routingPolicy,
      });

      this.logger.log(`Experiment ${options.key} version ${version} defined. It enrols nobody.`);

      return;
    }

    if (action !== 'enrol' && action !== 'pause') {
      throw new Error('The action is define, enrol or pause');
    }

    const { experimentVersion } = options;

    if (
      !isDefined(experimentVersion) ||
      !(await this.store.setEnrolling(
        { ...experiment, version: experimentVersion },
        action === 'enrol',
      ))
    ) {
      throw new Error('No such version; name it with --experiment-version');
    }

    this.logger.log(
      `Experiment ${options.key} version ${experimentVersion}: ${action === 'enrol' ? 'enrolling' : 'paused'}.`,
    );
  }
}
