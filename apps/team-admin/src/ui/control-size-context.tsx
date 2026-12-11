import { createContext, useContext, type ReactNode } from 'react';

import type { ControlSize } from './control-size';

/**
 * The control size of an area.
 *
 * Rule: all controls of one strip — button, IconButton, field, Select, search — share
 * one height. Without a provider every control takes its default, and all defaults are
 * `lg` (40 px). Inside a table row the area declares `<ControlSizeProvider size="sm">`
 * (DataTable does) and every control in it is 32 px, with no `size` on each. An
 * explicit `size` prop is stronger than the context: set it only when a control
 * deliberately leaves its strip (almost never).
 */
const ControlSizeContext = createContext<ControlSize | undefined>(undefined);

export function ControlSizeProvider({
  size,
  children,
}: {
  size: ControlSize;
  children: ReactNode;
}) {
  return <ControlSizeContext.Provider value={size}>{children}</ControlSizeContext.Provider>;
}

/** The control's size: explicit prop → the area's size (provider) → the component's default. */
export function useControlSize(explicit: ControlSize | undefined, fallback: ControlSize) {
  const scoped = useContext(ControlSizeContext);
  return explicit ?? scoped ?? fallback;
}

/** Only the area's size (no default) — for components with a default of their own. */
export function useScopedControlSize(): ControlSize | undefined {
  return useContext(ControlSizeContext);
}
