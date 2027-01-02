import { OpportunityCommercialStateSchema } from 'src/engine/avora/schema/1798888781609-opportunity-commercial-state';
import { SalesExperimentsAndDecisionsSchema } from 'src/engine/avora/schema/1798891638060-sales-experiments-and-decisions';
import { type FastInstanceCommand } from 'src/engine/core-modules/upgrade/interfaces/fast-instance-command.interface';

export type AvoraSchemaStep = { name: string; command: FastInstanceCommand };

// In the order they apply. A released step never changes and keeps its name: a
// later change of a table is a new step at the end.
export const AVORA_SCHEMA_STEPS: readonly AvoraSchemaStep[] = [
  {
    name: 'avora_1798888781609_opportunity_commercial_state',
    command: new OpportunityCommercialStateSchema(),
  },
  {
    name: 'avora_1798891638060_sales_experiments_and_decisions',
    command: new SalesExperimentsAndDecisionsSchema(),
  },
];
