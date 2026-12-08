import { toast as sonner } from 'sonner';
import { create } from 'zustand';

import { t } from '../../shared/i18n';
import type { StepDraft } from './model';

/**
 * «Сохранить как runbook» (ADR-0032): the generic hook a module calls after
 * one of its actions succeeded. It offers the action, with the same typed
 * fields, as a runbook step; nothing is saved unless the user takes it.
 * Small and eager on purpose: the dialog behind it is a lazy chunk.
 */
interface OfferState {
  /** The step the save dialog is open for. */
  draft: StepDraft | null;
  open: (draft: StepDraft) => void;
  close: () => void;
}

export const useStepOffer = create<OfferState>((set) => ({
  draft: null,
  open: (draft) => set({ draft }),
  close: () => set({ draft: null }),
}));

/** One offer at a time: a newer action replaces the toast of an older one. */
const OFFER_TOAST = 'automation-step-offer';

export function offerRunbookStep(draft: StepDraft): void {
  sonner(t('auto.offer'), {
    id: OFFER_TOAST,
    duration: 8000,
    action: {
      label: t('auto.offerAction'),
      onClick: () => useStepOffer.getState().open(draft),
    },
  });
}
