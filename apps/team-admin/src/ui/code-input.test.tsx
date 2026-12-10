import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CodeInput, type CodeAlphabet } from './code-input';

// A controlled host: CodeInput keeps no state of its own.
function Harness({
  length = 6,
  alphabet = 'numeric' as CodeAlphabet,
  onComplete,
}: {
  length?: number;
  alphabet?: CodeAlphabet;
  onComplete?: (v: string) => void;
}) {
  const [value, setValue] = useState('');
  return (
    <>
      <CodeInput
        value={value}
        onChange={setValue}
        length={length}
        alphabet={alphabet}
        onComplete={onComplete}
        aria-label="Code"
      />
      <output data-testid="value">{value}</output>
    </>
  );
}

const cells = (): HTMLInputElement[] => screen.getAllByRole('textbox') as HTMLInputElement[];

// A missing cell fails the test at once instead of a quiet undefined.
const cell = (i: number): HTMLInputElement => {
  const el = cells()[i];
  if (!el) throw new Error(`no cell at index ${i}`);
  return el;
};
const current = (): string => screen.getByTestId('value').textContent ?? '';

describe('CodeInput', () => {
  it('draws one cell per character', () => {
    render(<Harness length={6} />);
    expect(cells()).toHaveLength(6);
  });

  it('typing digits fills the cells and moves the focus', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(cell(0));
    await user.keyboard('123');
    expect(current()).toBe('123');
    expect(cell(3)).toHaveFocus();
  });

  it('drops characters outside the alphabet', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(cell(0));
    await user.keyboard('1a2b3');
    expect(current()).toBe('123');
  });

  it('calls onComplete once per complete code', async () => {
    const user = userEvent.setup();
    const onComplete = vi.fn();
    render(<Harness onComplete={onComplete} />);
    await user.click(cell(0));
    await user.keyboard('603434');
    expect(onComplete).toHaveBeenCalledExactlyOnceWith('603434');
  });

  it('spreads a pasted code over the cells, ignoring separators', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(cell(0));
    await user.paste('603 434');
    expect(current()).toBe('603434');
  });

  it('spreads autofill of the whole string into one cell over the cells', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(cell(0), '603434');
    expect(current()).toBe('603434');
  });

  it('backspace clears the cell, a second one moves left', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(cell(0));
    await user.keyboard('12');
    await user.keyboard('{Backspace}');
    expect(current()).toBe('1');
    await user.keyboard('{Backspace}');
    expect(current()).toBe('');
    expect(cell(0)).toHaveFocus();
  });

  it('arrows move the focus between cells', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(cell(0));
    await user.keyboard('{ArrowRight}');
    expect(cell(1)).toHaveFocus();
    await user.keyboard('{ArrowLeft}');
    expect(cell(0)).toHaveFocus();
  });

  it('hex mode takes A–F and upper-cases them', async () => {
    const user = userEvent.setup();
    render(<Harness length={8} alphabet="hex" />);
    await user.click(cell(0));
    await user.keyboard('3f9a2b7c');
    expect(current()).toBe('3F9A2B7C');
  });

  it('hex mode drops letters outside A–F', async () => {
    const user = userEvent.setup();
    render(<Harness length={8} alphabet="hex" />);
    await user.click(cell(0));
    await user.keyboard('3fzz9');
    expect(current()).toBe('3F9');
  });

  it('takes no more characters than cells', async () => {
    const user = userEvent.setup();
    render(<Harness length={6} />);
    await user.click(cell(0));
    await user.paste('12345678');
    expect(current()).toBe('123456');
  });

  it('names every cell with its position', () => {
    render(<Harness length={6} />);
    expect(screen.getByLabelText('Code 1/6')).toBeInTheDocument();
    expect(screen.getByLabelText('Code 6/6')).toBeInTheDocument();
  });
});
