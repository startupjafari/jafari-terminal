import { createContext, useContext, type ReactNode } from 'react';

import type { ControlSize } from './control-size';

/**
 * Размер контролов области (унификация v4, ADR-0037).
 *
 * Правило: все контролы одной полосы — кнопка, IconButton, поле, Select, поиск, фильтр —
 * одной высоты. Без провайдера каждый контрол берёт свой размер по умолчанию, и у всех
 * он даёт `--h-control` (32 px, «обычная» плотность — 40): Button `md`, поля `lg`,
 * IconButton `md`. Внутри строки таблицы/дерева/вкладки область объявляет
 * `<ControlSizeProvider size="sm">` — и все контролы в ней `--h-control-row` (24 px),
 * без `size` на каждом. Явный prop `size` у контрола сильнее контекста: ставьте его
 * только когда контрол намеренно выбивается из своей полосы (почти никогда).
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

/** Размер контрола: явный prop → размер области (провайдер) → умолчание компонента. */
export function useControlSize(explicit: ControlSize | undefined, fallback: ControlSize) {
  const scoped = useContext(ControlSizeContext);
  return explicit ?? scoped ?? fallback;
}

/** Только размер области (без умолчания) — для компонентов со своим умолчанием. */
export function useScopedControlSize(): ControlSize | undefined {
  return useContext(ControlSizeContext);
}
