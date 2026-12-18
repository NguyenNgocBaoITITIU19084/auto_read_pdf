import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { translations } from '../../i18n/translations';

let lang: 'vi' | 'en' = 'vi';
vi.mock('../../context/AppContext', () => ({ useApp: () => ({ t: translations[lang] }) }));

import { CallBubble, ForwardDialog, MentionText, MessageMenu, NoticeLine, PinnedBar, PinnedTag, QuoteBlock, ReceiptLine, RecalledTag, mentionOptions } from './ZaloChatParts';
import type { ZaloConversation, ZaloMessage, ZaloPinnedMessage } from '../../types';

const msg = (over: Partial<ZaloMessage> = {}): ZaloMessage => ({
  id: 1, msg_id: 'm1', thread_id: 't1', direction: 'out', sender_id: '', sender_name: '', msg_type: 'text',
  content: 'xin chào', media_url: '', booking_no: '', status: 'sent', created_at: '2026-01-01 10:00:00',
  cli_msg_id: 'c1', recalled_at: '', reactions: [], ...over,
});

describe('CallBubble', () => {
  it('shows a readable call line in Vietnamese and English', () => {
    const m = { direction: 'in' as const, content: 'x', call_json: '{"video":false,"missed":false,"duration":65}' };
    const { unmount } = render(<CallBubble m={m} />);
    expect(screen.getByText('Cuộc gọi thoại · 1 phút 5 giây')).toBeInTheDocument();
    unmount();
    lang = 'en';
    render(<CallBubble m={{ ...m, call_json: '{"missed":true,"video":true}' }} />);
    expect(screen.getByText('Missed video call')).toBeInTheDocument();
    lang = 'vi';
  });

  it('falls back to the stored sentence', () => {
    render(<CallBubble m={{ direction: 'in', content: 'Bạn bị nhỡ cuộc gọi nhóm', call_json: '' }} />);
    expect(screen.getByText('Bạn bị nhỡ cuộc gọi nhóm')).toBeInTheDocument();
  });
});

describe('quote, mentions, recalled, receipt', () => {
  it('renders the quoted message', () => {
    render(<QuoteBlock raw='{"sender_name":"An","text":"Booking?"}' isOut={false} />);
    expect(screen.getByText('An')).toBeInTheDocument();
    expect(screen.getByText('Booking?')).toBeInTheDocument();
  });

  it('names our own quoted message and jumps to it', () => {
    const onJump = vi.fn();
    render(
      <QuoteBlock
        quote={{ ref_id: 42, mine: true, sender_id: 'me', sender_name: '', text: 'Lấy cont chưa?' }}
        isOut={false}
        onJump={onJump}
      />
    );
    expect(screen.getByText('Bạn')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('quote-block'));
    expect(onJump).toHaveBeenCalledWith(42);
  });

  it('names a quoted member from the lookup, and does not jump to a message we do not have', () => {
    const onJump = vi.fn();
    render(
      <QuoteBlock
        quote={{ ref_id: null, mine: false, sender_id: 'u7', sender_name: '', text: 'cũ' }}
        isOut={false}
        nameOf={(uid) => (uid === 'u7' ? 'Cường' : '')}
        onJump={onJump}
      />
    );
    expect(screen.getByText('Cường')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('quote-block'));
    expect(onJump).not.toHaveBeenCalled();
  });

  it('highlights mentions', () => {
    const { container } = render(<MentionText content="Chào @An nhé" mentionsJson='[{"uid":"a","pos":5,"len":3}]' isOut={false} />);
    const span = container.querySelector('[data-mention="a"]');
    expect(span?.textContent).toBe('@An');
    expect(container.textContent).toBe('Chào @An nhé');
  });

  it('opens a profile from a mention, but not from @All', () => {
    const onMention = vi.fn();
    render(
      <MentionText
        content="@All @An nhé"
        mentionsJson='[{"uid":"-1","pos":0,"len":4},{"uid":"a","pos":5,"len":3}]'
        isOut={false}
        onMention={onMention}
      />
    );
    fireEvent.click(screen.getByText('@All'));
    expect(onMention).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '@An' }));
    expect(onMention).toHaveBeenCalledWith('a', '@An');
  });

  it('labels a recalled message', () => {
    render(<RecalledTag isOut={false} />);
    expect(screen.getByText('Đã thu hồi')).toBeInTheDocument();
  });

  it('shows seen with names in a group', () => {
    render(<ReceiptLine receipt={{ last_out_id: 1, status: 'seen', seen_by: ['An', 'Bình'] }} isGroup />);
    const el = screen.getByTestId('receipt-line');
    expect(el.getAttribute('aria-label')).toBe('Đã xem: An, Bình');
    // each face names its reader on hover
    const faces = screen.getAllByTestId('seen-face');
    expect(faces).toHaveLength(2);
    expect(faces[0].querySelector('[role=tooltip]')?.textContent).toBe('An');
    expect(faces[1].querySelector('[role=tooltip]')?.textContent).toBe('Bình');
  });

  it('names a lone reader and fills a missing name from the group members', () => {
    render(
      <ReceiptLine
        receipt={{ last_out_id: 1, status: 'seen', seen_by: ['u1'], seen_users: [{ uid: 'u1', name: '', avatar: '' }] }}
        isGroup
        resolve={(uid) => (uid === 'u1' ? { name: 'Kim Ngân', avatar: '' } : undefined)}
      />
    );
    const el = screen.getByTestId('receipt-line');
    expect(el.getAttribute('aria-label')).toBe('Đã xem: Kim Ngân');
    expect(screen.getByTestId('seen-face').querySelector('[role=tooltip]')?.textContent).toBe('Kim Ngân');
  });

  it('shows nothing without an outgoing message', () => {
    const { container } = render(<ReceiptLine receipt={{ last_out_id: null, status: '', seen_by: [] }} isGroup={false} />);
    expect(container.textContent).toBe('');
  });
});

describe('MessageMenu', () => {
  it('sends the picked action and toggles our own reaction off', () => {
    const onAction = vi.fn();
    const onClose = vi.fn();
    const m = msg({ reactions: [{ icon: '/-strong', count: 1, mine: true, names: [] }] });
    render(<MessageMenu m={m} x={0} y={0} connected onAction={onAction} onClose={onClose} />);
    fireEvent.click(screen.getByText('Trả lời'));
    expect(onAction).toHaveBeenLastCalledWith('reply');
    fireEvent.click(screen.getByLabelText('👍'));
    expect(onAction).toHaveBeenLastCalledWith({ react: '' });
    fireEvent.click(screen.getByLabelText('❤️'));
    expect(onAction).toHaveBeenLastCalledWith({ react: '/-heart' });
    expect(screen.getByText('Thu hồi')).toBeInTheDocument();
  });

  it('greys out Zalo actions for a synced message and hides recall on incoming', () => {
    render(<MessageMenu m={msg({ direction: 'in', cli_msg_id: '' })} x={0} y={0} connected onAction={() => {}} onClose={() => {}} />);
    expect(screen.getByText('Trả lời').closest('button')).toBeDisabled();
    expect(screen.getByText('Sao chép').closest('button')).not.toBeDisabled();
    expect(screen.queryByText('Thu hồi')).toBeNull();
    expect(screen.getByText('Trả lời').closest('button')?.getAttribute('title')).toMatch(/đồng bộ/);
  });
});

describe('MessageMenu scan', () => {
  it('offers booking scan for a photo, even offline', () => {
    const onAction = vi.fn();
    render(<MessageMenu m={msg({ msg_type: 'image', media_url: 'u' })} x={0} y={0} connected={false} canScan onAction={onAction} onClose={() => {}} />);
    fireEvent.click(screen.getByText('Quét booking'));
    expect(onAction).toHaveBeenCalledWith('scan');
  });

  it('has no scan item for plain text', () => {
    render(<MessageMenu m={msg()} x={0} y={0} connected onAction={() => {}} onClose={() => {}} />);
    expect(screen.queryByText('Quét booking')).toBeNull();
  });
});

describe('MessageMenu copy image', () => {
  it('copies a photo, even offline', () => {
    const onAction = vi.fn();
    render(<MessageMenu m={msg({ msg_type: 'image', media_url: 'u' })} x={0} y={0} connected={false} canCopyImage onAction={onAction} onClose={() => {}} />);
    fireEvent.click(screen.getByText('Sao chép ảnh'));
    expect(onAction).toHaveBeenCalledWith('copyImage');
  });

  it('is not offered for plain text', () => {
    render(<MessageMenu m={msg()} x={0} y={0} connected onAction={() => {}} onClose={() => {}} />);
    expect(screen.queryByText('Sao chép ảnh')).toBeNull();
  });
});

describe('MessageMenu attach to a fuel ticket', () => {
  it('opens the ticket picker for a photo or text, even offline', () => {
    const onAction = vi.fn();
    const onClose = vi.fn();
    render(<MessageMenu m={msg({ msg_type: 'image', media_url: 'u' })} x={0} y={0} connected={false} canAttachFuel onAction={onAction} onClose={onClose} />);
    fireEvent.click(screen.getByText('Gắn vào phiếu đổ dầu…'));
    expect(onAction).toHaveBeenCalledWith('attachFuel');
    expect(onClose).toHaveBeenCalled();
  });

  it('is disabled for a message already in a ticket', () => {
    const onAction = vi.fn();
    render(<MessageMenu m={msg({ fuel_status: 'added' })} x={0} y={0} connected canAttachFuel onAction={onAction} onClose={() => {}} />);
    const item = screen.getByText('Gắn vào phiếu đổ dầu…').closest('button')!;
    expect(item).toBeDisabled();
    expect(item).toHaveAttribute('title', 'Tin này đã thuộc một phiếu đổ dầu');
    fireEvent.click(item);
    expect(onAction).not.toHaveBeenCalled();
  });

  it('waits while the photo is being read into a ticket', () => {
    render(<MessageMenu m={msg({ msg_type: 'image', media_url: 'u', fuel_status: 'reading' })} x={0} y={0} connected canAttachFuel onAction={() => {}} onClose={() => {}} />);
    const item = screen.getByText('Gắn vào phiếu đổ dầu…').closest('button')!;
    expect(item).toBeDisabled();
    expect(item.title).toMatch(/đang được đọc/);
  });

  it('is not offered unless asked for', () => {
    render(<MessageMenu m={msg()} x={0} y={0} connected onAction={() => {}} onClose={() => {}} />);
    expect(screen.queryByText('Gắn vào phiếu đổ dầu…')).toBeNull();
  });
});

describe('MessageMenu fuel', () => {
  it('reads a message into the fuel log, even offline', () => {
    const onAction = vi.fn();
    render(<MessageMenu m={msg()} x={0} y={0} connected={false} canFuel onAction={onAction} onClose={() => {}} />);
    fireEvent.click(screen.getByText('Đọc vào sổ đổ dầu'));
    expect(onAction).toHaveBeenCalledWith('fuel');
  });

  it('is not offered when the message has nothing to read', () => {
    render(<MessageMenu m={msg()} x={0} y={0} connected onAction={() => {}} onClose={() => {}} />);
    expect(screen.queryByText('Đọc vào sổ đổ dầu')).toBeNull();
  });
});

describe('ForwardDialog', () => {
  it('forwards to the picked chats', () => {
    const convs = [
      { thread_id: 'a', display_name: 'An', thread_type: 'user' },
      { thread_id: 'g', display_name: 'Nhóm xe', thread_type: 'group' },
    ] as ZaloConversation[];
    const onSend = vi.fn();
    render(<ForwardDialog m={msg()} conversations={convs} busy={false} onSend={onSend} onClose={() => {}} />);
    fireEvent.change(screen.getByPlaceholderText('Tìm hội thoại...'), { target: { value: 'nhom' } });
    expect(screen.queryByText('An')).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('Tìm hội thoại...'), { target: { value: '' } });
    fireEvent.click(screen.getAllByRole('checkbox')[1]);
    fireEvent.click(screen.getByText('Chuyển tiếp (1)'));
    expect(onSend).toHaveBeenCalledWith([convs[1]]);
  });
});

describe('mentionOptions', () => {
  it('puts everyone first and matches without accents', () => {
    const members = [{ uid: '1', name: 'Đức', avatar: '' }, { uid: '2', name: 'Bình', avatar: '' }];
    expect(mentionOptions(members, '', 'Tất cả').map((m) => m.name)).toEqual(['Tất cả', 'Đức', 'Bình']);
    expect(mentionOptions(members, 'duc', 'Tất cả').map((m) => m.uid)).toEqual(['1']);
  });
});

describe('MessageMenu pin', () => {
  it('pins offline and on a synced message, and unpins a pinned one', () => {
    const onAction = vi.fn();
    const { unmount } = render(<MessageMenu m={msg({ cli_msg_id: '' })} x={0} y={0} connected={false} onAction={onAction} onClose={() => {}} />);
    fireEvent.click(screen.getByText('Ghim tin nhắn'));
    expect(onAction).toHaveBeenLastCalledWith('pin');
    unmount();
    render(<MessageMenu m={msg({ pinned: true })} x={0} y={0} connected onAction={onAction} onClose={() => {}} />);
    fireEvent.click(screen.getByText('Bỏ ghim'));
    expect(onAction).toHaveBeenLastCalledWith('unpin');
  });
});

describe('PinnedBar', () => {
  const pin = (over: Partial<ZaloPinnedMessage> = {}): ZaloPinnedMessage => ({
    id: 1, thread_id: 't1', direction: 'in', sender_id: 'u1', sender_name: 'Anh Tài', msg_type: 'text',
    content: 'Booking ABC', created_at: '2026-12-01 08:00:00', recalled_at: '', pinned_at: '2026-12-02 08:00:00',
    preview: 'Booking ABC', on_zalo: false, ...over,
  });

  it('shows nothing without pins', () => {
    const { container } = render(<PinnedBar pins={[]} onJump={() => {}} onUnpin={() => {}} />);
    expect(container.textContent).toBe('');
  });

  it('shows the latest pin, opens the rest, jumps and unpins', () => {
    const onJump = vi.fn();
    const onUnpin = vi.fn();
    const pins = [pin(), pin({ id: 2, direction: 'out', preview: '[Hình ảnh]', content: '' }), pin({ id: 3, recalled_at: 'x', content: '' })];
    render(<PinnedBar pins={pins} onJump={onJump} onUnpin={onUnpin} />);
    expect(screen.getByText('Booking ABC')).toBeInTheDocument();
    expect(screen.queryByText('[Hình ảnh]')).toBeNull();
    fireEvent.click(screen.getByText('Booking ABC'));
    expect(onJump).toHaveBeenLastCalledWith(pins[0]);
    fireEvent.click(screen.getByText('+2 tin ghim'));
    expect(screen.getByText('[Hình ảnh]')).toBeInTheDocument();
    expect(screen.getByText('Tin đã thu hồi')).toBeInTheDocument();
    fireEvent.click(screen.getAllByLabelText('Bỏ ghim')[1]);
    expect(onUnpin).toHaveBeenLastCalledWith(pins[1]);
  });
});

describe('PinnedTag and NoticeLine', () => {
  it('labels a pinned message and shows Zalo notices as a centred line', () => {
    render(<PinnedTag />);
    expect(screen.getByText('Đã ghim')).toBeInTheDocument();
    render(<NoticeLine text="Nguyễn Ngọc Bảo đã ghim tin nhắn Anh ơi" />);
    expect(screen.getByTestId('notice-line').textContent).toBe('Nguyễn Ngọc Bảo đã ghim tin nhắn Anh ơi');
  });
});
