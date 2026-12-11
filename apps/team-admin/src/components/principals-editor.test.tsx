import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { OsUser } from '@jafari-terminal/shared-types/team';

import { PrincipalsEditor } from './principals-editor';

function Harness({
  initial,
  onChange,
  showErrors,
}: {
  initial: OsUser[];
  onChange?: (rows: OsUser[]) => void;
  showErrors?: boolean;
}) {
  const [rows, setRows] = useState(initial);
  return (
    <PrincipalsEditor
      value={rows}
      suggestions={['env-prod', 'env-staging', 'grp-billing']}
      showErrors={showErrors}
      onChange={(next) => {
        setRows(next);
        onChange?.(next);
      }}
    />
  );
}

describe('PrincipalsEditor', () => {
  it('explains what an empty table means', () => {
    render(<Harness initial={[]} />);
    expect(
      screen.getByText(/nobody can log in to this server with team certificates/i),
    ).toBeInTheDocument();
  });

  it('adds an OS user and its principals from the keyboard', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness initial={[]} onChange={onChange} />);

    await user.click(screen.getByRole('button', { name: 'Add OS user' }));
    await user.type(screen.getByRole('textbox', { name: 'OS user' }), 'deploy');
    const principals = screen.getByRole('combobox', { name: 'Principals for deploy' });
    await user.type(principals, 'env-prod{Enter}grp-billing,');

    expect(onChange).toHaveBeenLastCalledWith([
      { user: 'deploy', principals: ['env-prod', 'grp-billing'] },
    ]);
    const chips = screen.getByRole('list', { name: 'Principals for deploy' });
    expect(
      within(chips)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['env-prod', 'grp-billing']);
  });

  it('picks principals from the list and says who logs in', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness initial={[{ user: 'deploy', principals: [] }]} onChange={onChange} />);

    await user.click(screen.getByRole('combobox', { name: 'Principals for deploy' }));
    const list = await screen.findByRole('listbox', { name: 'Principals for deploy' });
    await user.click(within(list).getByRole('option', { name: /grp-billing/ }));
    expect(onChange).toHaveBeenLastCalledWith([{ user: 'deploy', principals: ['grp-billing'] }]);
    expect(within(list).getByRole('option', { name: /grp-billing/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    // Arrows and Enter pick too; a second click takes a principal away.
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onChange).toHaveBeenLastCalledWith([
      { user: 'deploy', principals: ['grp-billing', 'env-prod'] },
    ]);
    await user.click(within(list).getByRole('option', { name: /grp-billing/ }));
    expect(onChange).toHaveBeenLastCalledWith([{ user: 'deploy', principals: ['env-prod'] }]);
    expect(screen.getByText('Members with access to: env-prod')).toBeInTheDocument();
  });

  it('rejects a principal that sshd would not match and keeps the text for fixing', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness initial={[{ user: 'www', principals: [] }]} onChange={onChange} />);

    const input = screen.getByRole('combobox', { name: 'Principals for www' });
    await user.type(input, 'Env Prod{Enter}');

    expect(screen.getByRole('alert')).toHaveTextContent(/lowercase Latin letters/);
    expect(input).toHaveValue('Env Prod');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('removes a principal by its button and by Backspace', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <Harness
        initial={[{ user: 'deploy', principals: ['env-prod', 'env-staging', 'grp-billing'] }]}
        onChange={onChange}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Remove env-staging' }));
    expect(onChange).toHaveBeenLastCalledWith([
      { user: 'deploy', principals: ['env-prod', 'grp-billing'] },
    ]);

    await user.click(screen.getByRole('combobox', { name: 'Principals for deploy' }));
    await user.keyboard('{Backspace}');
    expect(onChange).toHaveBeenLastCalledWith([{ user: 'deploy', principals: ['env-prod'] }]);
  });

  it('removes a whole row', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <Harness
        initial={[
          { user: 'deploy', principals: ['env-prod'] },
          { user: 'root', principals: ['grp-billing'] },
        ]}
        onChange={onChange}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Remove OS user root' }));
    expect(onChange).toHaveBeenLastCalledWith([{ user: 'deploy', principals: ['env-prod'] }]);
    expect(screen.queryByRole('group', { name: 'OS user root' })).not.toBeInTheDocument();
  });

  it('shows row problems once asked to', () => {
    render(
      <Harness
        showErrors
        initial={[
          { user: 'deploy', principals: [] },
          { user: 'deploy', principals: ['env-dev'] },
          { user: '', principals: ['env-dev'] },
        ]}
      />,
    );
    const alerts = screen.getAllByRole('alert').map((a) => a.textContent);
    expect(alerts).toContain('This OS user is already in the list.');
    expect(alerts).toContain(
      'Add at least one principal, otherwise nobody can log in as this user.',
    );
    expect(alerts).toContain('Enter the OS user name.');
  });
});
