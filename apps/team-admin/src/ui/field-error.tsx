import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

import { cn } from '../lib/utils';

// A field's error (StudentHub field-error). It stands in the label row on the right:
// a field whose first child is the label becomes a «label | error» grid by the
// `[data-field-error]` rule in styles/index.css. So an error adds no row under the
// field, and the form does not jump in height when it appears. The markup order stays
// «after the control»: a screen reader reads the field, then what is wrong with it.
//
// A text that does not fit is a marquee: the component measures itself and scrolls the
// text to its end and back. Under reduced motion it is cut with an ellipsis and the
// full text is in the tooltip.
//
// `role="alert"` is required, or a screen reader will not announce the text. An empty
// value renders nothing, so the call can be unconditional:
// <FieldError>{errors.name}</FieldError>.

/** Scroll speed in px per second; plus the pauses at both ends (keyframes). */
const MARQUEE_SPEED = 40;
const MARQUEE_MIN_SECONDS = 4;

export function FieldError({
  children: raw,
  className,
}: {
  children?: ReactNode;
  className?: string;
}) {
  const box = useRef<HTMLParagraphElement>(null);
  const text = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(0);
  const children = raw;
  const visible = Boolean(children);

  useLayoutEffect(() => {
    const boxEl = box.current;
    const textEl = text.current;
    if (!visible || !boxEl || !textEl) return;
    const measure = (): void => {
      const extra = textEl.scrollWidth - boxEl.clientWidth;
      setOverflow(extra > 1 ? Math.ceil(extra) : 0);
    };
    measure();
    // Without ResizeObserver (jsdom in tests) measure once when shown.
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(boxEl);
    observer.observe(textEl);
    return () => observer.disconnect();
  }, [visible, children]);

  if (!visible) return null;
  const style =
    overflow > 0
      ? ({
          '--sh-marquee-shift': `-${overflow}px`,
          '--sh-marquee-duration': `${Math.max(MARQUEE_MIN_SECONDS, overflow / MARQUEE_SPEED + 3)}s`,
        } as CSSProperties)
      : undefined;
  return (
    <p
      ref={box}
      role="alert"
      data-field-error=""
      title={overflow > 0 && typeof children === 'string' ? children : undefined}
      className={cn('min-w-0 overflow-hidden text-xs leading-5 text-destructive', className)}
    >
      <span
        ref={text}
        data-marquee={overflow > 0 ? '' : undefined}
        className="inline-block max-w-none whitespace-nowrap"
        style={style}
      >
        {children}
      </span>
    </p>
  );
}
