import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bot,
  FileText,
  History,
  Maximize2,
  Minimize2,
  Paperclip,
  Plus,
  Send,
  Settings2,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import {
  deleteChatSession,
  getChatSession,
  getChatSessions,
  getChatSettings,
  streamChatMessage,
  updateChatSettings,
  uploadPdfForChat,
} from '../../services/chatApi';
import type {
  ChatAction,
  ChatMessage,
  ChatPdfUploadResult,
  ChatProvider,
  ChatSessionSummary,
  ChatSettings,
} from '../../types/chat';
import { ChatActionCard } from './ChatActionCard';

interface ChatDrawerProps {
  onConfirmZaloDraft: (action: ChatAction, editedText: string) => void;
}

const QUICK_PROMPTS = [
  'Thống kê sản lượng booking và container hiện tại',
  'Tìm các booking gần đây nhất',
  'Kiểm tra log lỗi hệ thống gần nhất',
  'Soạn tin nhắn Zalo báo lịch tàu cho tài xế',
];

const TOOL_LABELS: Record<string, string> = {
  search_bookings: 'Đang tra cứu Bookings...',
  search_containers: 'Đang tra cứu Containers...',
  get_vessels: 'Đang kiểm tra lịch tàu...',
  get_dashboard_summary: 'Đang tổng hợp thống kê...',
  check_eport_container: 'Đang kiểm tra ePort...',
  check_sp_itc_container: 'Đang kiểm tra SP-ITC...',
  search_emails: 'Đang tìm email Gmail...',
  get_recent_logs: 'Đang đọc log hệ thống...',
  prepare_zalo_message: 'Đang soạn thẻ xác nhận Zalo...',
};

export const ChatDrawer: React.FC<ChatDrawerProps> = ({ onConfirmZaloDraft }) => {
  const [isOpen, setIsOpen] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showSettings, setShowSettings] = useState(false);

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [attachedPdf, setAttachedPdf] = useState<ChatPdfUploadResult | null>(null);
  const [isUploadingPdf, setIsUploadingPdf] = useState(false);

  const [chatSettings, setChatSettings] = useState<ChatSettings | null>(null);
  const [providerDraft, setProviderDraft] = useState<ChatProvider>('gemini');
  const [keyDraft, setKeyDraft] = useState('');
  const [modelDraft, setModelDraft] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const loadSettings = useCallback(async () => {
    try {
      const cfg = await getChatSettings();
      setChatSettings(cfg);
      setProviderDraft(cfg.provider);
      setModelDraft(cfg.model);
    } catch {
      // ignore on offline/startup
    }
  }, []);

  const loadSessions = useCallback(async () => {
    try {
      const list = await getChatSessions();
      setSessions(list);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      void loadSettings();
      void loadSessions();
    }
  }, [isOpen, loadSettings, loadSessions]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, activeTool, isStreaming, errorMsg]);

  // Global Ctrl+K / Cmd+K shortcut to toggle the assistant drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleNewChat = () => {
    abortRef.current?.abort();
    setSessionId(null);
    setMessages([]);
    setAttachedPdf(null);
    setErrorMsg(null);
    setActiveTool(null);
    setShowHistory(false);
  };

  const handleSelectSession = async (id: string) => {
    try {
      const detail = await getChatSession(id);
      setSessionId(detail.id);
      setMessages(detail.messages || []);
      setShowHistory(false);
      setErrorMsg(null);
    } catch {
      setErrorMsg('Không thể tải cuộc trò chuyện này.');
    }
  };

  const handleDeleteSession = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    try {
      await deleteChatSession(id);
      setSessions((prev) => prev.filter((s) => s.id !== id));
      if (sessionId === id) {
        handleNewChat();
      }
    } catch {
      // ignore
    }
  };

  const handlePdfPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setIsUploadingPdf(true);
    setErrorMsg(null);
    try {
      const result = await uploadPdfForChat(file);
      setAttachedPdf(result);
    } catch (err: any) {
      setErrorMsg(err?.response?.data?.detail || 'Không thể đọc tệp PDF này.');
    } finally {
      setIsUploadingPdf(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    try {
      await updateChatSettings({
        provider: providerDraft,
        api_key: keyDraft.trim() ? keyDraft.trim() : undefined,
        model: modelDraft.trim(),
      });
      setKeyDraft('');
      await loadSettings();
      setShowSettings(false);
      setErrorMsg(null);
    } finally {
      setSavingSettings(false);
    }
  };

  const sendMessage = async (rawText?: string) => {
    const text = (rawText ?? input).trim();
    if (!text || isStreaming) return;

    const currentPdf = attachedPdf;
    if (!rawText) setInput('');
    setAttachedPdf(null);
    setErrorMsg(null);
    setIsStreaming(true);

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: text,
      pdf_name: currentPdf?.filename || null,
    };
    const assistantId = `a-${Date.now()}`;
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: 'assistant',
      content: '',
      actions: [],
    };

    setMessages((prev) => [...prev, userMsg, assistantMsg]);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      await streamChatMessage(
        {
          message: text,
          session_id: sessionId,
          pdf_name: currentPdf?.filename || null,
          pdf_text: currentPdf?.text || null,
        },
        {
          onSession: (s) => {
            setSessionId(s.id);
          },
          onDelta: (delta) => {
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, content: m.content + delta } : m))
            );
          },
          onToolStart: (name) => {
            setActiveTool(TOOL_LABELS[name] || `Đang chạy ${name}...`);
          },
          onToolEnd: () => {
            setActiveTool(null);
          },
          onAction: (action) => {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, actions: [...(m.actions || []), action] } : m
              )
            );
          },
          onError: (code, msg) => {
            setErrorMsg(msg);
            setMessages((prev) =>
              prev.filter((m) => !(m.id === assistantId && !m.content && !(m.actions && m.actions.length)))
            );
            if (code === 'missing_key' || code === 'invalid_key') {
              setShowSettings(true);
            }
          },
          onDone: () => {
            void loadSessions();
          },
        },
        controller.signal
      );
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        setErrorMsg('Mất kết nối khi trò chuyện với AI.');
      }
    } finally {
      setIsStreaming(false);
      setActiveTool(null);
      abortRef.current = null;
    }
  };

  return (
    <>
      {!isOpen && (
        <button
          type="button"
          onClick={() => setIsOpen(true)}
          title="Mở Trợ lý AI (Ctrl+K)"
          className="fixed bottom-5 right-5 z-40 flex items-center gap-2 rounded-full bg-blue-600 px-4 py-3 text-white shadow-lg hover:bg-blue-700 transition-all"
        >
          <Bot className="w-5 h-5" />
          <span className="text-xs font-semibold hidden sm:inline">Trợ lý AI</span>
        </button>
      )}

      {isOpen && (
        <aside
          aria-label="Trợ lý nghiệp vụ AI"
          className={`fixed top-0 right-0 z-50 h-screen bg-white dark:bg-slate-900 border-l border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col transition-all duration-200 ${
            isExpanded ? 'w-full sm:w-[680px]' : 'w-full sm:w-[420px]'
          }`}
        >
          {/* Header */}
          <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900">
            <div className="flex items-center gap-2 min-w-0">
              <div className="w-8 h-8 rounded-lg bg-blue-600/10 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                <Bot className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                  Trợ lý nghiệp vụ AI
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  {chatSettings
                    ? `${chatSettings.provider.toUpperCase()} • ${chatSettings.model || 'Chưa chọn model'}`
                    : 'Free Tier Assistant'}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={handleNewChat}
                title="Cuộc trò chuyện mới"
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-800"
              >
                <Plus className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowHistory((v) => !v);
                  setShowSettings(false);
                }}
                title="Lịch sử trò chuyện"
                className={`p-1.5 rounded-lg ${
                  showHistory
                    ? 'bg-blue-100 text-blue-600 dark:bg-blue-900/40 dark:text-blue-400'
                    : 'text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-800'
                }`}
              >
                <History className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowSettings((v) => !v);
                  setShowHistory(false);
                }}
                title="Cấu hình AI (Gemini / Groq)"
                className={`p-1.5 rounded-lg ${
                  showSettings
                    ? 'bg-blue-100 text-blue-600 dark:bg-blue-900/40 dark:text-blue-400'
                    : 'text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-800'
                }`}
              >
                <Settings2 className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setIsExpanded((v) => !v)}
                title={isExpanded ? 'Thu gọn' : 'Mở rộng'}
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-800 hidden sm:inline-flex"
              >
                {isExpanded ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
              </button>
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                title="Đóng (Ctrl+K)"
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Inline Settings Panel */}
          {showSettings && (
            <form
              onSubmit={handleSaveSettings}
              className="p-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 space-y-2.5 text-xs"
            >
              <div className="font-semibold text-slate-800 dark:text-slate-100">
                Cấu hình nhà cung cấp AI (Free Tier)
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-slate-500 mb-1">Provider</label>
                  <select
                    value={providerDraft}
                    onChange={(e) => {
                      const next = e.target.value as ChatProvider;
                      setProviderDraft(next);
                      if (next === 'gemini') setModelDraft('gemini-3.1-flash-lite');
                      if (next === 'groq') setModelDraft('llama-3.3-70b-versatile');
                    }}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5"
                  >
                    <option value="gemini">Google Gemini (Free)</option>
                    <option value="groq">Groq (Free)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-500 mb-1">Model</label>
                  <input
                    type="text"
                    value={modelDraft}
                    onChange={(e) => setModelDraft(e.target.value)}
                    placeholder="gemini-3.1-flash-lite"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5"
                  />
                </div>
              </div>
              <div>
                <label className="block text-slate-500 mb-1">
                  API Key{' '}
                  {chatSettings?.using_gemini_key && (
                    <span className="text-emerald-600 dark:text-emerald-400">
                      (Đang dùng chung Gemini Key sẵn có)
                    </span>
                  )}
                </label>
                <input
                  type="password"
                  value={keyDraft}
                  onChange={(e) => setKeyDraft(e.target.value)}
                  placeholder={chatSettings?.has_key ? 'Để trống nếu giữ key hiện tại' : 'Dán API Key vào đây'}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowSettings(false)}
                  className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700"
                >
                  Đóng
                </button>
                <button
                  type="submit"
                  disabled={savingSettings}
                  className="px-3 py-1 rounded-lg bg-blue-600 text-white font-medium hover:bg-blue-700 disabled:opacity-50"
                >
                  {savingSettings ? 'Đang lưu...' : 'Lưu'}
                </button>
              </div>
            </form>
          )}

          {/* History List */}
          {showHistory && (
            <div className="max-h-60 overflow-y-auto border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/90 p-2 space-y-1">
              {sessions.length === 0 ? (
                <div className="text-xs text-slate-400 text-center py-3">Chưa có lịch sử trò chuyện</div>
              ) : (
                sessions.map((s) => (
                  <div
                    key={s.id}
                    onClick={() => handleSelectSession(s.id)}
                    className={`flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg cursor-pointer text-xs ${
                      sessionId === s.id
                        ? 'bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300'
                        : 'hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    <span className="truncate">{s.title}</span>
                    <button
                      type="button"
                      onClick={(e) => handleDeleteSession(e, s.id)}
                      className="p-1 text-slate-400 hover:text-red-500 shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
          )}

          {/* Messages */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3">
            {messages.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center px-4">
                <div className="w-12 h-12 rounded-2xl bg-blue-600/10 text-blue-600 dark:text-blue-400 flex items-center justify-center mb-3">
                  <Sparkles className="w-6 h-6" />
                </div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white mb-1">
                  Xin chào! Tôi có thể giúp gì cho bạn?
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mb-4">
                  Tra cứu booking, container, ePort/SP-ITC, đọc file PDF, kiểm tra log hoặc soạn tin Zalo.
                </p>
                <div className="w-full space-y-2">
                  {QUICK_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => void sendMessage(prompt)}
                      className="w-full text-left text-xs px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700/80 hover:border-blue-400 hover:bg-blue-50/50 dark:hover:bg-blue-950/30 text-slate-700 dark:text-slate-200 transition-colors"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((msg, idx) => (
                <div
                  key={msg.id ?? idx}
                  className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
                >
                  {msg.pdf_name && (
                    <div className="mb-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-[11px] text-slate-600 dark:text-slate-300">
                      <FileText className="w-3 h-3 text-red-500" />
                      <span>{msg.pdf_name}</span>
                    </div>
                  )}
                  <div
                    className={`max-w-[90%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed whitespace-pre-wrap break-words ${
                      msg.role === 'user'
                        ? 'bg-blue-600 text-white rounded-br-sm'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 rounded-bl-sm'
                    }`}
                  >
                    {msg.content || (isStreaming && idx === messages.length - 1 ? '...' : '')}
                  </div>
                  {msg.actions?.map((act, aIdx) => (
                    <div key={aIdx} className="w-full max-w-[95%]">
                      <ChatActionCard action={act} onConfirmZalo={onConfirmZaloDraft} />
                    </div>
                  ))}
                </div>
              ))
            )}

            {activeTool && (
              <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-[11px] text-amber-700 dark:text-amber-300">
                <Wrench className="w-3 h-3 animate-spin" />
                <span>{activeTool}</span>
              </div>
            )}

            {errorMsg && (
              <div className="rounded-xl border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                {errorMsg}
              </div>
            )}
            <div ref={bottomRef} />
          </div>

          {/* Input Footer */}
          <div className="p-3 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
            {attachedPdf && (
              <div className="mb-2 flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 text-xs text-blue-700 dark:text-blue-300">
                <div className="flex items-center gap-1.5 truncate">
                  <FileText className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">
                    {attachedPdf.filename} ({attachedPdf.pages} trang)
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setAttachedPdf(null)}
                  className="p-0.5 hover:text-red-500"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            <div className="flex items-end gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,application/pdf"
                onChange={handlePdfPick}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isUploadingPdf || isStreaming}
                title="Đính kèm PDF để hỏi đáp"
                className="p-2 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                <Paperclip className="w-4 h-4" />
              </button>
              <textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void sendMessage();
                  }
                }}
                rows={1}
                placeholder="Hỏi về booking, container, PDF hoặc nhờ soạn Zalo..."
                className="flex-1 resize-none rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500 max-h-28"
              />
              <button
                type="button"
                onClick={() => void sendMessage()}
                disabled={!input.trim() || isStreaming}
                aria-label="Gửi tin nhắn"
                className="p-2 rounded-xl bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40"
              >
                <Send className="w-4 h-4" />
              </button>
            </div>
          </div>
        </aside>
      )}
    </>
  );
};
