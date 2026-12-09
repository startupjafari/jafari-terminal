import type { ConnectionGroup } from '@jafari-terminal/shared-types';

import { useGroups } from '../../stores/groups';
import { useProfiles } from '../../stores/profiles';

/** The group of profile `profileId`, or null: its colour marks the active tab (2 px stripe). */
export function useProfileGroup(profileId: string | null | undefined): ConnectionGroup | null {
  const groupId = useProfiles((s) =>
    profileId ? (s.profiles.find((p) => p.id === profileId)?.groupId ?? null) : null,
  );
  return useGroups((s) => (groupId ? (s.groups.find((g) => g.id === groupId) ?? null) : null));
}
