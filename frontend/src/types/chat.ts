export type ChatProvider = 'gemini' | 'groq' | 'custom';

export interface ChatAction {
  type: 'zalo_draft';
  threadId?: string | null;
  recipientName: string;
  text: string;
  bookingNo?: string | null;
}

export interface ChatToolCall {
  name: string;
  arguments?: string;
}

export interface ChatMessage {
  id?: number | string;
  role: 'user' | 'assistant';
  content: string;
  tool_calls?: ChatToolCall[] | null;
  actions?: ChatAction[] | null;
  pdf_name?: string | null;
  created_at?: string;
}

export interface ChatSessionSummary {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

export interface ChatSessionDetail extends ChatSessionSummary {
  messages: ChatMessage[];
}

export interface ChatSettings {
  provider: ChatProvider;
  has_key: boolean;
  using_gemini_key: boolean;
  masked_key: string;
  model: string;
  base_url: string;
}

export interface ChatPdfUploadResult {
  filename: string;
  pages: number;
  text: string;
  truncated: boolean;
}
