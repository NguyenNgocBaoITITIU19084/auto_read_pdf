import React from 'react';
import { ZaloTab } from './ZaloTab';

/** Whole page of a Zalo chat pop-out window: one conversation, full height. */
export const ZaloChatWindow: React.FC<{ threadId: string }> = ({ threadId }) => (
  <div className="h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
    <ZaloTab soloThreadId={threadId} />
  </div>
);
