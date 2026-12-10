import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

/**
 * twMerge that knows the typography roles of styles/index.css (`text-title`,
 * `text-body`…). Without it `text-title` would count as a text colour:
 * `cn('text-title', 'text-muted-foreground')` would drop the size, and
 * `cn('text-body', 'text-xs')` would keep both sizes.
 */
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ['title', 'heading', 'body', 'label', 'caption', 'mono', 'display'],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * `onMouseEnter` handler of a line with `truncate`: the full text in a tooltip, but
 * only when the line is really cut — a title that repeats a fully visible text is noise.
 */
export function titleIfTruncated(e: { currentTarget: HTMLElement }) {
  const el = e.currentTarget;
  if (el.scrollWidth > el.clientWidth) el.title = el.textContent ?? '';
  else el.removeAttribute('title');
}
