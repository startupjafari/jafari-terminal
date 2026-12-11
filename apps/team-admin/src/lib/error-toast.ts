import { toast } from 'sonner';

/**
 * A failed action — a refused sign-in, a save the server rejected, a network error —
 * shows as a toast in the bottom right corner, not as a block inside the form
 * (StudentHub's rule, shared/lib/use-error-toast.ts). A block above the buttons moves the
 * fields and the buttons from under the pointer at the moment of the retry, and in a long
 * form it sits above the fold where the person who pressed «Save» at the bottom never
 * sees it. Errors of one field stay under that field.
 *
 * Every refusal is its own toast: two failed attempts leave two toasts stacked, so the
 * person sees that the second press did something. `undefined` shows nothing.
 */
export function showError(text: string | undefined) {
  if (text) toast.error(text);
}
