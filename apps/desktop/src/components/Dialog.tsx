import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

import { OS, dialogActionFirst, isMac } from '../app/platform';
import { cn } from '../shared/lib/utils';
import {
  Dialog as KitDialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../shared/ui/dialog';
import { Button } from './Button';

/**
 * Modal on StudentHub's Dialog (Radix): focus trap, portal, Select/Popover
 * inside work (a native <dialog> would trap their portals). It behaves like a
 * desktop dialog:
 *
 * - Esc (and ⌘. on macOS) runs the Cancel of its `DialogActions`, or `onClose`.
 * - A click outside does nothing, as with a system modal.
 * - Enter runs the default button of its `DialogActions` (see there).
 * - The ✕ is shown only when there is no Cancel button.
 * - Initial focus: `[data-autofocus]` or the first text field; otherwise the
 *   default button on macOS and Linux, the first control on Windows, and the
 *   dialog itself when the main answer must not be one keypress away.
 * - Header / scrollable body / footer (v4, ADR-0037): only the body scrolls, the
 *   title and the answer row stay in view however tall the body. A `DialogActions`
 *   placed inside the body (a form keeping its buttons inside its <form>) is moved
 *   into the footer and keeps submitting that form (`form` attribute).
 *
 * Yes/no questions with nothing else to show are native alerts instead
 * (`app/confirm.ts`).
 */
export function Dialog({
  open,
  title,
  description,
  onClose,
  children,
  footer,
  width = 460,
}: {
  open: boolean;
  title: string;
  description?: ReactNode;
  /** Dismissal: ✕, or Esc when the dialog has no `DialogActions`. */
  onClose: () => void;
  children: ReactNode;
  /** Usually `<DialogActions …/>`; forms put theirs inside the <form>. */
  footer?: ReactNode;
  width?: number;
}) {
  const cancelRef = useRef<(() => void) | null>(null);
  const [hasCancel, setHasCancel] = useState(false);
  // The footer row: `DialogActions` rendered in the body portal themselves into it.
  const [footerSlot, setFooterSlot] = useState<HTMLDivElement | null>(null);
  const scope = useMemo<ActionsScope>(
    () => ({
      footer: footerSlot,
      attach(cancel) {
        cancelRef.current = cancel;
        setHasCancel(true);
        return () => {
          if (cancelRef.current !== cancel) return;
          cancelRef.current = null;
          setHasCancel(false);
        };
      },
    }),
    [footerSlot],
  );
  const dismiss = () => (cancelRef.current ?? onClose)();

  return (
    <KitDialog open={open} onOpenChange={(o) => !o && dismiss()}>
      <DialogContent
        style={{ maxWidth: width }}
        showCloseButton={!hasCancel}
        // A system modal ignores clicks on the window behind it.
        onPointerDownOutside={(e) => e.preventDefault()}
        onKeyDown={(e) => onDialogKeyDown(e, dismiss)}
        onOpenAutoFocus={(e) => {
          const root = e.currentTarget as HTMLElement;
          const target = initialFocus(root);
          if (target) {
            e.preventDefault();
            target.focus();
          }
        }}
      >
        <DialogHeader className={hasCancel ? undefined : 'pr-8'}>
          <DialogTitle>{title}</DialogTitle>
          {description ? (
            <DialogDescription>{description}</DialogDescription>
          ) : (
            <DialogDescription className="sr-only">{title}</DialogDescription>
          )}
        </DialogHeader>
        <ActionsContext.Provider value={scope}>
          <DialogBody>{children}</DialogBody>
          {/* Always there (hidden while empty): the body's `DialogActions` move in. */}
          <DialogFooter ref={setFooterSlot} className="empty:hidden">
            {footer && <InFooter.Provider value>{footer}</InFooter.Provider>}
          </DialogFooter>
        </ActionsContext.Provider>
      </DialogContent>
    </KitDialog>
  );
}

/** One answer of a dialog. */
export interface DialogAction {
  /** What happens, as a verb: «Удалить», «Подключиться» (not «OK»). */
  label: ReactNode;
  /** Runs on click; leave out with `submit`. */
  onClick?: () => void;
  /** Submits the form the row sits in (or the form with id `form`). */
  submit?: boolean;
  form?: string;
  /**
   * Destroys something as a side effect the person did not pick by name
   * (HIG Alerts: not for «Удалить» they just chose). Red, and never the
   * default: Enter does not trigger it and it does not get initial focus.
   */
  destructive?: boolean;
  /**
   * Enter runs it and it takes initial focus (macOS, Linux). Defaults to
   * `!destructive`. Turn off where a stray Enter must not answer, e.g. trusting
   * a host key in a dialog that opens by itself.
   */
  isDefault?: boolean;
  disabled?: boolean;
  busy?: boolean;
  /** Accessible name when the label alone is ambiguous. */
  ariaLabel?: string;
}

export type DialogCancel =
  (() => void) | { label?: ReactNode; onClick: () => void; ariaLabel?: string };

const CANCEL_TEXT = 'Отмена';

/**
 * The answer row of a dialog: the main action plus Cancel, in the host OS
 * order. Windows (ContentDialog): main action leftmost, Cancel rightmost.
 * macOS (HIG Alerts) and GNOME: Cancel first, main action last (trailing).
 * `extra` buttons go to the leading edge on macOS/Linux and between the two
 * on Windows (ContentDialog's secondary button).
 *
 * Inside a `Dialog` it also wires the keys: Esc runs `cancel`, Enter in a
 * field, checkbox or on the dialog runs `primary` unless it is destructive
 * (GNOME HIG), and the ✕ goes away.
 */
export function DialogActions({
  primary,
  cancel,
  extra,
  className,
}: {
  primary: DialogAction;
  /** The safe way out; a bare function gets the label «Отмена». */
  cancel: DialogCancel;
  extra?: ReactNode;
  className?: string;
}) {
  const onCancel = typeof cancel === 'function' ? cancel : cancel.onClick;
  const latest = useRef(onCancel);
  useLayoutEffect(() => {
    latest.current = onCancel;
  });
  const scope = useContext(ActionsContext);
  const attach = scope?.attach;
  useLayoutEffect(() => attach?.(() => latest.current()), [attach]);

  // Inside a Dialog's body (a form keeping its buttons in its <form>): the row goes to
  // the dialog's footer, so it never scrolls away; its submit button keeps submitting
  // the form through the `form` attribute (the form gets an id when it has none).
  const inFooter = useContext(InFooter);
  const marker = useRef<HTMLSpanElement>(null);
  const autoId = useId();
  const [formId, setFormId] = useState<string | undefined>(undefined);
  const portal = scope?.footer && !inFooter ? scope.footer : null;
  useLayoutEffect(() => {
    if (!primary.submit || primary.form) return;
    const form = marker.current?.closest('form');
    if (!form) return;
    if (!form.id) form.id = `dlg-form-${autoId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
    setFormId(form.id);
  }, [primary.submit, primary.form, autoId]);
  const moved = portal !== null && (!primary.submit || !!primary.form || !!formId);

  const isDefault = primary.isDefault ?? !primary.destructive;
  const primaryButton = (
    <Button
      key="primary"
      variant={primary.destructive ? 'danger' : 'primary'}
      type={primary.submit ? 'submit' : 'button'}
      form={primary.form ?? (moved ? formId : undefined)}
      disabled={primary.disabled}
      busy={primary.busy}
      aria-label={primary.ariaLabel}
      data-dialog-primary=""
      data-dialog-default={isDefault ? '' : undefined}
      onClick={primary.onClick}
    >
      {primary.label}
    </Button>
  );
  const cancelButton = (
    <Button
      key="cancel"
      aria-label={typeof cancel === 'function' ? undefined : cancel.ariaLabel}
      data-dialog-cancel=""
      onClick={onCancel}
    >
      {(typeof cancel === 'function' ? null : cancel.label) ?? CANCEL_TEXT}
    </Button>
  );
  const row = (
    <div
      data-slot="dialog-actions"
      className={cn('flex items-center justify-end gap-2', className)}
    >
      {dialogActionFirst ? (
        <>
          {primaryButton}
          {extra}
          {cancelButton}
        </>
      ) : (
        <>
          {extra && <div className="mr-auto flex items-center gap-2">{extra}</div>}
          {cancelButton}
          {primaryButton}
        </>
      )}
    </div>
  );
  if (!scope || inFooter) return row;
  return (
    <>
      {/* Where the row was written: finds its <form>. */}
      <span ref={marker} hidden />
      {moved ? createPortal(row, portal) : row}
    </>
  );
}

interface ActionsScope {
  /** The dialog's footer row, once mounted. */
  footer: HTMLDivElement | null;
  /** A `DialogActions` announces its Cancel; returns the detach. */
  attach: (cancel: () => void) => () => void;
}

const ActionsContext = createContext<ActionsScope | null>(null);
/** True inside the dialog's own footer: a `DialogActions` there stays where it is. */
const InFooter = createContext(false);

/** Controls that give Enter a meaning of their own. */
const OWN_ENTER =
  'button, a[href], textarea, select, summary, [contenteditable=""], [contenteditable="true"], [role="combobox"], [role="listbox"], [role="option"], [role="menuitem"], [role="tab"], [role="slider"]';
/** Toggles ignore Enter (Space toggles), so Enter goes to the default button. */
const TOGGLE =
  '[role="checkbox"], [role="switch"], [role="radio"], input[type="checkbox"], input[type="radio"]';
const FIELD =
  '[data-autofocus], input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([disabled]), textarea';

function onDialogKeyDown(e: KeyboardEvent<HTMLElement>, dismiss: () => void) {
  // HIG: ⌘. cancels like Esc.
  if (isMac && e.metaKey && !e.shiftKey && !e.altKey && !e.ctrlKey && e.key === '.') {
    e.preventDefault();
    dismiss();
    return;
  }
  if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.nativeEvent.isComposing) return;
  const target = e.target instanceof Element ? e.target : null;
  if (!target) return;
  const toggle = target.closest(TOGGLE) !== null;
  if (!toggle && (e.nativeEvent.defaultPrevented || target.closest(OWN_ENTER))) return;
  const primary = e.currentTarget.querySelector<HTMLButtonElement>('[data-dialog-primary]');
  if (!primary) return;
  // Ours from here: no implicit form submission behind the default button's back.
  e.preventDefault();
  if (primary.hasAttribute('data-dialog-default') && !primary.disabled) primary.click();
}

function initialFocus(root: HTMLElement): HTMLElement | null {
  const field = root.querySelector<HTMLElement>(FIELD);
  if (field) return field;
  const primary = root.querySelector<HTMLButtonElement>('[data-dialog-primary]');
  if (!primary) return null;
  // Nothing that Enter or Space could fire by accident: the dialog itself.
  if (!primary.hasAttribute('data-dialog-default')) return root;
  // Windows has no default button unless set: Radix focuses the first control.
  if (OS === 'windows') return null;
  // macOS/GNOME focus the default button, never Cancel.
  return primary.disabled ? root : primary;
}
