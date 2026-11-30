import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { translations } from '../../i18n/translations';

vi.mock('../../context/AppContext', () => ({ useApp: () => ({ t: translations.vi }) }));
const addToast = vi.fn();
vi.mock('../../context/ToastContext', () => ({ useToast: () => ({ addToast }) }));

import { CreateGroupDialog, ZaloGroupPanel } from './ZaloGroupPanel';
import type { ZaloConversation, ZaloGroupInfo } from '../../types';

const conv = { thread_id: 'g1', thread_type: 'group', display_name: 'Nhóm xe', avatar: '', left_at: '' } as ZaloConversation;

const info = (myRole: ZaloGroupInfo['myRole']): ZaloGroupInfo => ({
  groupId: 'g1', name: 'Nhóm xe', avatar: '', ownerId: myRole === 'owner' ? 'me' : 'boss', deputyIds: ['dep'], myRole,
  members: [
    { uid: myRole === 'owner' ? 'me' : 'boss', name: myRole === 'owner' ? 'Tôi' : 'Sếp', avatar: '', role: 'owner' },
    { uid: 'dep', name: 'Phó', avatar: '', role: 'deputy' },
    { uid: 'a', name: 'An', avatar: '', role: 'member' },
    ...(myRole === 'owner' ? [] : [{ uid: 'me', name: 'Tôi', avatar: '', role: myRole }]),
  ],
});

let api: Record<string, any>;
beforeEach(() => {
  api = {
    zaloGroupInfo: vi.fn(),
    zaloRenameGroup: vi.fn().mockResolvedValue({ ok: true }),
    zaloAddGroupMembers: vi.fn().mockResolvedValue({ errorMembers: [] }),
    zaloRemoveGroupMembers: vi.fn().mockResolvedValue({ errorMembers: [] }),
    zaloSetGroupDeputy: vi.fn().mockResolvedValue({ ok: true }),
    zaloLeaveGroup: vi.fn().mockResolvedValue({ ok: true }),
    zaloListFriends: vi.fn().mockResolvedValue([{ uid: 'f1', name: 'Bạn Một', avatar: '', phone: '' }, { uid: 'f2', name: 'Bạn Hai', avatar: '', phone: '' }]),
    zaloCreateGroup: vi.fn().mockResolvedValue({ groupId: 'gNew', errorMembers: [] }),
  };
  (window as any).electronAPI = api;
  addToast.mockReset();
});
afterEach(() => {
  delete (window as any).electronAPI;
});

const renderPanel = (role: ZaloGroupInfo['myRole'], over: Partial<ZaloConversation> = {}) => {
  api.zaloGroupInfo.mockResolvedValue(info(role));
  const onChanged = vi.fn();
  render(<ZaloGroupPanel conv={{ ...conv, ...over }} ownId="me" connected conversations={[]} onClose={() => {}} onChanged={onChanged} />);
  return onChanged;
};

describe('ZaloGroupPanel', () => {
  it('lists members with role badges and my role', async () => {
    renderPanel('member');
    await screen.findByText('Vai trò của bạn: Thành viên');
    expect(screen.getByText('Trưởng nhóm')).toBeInTheDocument();
    expect(screen.getByText('Phó nhóm')).toBeInTheDocument();
    // a plain member cannot rename, remove or appoint
    expect(screen.queryByLabelText('Đổi tên nhóm')).toBeNull();
    expect(screen.queryByLabelText('menu-a')).toBeNull();
  });

  it('the owner appoints a deputy and removes a member', async () => {
    const onChanged = renderPanel('owner');
    await screen.findByText('Vai trò của bạn: Trưởng nhóm');
    fireEvent.click(screen.getByLabelText('menu-a'));
    fireEvent.click(screen.getByText('Bổ nhiệm phó nhóm'));
    await waitFor(() => expect(api.zaloSetGroupDeputy).toHaveBeenCalledWith({ groupId: 'g1', memberId: 'a', on: true }));
    expect(onChanged).toHaveBeenCalled();

    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(await screen.findByLabelText('menu-dep'));
    expect(screen.getByText('Bỏ phó nhóm')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Xoá khỏi nhóm'));
    await waitFor(() => expect(api.zaloRemoveGroupMembers).toHaveBeenCalledWith({ groupId: 'g1', memberIds: ['dep'] }));
  });

  it('a deputy can remove plain members but not appoint', async () => {
    renderPanel('deputy');
    await screen.findByText('Vai trò của bạn: Phó nhóm');
    fireEvent.click(screen.getByLabelText('menu-a'));
    expect(screen.queryByText('Bổ nhiệm phó nhóm')).toBeNull();
    expect(screen.getByText('Xoá khỏi nhóm')).toBeInTheDocument();
    expect(screen.queryByLabelText('menu-dep')).toBeNull();
  });

  it('renames the group', async () => {
    renderPanel('deputy');
    fireEvent.click(await screen.findByLabelText('Đổi tên nhóm'));
    fireEvent.change(screen.getByPlaceholderText('Tên nhóm mới'), { target: { value: 'Đội Cát Lái' } });
    fireEvent.click(screen.getByText('Lưu'));
    await waitFor(() => expect(api.zaloRenameGroup).toHaveBeenCalledWith({ groupId: 'g1', name: 'Đội Cát Lái' }));
  });

  it('adds friends who are not yet members', async () => {
    renderPanel('member');
    fireEvent.click(await screen.findByText('Thêm thành viên'));
    fireEvent.click(await screen.findByText('Bạn Hai'));
    fireEvent.click(screen.getByText('Thêm (1)'));
    await waitFor(() => expect(api.zaloAddGroupMembers).toHaveBeenCalledWith({ groupId: 'g1', memberIds: ['f2'] }));
  });

  it('asks before leaving', async () => {
    renderPanel('member');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(await screen.findByText('Rời nhóm'));
    expect(confirm).toHaveBeenCalled();
    expect(api.zaloLeaveGroup).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByText('Rời nhóm'));
    await waitFor(() => expect(api.zaloLeaveGroup).toHaveBeenCalledWith({ groupId: 'g1' }));
  });

  it('a group we left shows the notice and does not ask Zalo', () => {
    renderPanel('member', { left_at: '2026-01-01' });
    expect(screen.getByText(/Bạn đã rời nhóm này/)).toBeInTheDocument();
    expect(api.zaloGroupInfo).not.toHaveBeenCalled();
  });
});

describe('CreateGroupDialog', () => {
  it('needs one person, then creates the group', async () => {
    const onCreated = vi.fn();
    render(<CreateGroupDialog conversations={[]} onClose={() => {}} onCreated={onCreated} />);
    fireEvent.change(screen.getByPlaceholderText(/Đội xe/), { target: { value: 'Nhóm mới' } });
    expect(screen.getByText('Tạo nhóm (0)')).toBeDisabled();
    fireEvent.click(await screen.findByText('Bạn Một'));
    expect(screen.getByText('Tạo nhóm (1)')).not.toBeDisabled();
    fireEvent.click(screen.getByText('Bạn Hai'));
    fireEvent.click(screen.getByText('Tạo nhóm (2)'));
    await waitFor(() => expect(api.zaloCreateGroup).toHaveBeenCalledWith({ name: 'Nhóm mới', memberIds: ['f1', 'f2'] }));
    expect(onCreated).toHaveBeenCalledWith('gNew', 'Nhóm mới');
  });
});
