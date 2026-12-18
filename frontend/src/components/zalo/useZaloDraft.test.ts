import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ZaloMessage } from '../../types';
import { discardAccountDrafts, rememberChat, resumeChat, useZaloDraft } from './useZaloDraft';

afterEach(() => {
  discardAccountDrafts('u1');
  discardAccountDrafts('u2');
  vi.restoreAllMocks();
});

it('resumes the last unfinished chat after leaving the tab, including replies, mentions and files', () => {
  const first = renderHook(() => useZaloDraft('u1', 'group'));
  const file = new File(['abc'], 'abc.txt');
  rememberChat('u1', 'group');
  act(() => {
    first.result.current.setComposerText('  @Nam\nđang gõ ');
    first.result.current.setMentionPicks([{ uid: '2', name: 'Nam' }]);
    first.result.current.setReplyTo({ id: 42 } as ZaloMessage);
    first.result.current.setAttachments([{ id: 1, file }]);
  });
  first.unmount();
  expect(resumeChat('u1')).toBe('group');
  const again = renderHook(() => useZaloDraft('u1', resumeChat('u1')));
  expect(again.result.current).toMatchObject({
    composerText: '  @Nam\nđang gõ ', replyTo: { id: 42 },
    mentionPicks: [{ uid: '2', name: 'Nam' }], attachments: [{ id: 1, file }],
  });
  act(() => again.result.current.clearSentDraft());
  expect(resumeChat('u1')).toBe('');
});

it('isolates conversations and accounts, including late send acknowledgements', () => {
  const { result, rerender } = renderHook(({ uid, thread }) => useZaloDraft(uid, thread),
    { initialProps: { uid: 'u1', thread: 'a' } });
  act(() => result.current.setComposerText('one'));
  const sent = result.current.clearSentDraft;
  rerender({ uid: 'u1', thread: 'b' });
  expect(result.current.composerText).toBe('');
  act(() => result.current.setComposerText('two'));
  act(sent);
  expect(result.current.composerText).toBe('two');
  expect(result.current.getDraft('a')).toBeUndefined();
  rerender({ uid: 'u2', thread: 'b' });
  expect(result.current.composerText).toBe('');
  rerender({ uid: 'u1', thread: 'b' });
  expect(result.current.composerText).toBe('two');
  act(() => result.current.setComposerText(''));
  expect(result.current.getDraft('b')).toBeUndefined();
});

it('keeps newer edits when an earlier send completes after remount', () => {
  const first = renderHook(() => useZaloDraft('u1', 'a'));
  act(() => first.result.current.setComposerText('sent'));
  const sent = first.result.current.clearSentDraft;
  first.unmount();
  const next = renderHook(() => useZaloDraft('u1', 'a'));
  act(() => next.result.current.setComposerText('new text'));
  act(sent);
  expect(next.result.current.composerText).toBe('new text');
});

it('releases preview URLs on removal and logout', () => {
  const revoke = vi.fn();
  vi.stubGlobal('URL', { revokeObjectURL: revoke });
  try {
    const { result } = renderHook(() => useZaloDraft('u1', 'a'));
    const file = new File(['abc'], 'abc.png');
    act(() => result.current.setAttachments([{ id: 1, file, previewUrl: 'one' }, { id: 2, file, previewUrl: 'two' }]));
    act(() => result.current.setAttachments((files) => files.slice(1)));
    expect(revoke).toHaveBeenCalledWith('one');
    act(() => discardAccountDrafts('u1'));
    expect(revoke).toHaveBeenCalledWith('two');
    expect(result.current.attachments).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('restores an image-only draft with its preview and drops only sent images', () => {
  const revoke = vi.fn();
  vi.stubGlobal('URL', { revokeObjectURL: revoke });
  try {
    const first = renderHook(() => useZaloDraft('u1', 'chat'));
    const photo = new File(['photo'], 'image.png', { type: 'image/png' });
    rememberChat('u1', 'chat');
    act(() => first.result.current.setAttachments([{ id: 1, file: photo, previewUrl: 'blob:first' }]));
    first.unmount();
    expect(resumeChat('u1')).toBe('chat');
    const again = renderHook(() => useZaloDraft('u1', 'chat'));
    expect(again.result.current.attachments[0].file).toBe(photo);
    expect(again.result.current.attachments[0].previewUrl).toBe('blob:first');
    expect(revoke).not.toHaveBeenCalled();
    const sent = again.result.current.clearSentDraft;
    act(() => again.result.current.setAttachments((files) => [...files, { id: 2, file: photo, previewUrl: 'blob:next' }]));
    act(sent);
    expect(revoke).toHaveBeenCalledWith('blob:first');
    expect(again.result.current.attachments.map((a) => a.previewUrl)).toEqual(['blob:next']);
    act(() => again.result.current.clearSentDraft());
    expect(resumeChat('u1')).toBe('');
    expect(revoke).toHaveBeenCalledWith('blob:next');
  } finally {
    vi.unstubAllGlobals();
  }
});
