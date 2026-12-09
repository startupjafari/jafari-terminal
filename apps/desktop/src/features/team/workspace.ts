import * as L from '../workspace/layout';
import { isTeamProfileId } from './ids';

/**
 * The layout without team sessions, for saving (the autosave and named
 * workspaces): a team pane's `profileId` (`team:<server>:<os user>`) is not a
 * saved profile and may be longer than a stored layout accepts, and access to
 * a team server is decided anew on every connection — so team tabs are not
 * brought back by a later start. Personal and local panes are untouched.
 */
export function withoutTeamPanes(state: L.LayoutState): L.LayoutState {
  let next = state;
  for (const tab of state.tabs)
    if (tab.kind === 'sftp' && isTeamProfileId(tab.profileId)) next = L.removeTab(next, tab.id);
  for (const pane of Object.values(state.panes))
    if (pane.spec.type === 'ssh' && isTeamProfileId(pane.spec.profileId))
      next = L.removePane(next, pane.id);
  return next;
}
