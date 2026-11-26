import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import { ChatDrawer } from '../ChatDrawer';
import * as chatApi from '../../../services/chatApi';

vi.mock('../../../services/chatApi', () => ({
  getChatSettings: vi.fn().mockResolvedValue({
    provider: 'gemini',
    has_key: true,
    using_gemini_key: true,
    masked_key: 'AIza...1234',
    model: 'gemini-2.5-flash',
    base_url: '',
  }),
  getChatSessions: vi.fn().mockResolvedValue([]),
  getChatSession: vi.fn(),
  deleteChatSession: vi.fn(),
  updateChatSettings: vi.fn(),
  uploadPdfForChat: vi.fn(),
  streamChatMessage: vi.fn(),
}));

describe('ChatDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
  });

  it('opens on button click and Ctrl+K', () => {
    render(<ChatDrawer onConfirmZaloDraft={vi.fn()} />);
    expect(screen.queryByLabelText('Trợ lý nghiệp vụ AI')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTitle('Mở Trợ lý AI (Ctrl+K)'));
    expect(screen.getByLabelText('Trợ lý nghiệp vụ AI')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.queryByLabelText('Trợ lý nghiệp vụ AI')).not.toBeInTheDocument();
  });

  it('streams assistant response and confirms Zalo action card', async () => {
    const onConfirmZaloDraft = vi.fn();
    vi.mocked(chatApi.streamChatMessage).mockImplementation(async (_payload, callbacks) => {
      callbacks.onSession?.({ id: 'sess-1', title: 'Test' });
      callbacks.onDelta?.('Tôi đã soạn tin nhắn Zalo cho tài xế.');
      callbacks.onAction?.({
        type: 'zalo_draft',
        threadId: 'thread-99',
        recipientName: 'Anh Minh',
        text: 'Xe 51C-12345 lấy rỗng lúc 14h',
        bookingNo: 'BK12345',
      });
      callbacks.onDone?.('sess-1');
    });

    render(<ChatDrawer onConfirmZaloDraft={onConfirmZaloDraft} />);
    fireEvent.click(screen.getByTitle('Mở Trợ lý AI (Ctrl+K)'));

    const input = screen.getByPlaceholderText(/Hỏi về booking/i);
    fireEvent.change(input, { target: { value: 'Soạn tin Zalo cho anh Minh' } });
    fireEvent.click(screen.getByLabelText('Gửi tin nhắn'));

    await waitFor(() => {
      expect(screen.getByText('Tôi đã soạn tin nhắn Zalo cho tài xế.')).toBeInTheDocument();
      expect(screen.getByText('Anh Minh')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Xác nhận gửi qua Zalo'));
    expect(onConfirmZaloDraft).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'thread-99', recipientName: 'Anh Minh' }),
      'Xe 51C-12345 lấy rỗng lúc 14h'
    );
  });
});
