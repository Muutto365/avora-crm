import { type CurrentWorkspace } from '@/auth/states/currentWorkspaceState';

// Credits are not part of this distribution, so there is no credit cap to
// mark; the workspace is returned unchanged.
export const markWorkspaceCreditsExhausted = (
  currentWorkspace: CurrentWorkspace | null,
): CurrentWorkspace | null => currentWorkspace;

export const markWorkspaceCreditsAvailable = (
  currentWorkspace: CurrentWorkspace | null,
): CurrentWorkspace | null => currentWorkspace;
