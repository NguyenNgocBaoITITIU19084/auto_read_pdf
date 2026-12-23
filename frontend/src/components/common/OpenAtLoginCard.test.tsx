import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { translations } from '../../i18n/translations';

const addToast = vi.fn();
vi.mock('../../context/AppContext', () => ({ useApp: () => ({ t: translations.vi, addToast }) }));

import { OpenAtLoginCard } from './OpenAtLoginCard';

const setApi = (get: object, set = vi.fn()) => {
  (window as any).electronAPI = { getOpenAtLogin: vi.fn().mockResolvedValue(get), setOpenAtLogin: set };
  return set;
};

describe('OpenAtLoginCard', () => {
  beforeEach(() => addToast.mockReset());

  it('turns opening at login on', async () => {
    const set = setApi({ supported: true, enabled: false }, vi.fn().mockResolvedValue({ supported: true, enabled: true }));
    render(<OpenAtLoginCard />);
    fireEvent.click(await screen.findByRole('switch'));
    await waitFor(() => expect(screen.getByRole('switch')).toBeChecked());
    expect(set).toHaveBeenCalledWith(true);
    expect(addToast).not.toHaveBeenCalled();
  });

  it('says so when the system did not take the change', async () => {
    setApi({ supported: true, enabled: false }, vi.fn().mockResolvedValue({ supported: true, enabled: false }));
    render(<OpenAtLoginCard />);
    fireEvent.click(await screen.findByRole('switch'));
    await waitFor(() => expect(addToast).toHaveBeenCalledWith(translations.vi.settingsCenter.openAtLoginFailed, 'error'));
  });

  it('is hidden where it is not supported', async () => {
    setApi({ supported: false, enabled: false });
    const { container } = render(<OpenAtLoginCard />);
    await Promise.resolve();
    expect(container).toBeEmptyDOMElement();
  });
});
