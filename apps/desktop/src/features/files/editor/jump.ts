import { create } from 'zustand';

/**
 * «Open at line N» for an editor tab (links between sections, ADR-0030): a
 * request per document key; `n` makes a repeated request for the same line
 * move the cursor again.
 */
interface JumpState {
  byKey: Record<string, { line: number; n: number }>;
  request: (key: string, line: number) => void;
}

export const useEditorJump = create<JumpState>((set) => ({
  byKey: {},
  request: (key, line) =>
    set((s) => ({
      byKey: { ...s.byKey, [key]: { line, n: (s.byKey[key]?.n ?? 0) + 1 } },
    })),
}));
