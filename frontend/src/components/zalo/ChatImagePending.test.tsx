import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { translations } from '../../i18n/translations';

vi.mock('../../context/AppContext', () => ({ useApp: () => ({ t: translations.vi }) }));

import { ChatImagePending } from './ChatImagePending';

describe('ChatImagePending', () => {
  it('names a Zalo PC placeholder without a saved file, with no upload spinner', () => {
    render(<ChatImagePending m={{ status: 'zalo_pc' }} isOut={false} />);
    expect(screen.getByText('Ảnh từ Zalo PC')).toBeInTheDocument();
    expect(screen.queryByText('Đang tải ảnh lên Zalo...')).toBeNull();
  });

  it('shows the upload spinner for a photo being sent', () => {
    render(<ChatImagePending m={{ status: 'sent' }} isOut />);
    expect(screen.getByText('Đang tải ảnh lên Zalo...')).toBeInTheDocument();
  });

  it('has an English label', () => {
    expect(translations.en.dashboard.storage.pcImportPhotoPlaceholder).toBe('Photo from Zalo PC');
  });
});
