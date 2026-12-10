import * as React from 'react';

import { cn } from '../lib/utils';
import { AREA_SIZE, type ControlSize } from './control-size';
import { FIELD_BASE } from './input';

// Textarea in the Input look: the same radius, border, hover and focus halo. The size
// sets the minimum height and paddings; the height then follows `rows` / `className`.
function Textarea({
  className,
  size = 'md',
  ...props
}: React.ComponentProps<'textarea'> & { size?: ControlSize }) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(FIELD_BASE, AREA_SIZE[size], className)}
      {...props}
    />
  );
}

export { Textarea };
