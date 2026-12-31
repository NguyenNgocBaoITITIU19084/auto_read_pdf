import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { translations } from '../../i18n/translations';
import { readSavedFilters, SavedFilters } from './SavedFilters';

const labels = translations.vi.common.savedFilters;

beforeEach(() => {
  cleanup();
  localStorage.clear();
});

describe('SavedFilters', () => {
  it('saves the current filter under a name, replaces it by name and applies it later as saved', () => {
    const apply = vi.fn();
    const { rerender } = render(<SavedFilters storageKey="k" current={{ period: { days: 7 }, truck: 'A' }} onApply={apply} labels={labels} />);
    fireEvent.click(screen.getByRole('button', { name: labels.button }));
    fireEvent.change(screen.getByLabelText(labels.namePlaceholder), { target: { value: 'Tuần này xe A' } });
    fireEvent.click(screen.getByRole('button', { name: labels.save }));
    rerender(<SavedFilters storageKey="k" current={{ period: { days: 7 }, truck: 'B' }} onApply={apply} labels={labels} />);
    fireEvent.change(screen.getByLabelText(labels.namePlaceholder), { target: { value: 'Tuần này xe A' } });
    fireEvent.click(screen.getByRole('button', { name: labels.save }));
    expect(readSavedFilters('k')).toEqual([{ name: 'Tuần này xe A', value: { period: { days: 7 }, truck: 'B' } }]);
    // a rolling period stays rolling: what is kept is "7 days", not two dates
    fireEvent.click(screen.getByText('Tuần này xe A'));
    expect(apply).toHaveBeenCalledWith({ period: { days: 7 }, truck: 'B' });
  });

  it('keeps lists apart, removes and survives broken storage', () => {
    localStorage.setItem('broken', '{');
    expect(readSavedFilters('broken')).toEqual([]);
    localStorage.setItem('k', JSON.stringify([{ name: 'x', value: 1 }]));
    render(<SavedFilters storageKey="k" current={2} onApply={() => {}} labels={labels} canSave={false} />);
    fireEvent.click(screen.getByRole('button', { name: new RegExp(labels.button) }));
    expect((screen.getByRole('button', { name: labels.save }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: `${labels.remove} x` }));
    expect(readSavedFilters('k')).toEqual([]);
    expect(readSavedFilters('other')).toEqual([]);
  });
});
