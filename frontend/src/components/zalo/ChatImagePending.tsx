import React from 'react';
import { RefreshCw } from 'lucide-react';
import { ZaloMessage } from '../../types';
import { useApp } from '../../context/AppContext';

/** A photo message with nothing to show yet: a Zalo PC import placeholder (status 'zalo_pc') whose file is not in
 * the archive says where it came from; anything else is a photo still uploading to Zalo. */
export const ChatImagePending: React.FC<{ m: Pick<ZaloMessage, 'status'>; isOut: boolean }> = ({ m, isOut }) => {
  const { t } = useApp();
  const tone = isOut ? 'text-blue-100' : 'text-slate-400';
  if (m.status === 'zalo_pc') {
    return <div className={`mb-1 text-[11px] italic ${tone}`}>{t.dashboard.storage.pcImportPhotoPlaceholder}</div>;
  }
  return (
    <div className={`mb-1 inline-flex items-center gap-1.5 text-[11px] ${tone}`}>
      <RefreshCw className="w-3 h-3 animate-spin" />
      Đang tải ảnh lên Zalo...
    </div>
  );
};
