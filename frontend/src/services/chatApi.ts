import { apiClient } from './api';
import type {
  ChatAction,
  ChatPdfUploadResult,
  ChatProvider,
  ChatSessionDetail,
  ChatSessionSummary,
  ChatSettings,
} from '../types/chat';

const API_BASE: string = (import.meta as any).env?.VITE_API_BASE || 'http://127.0.0.1:8000/api/v1';

export interface StreamCallbacks {
  onSession?: (data: { id: string; title: string }) => void;
  onDelta?: (content: string) => void;
  onToolStart?: (name: string) => void;
  onToolEnd?: (name: string, ok: boolean) => void;
  onAction?: (action: ChatAction) => void;
  onDone?: (sessionId: string) => void;
  onError?: (code: string, message: string) => void;
}

export async function streamChatMessage(
  payload: {
    message: string;
    session_id?: string | null;
    pdf_name?: string | null;
    pdf_text?: string | null;
  },
  callbacks: StreamCallbacks,
  signal?: AbortSignal
): Promise<void> {
  const res = await fetch(`${API_BASE}/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });

  if (!res.ok || !res.body) {
    callbacks.onError?.('http_error', `Không thể kết nối máy chủ AI (${res.status}).`);
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const dispatchBlock = (block: string) => {
    const lines = block.split(/\r?\n/);
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) return;
    let parsed: any;
    try {
      parsed = JSON.parse(dataLines.join('\n'));
    } catch {
      return;
    }

    switch (eventName) {
      case 'session':
        callbacks.onSession?.(parsed);
        break;
      case 'delta':
        if (parsed.content) callbacks.onDelta?.(parsed.content);
        break;
      case 'tool_start':
        callbacks.onToolStart?.(parsed.name);
        break;
      case 'tool_end':
        callbacks.onToolEnd?.(parsed.name, Boolean(parsed.ok));
        break;
      case 'action':
        callbacks.onAction?.(parsed as ChatAction);
        break;
      case 'done':
        callbacks.onDone?.(parsed.session_id);
        break;
      case 'error':
        callbacks.onError?.(parsed.code || 'error', parsed.message || 'Đã xảy ra lỗi.');
        break;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split(/\r?\n\r?\n/);
    buffer = parts.pop() || '';
    for (const part of parts) {
      if (part.trim()) dispatchBlock(part);
    }
  }
  if (buffer.trim()) dispatchBlock(buffer);
}

export async function getChatSessions(limit = 30): Promise<ChatSessionSummary[]> {
  const res = await apiClient.get<{ sessions: ChatSessionSummary[] }>('/chat/sessions', { params: { limit } });
  return res.data.sessions || [];
}

export async function getChatSession(sessionId: string): Promise<ChatSessionDetail> {
  const res = await apiClient.get<ChatSessionDetail>(`/chat/sessions/${sessionId}`);
  return res.data;
}

export async function deleteChatSession(sessionId: string): Promise<void> {
  await apiClient.delete(`/chat/sessions/${sessionId}`);
}

export async function uploadPdfForChat(file: File): Promise<ChatPdfUploadResult> {
  const form = new FormData();
  form.append('file', file);
  const res = await apiClient.post<ChatPdfUploadResult>('/chat/upload-pdf', form, {
    headers: { 'Content-Type': 'multipart/form-data' },
  });
  return res.data;
}

export async function getChatSettings(): Promise<ChatSettings> {
  const res = await apiClient.get<ChatSettings>('/settings/chat');
  return res.data;
}

export async function updateChatSettings(settings: {
  provider?: ChatProvider;
  api_key?: string;
  model?: string;
  base_url?: string;
}): Promise<void> {
  await apiClient.post('/settings/chat', settings);
}
