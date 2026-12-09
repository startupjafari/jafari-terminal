import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { StepBadges, checkText, whenText } from './stepBadges';

// Automation layout v5 (common): one set of step badges for the editor, the runbook's
// steps and the launch preview.

const badges = (c: HTMLElement) =>
  [...c.querySelectorAll('[data-slot="badge"]')].map((b) => b.getAttribute('data-badge'));

describe('step badges', () => {
  it('shows nothing for a safe, plain step', () => {
    const { container } = render(<StepBadges when={{ type: 'always' }} />);
    expect(badges(container)).toEqual([]);
  });

  it('keeps one order: danger, read-only, sudo, condition, check, continue', () => {
    const { container } = render(
      <StepBadges
        danger="destructive"
        readOnly
        sudo
        when={{ type: 'prevOk' }}
        expect={{ fact: 'running', op: 'eq', value: true }}
        continueOnFailure
      />,
    );
    expect(badges(container)).toEqual(['danger', 'read', 'sudo', 'when', 'expect', 'continue']);
    expect(screen.getByText('опасно')).toBeInTheDocument();
    expect(screen.getByText('только чтение')).toBeInTheDocument();
    expect(screen.getByText('sudo')).toHaveAttribute('title', 'Через sudo');
  });

  it('short words with the full text as the title (a collapsed step)', () => {
    render(
      <StepBadges
        when={{ type: 'fact', check: { fact: 'running', op: 'eq', value: false } }}
        expect={{ fact: 'running', op: 'eq', value: true }}
        continueOnFailure
        optionalClassName="hidden"
      />,
    );
    expect(screen.getByText('условие').closest('[data-slot="badge"]')).toHaveAttribute(
      'title',
      'если у предыдущего шага работает = false',
    );
    expect(screen.getByText('проверка').closest('[data-slot="badge"]')).toHaveAttribute(
      'title',
      'ожидать: работает = true',
    );
    expect(screen.getByText('не прерывать')).toHaveClass('hidden');
  });

  it('spells the condition and the check out when detailed', () => {
    render(
      <StepBadges
        danger="caution"
        when={{ type: 'prevFailed' }}
        expect={{ fact: 'running', op: 'eq', value: true }}
        continueOnFailure
        detailed
      />,
    );
    expect(screen.getByText('осторожно')).toBeInTheDocument();
    expect(screen.getByText('если предыдущий шаг упал')).toBeInTheDocument();
    expect(screen.getByText('ожидать: работает = true')).toBeInTheDocument();
    expect(screen.getByText('Продолжать при ошибке')).toBeInTheDocument();
  });

  it('words a check and a condition in the UI language', () => {
    expect(checkText({ fact: 'running', op: 'eq', value: false })).toBe('работает = false');
    expect(whenText({ type: 'always' })).toBeNull();
    expect(whenText({ type: 'prevOk' })).toBe('если предыдущий шаг успешен');
  });
});
