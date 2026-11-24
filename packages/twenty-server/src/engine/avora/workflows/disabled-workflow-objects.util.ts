import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';

// Workflows are disabled in this distribution; automation runs outside the
// application. Their standard objects stay in the data model (other objects
// relate to them) but the record APIs refuse them.
export const DISABLED_WORKFLOW_OBJECT_NAMES: ReadonlySet<string> = new Set([
  'workflow',
  'workflowVersion',
  'workflowRun',
  'workflowAutomatedTrigger',
]);

export const assertObjectIsNotDisabledWorkflowObject = (
  nameSingular: string,
): void => {
  if (DISABLED_WORKFLOW_OBJECT_NAMES.has(nameSingular)) {
    throw new RemovedFeatureError('Workflows', nameSingular);
  }
};
