import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import {
  effectiveEnvironment,
  EnvironmentGlow,
  EnvironmentGlowFrame,
  useEnvironmentGlowFramed,
} from './environment';

describe('effectiveEnvironment', () => {
  it('takes the profile environment first', () => {
    expect(effectiveEnvironment('staging', { name: 'Production' })).toBe('staging');
    expect(effectiveEnvironment('development', null)).toBe('development');
  });

  it('falls back to a «Production» group when the profile has none', () => {
    expect(effectiveEnvironment('none', { name: 'Прод' })).toBe('production');
    expect(effectiveEnvironment(undefined, { name: 'prod-eu' })).toBe('production');
    expect(effectiveEnvironment('none', { name: 'Продажи' })).toBe('none');
    expect(effectiveEnvironment(undefined, null)).toBe('none');
  });
});

describe('EnvironmentGlow', () => {
  it('draws nothing for no environment', () => {
    const { container } = render(
      <>
        <EnvironmentGlow env="none" />
        <EnvironmentGlow env={undefined} />
      </>,
    );
    expect(container.querySelector('[data-slot="env-glow"]')).toBeNull();
  });

  it('is a hidden, inert layer tagged with its environment', () => {
    const { container } = render(<EnvironmentGlow env="test" className="z-[4]" />);
    const glow = container.querySelector('[data-slot="env-glow"]')!;
    expect(glow.getAttribute('aria-hidden')).toBe('true');
    expect(glow.getAttribute('data-env')).toBe('test');
    expect(glow.className).toContain('env-glow');
    expect(glow.className).toContain('z-[4]');
    expect(glow.childElementCount).toBe(0);
  });

  it('tells the panes inside a glowing area not to glow again', () => {
    let seen: boolean[] = [];
    const Probe = () => {
      seen.push(useEnvironmentGlowFramed());
      return null;
    };
    render(<Probe />);
    render(
      <EnvironmentGlowFrame value>
        <Probe />
      </EnvironmentGlowFrame>,
    );
    expect(seen).toEqual([false, true]);
    seen = [];
  });
});
