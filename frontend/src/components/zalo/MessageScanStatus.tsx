import { Check, ClipboardList } from 'lucide-react';
import type { ZaloMessage } from '../../types';
import { PRODUCT_ICON, productText } from '../fleet/fuelProduct';
import { IconTip } from './IconTip';

export function MessageScanStatus({ message, onOpenFuel, overlay = false }: {
  message: Pick<ZaloMessage, 'id' | 'booking_scan' | 'fuel_status' | 'fuel_product'>;
  onOpenFuel: (messageId: number) => void;
  overlay?: boolean;
}) {
  const status = message.booking_scan?.status;
  const booking = status === 'saved' || status === 'pending_review' || status === 'duplicate';
  const fuel = message.fuel_status === 'added';
  if (!booking && !fuel) return null;
  const product = message.fuel_product === 'urea' ? 'urea' : 'diesel';
  const Icon = PRODUCT_ICON[product];
  const badge = 'inline-flex items-center gap-0.5 rounded-md bg-slate-900/95 px-1.5 py-1 shadow-sm';
  return (
    <span className={`inline-flex gap-1 ${overlay ? 'absolute bottom-1 right-1' : 'mt-1'}`}>
      {booking && (
        <IconTip tip="Đã quét booking" className={badge}>
          <ClipboardList className="w-3.5 h-3.5 text-sky-300" />
          <Check className="w-3 h-3 text-emerald-400" strokeWidth={3} />
        </IconTip>
      )}
      {fuel && (
        <IconTip tip={productText('Đã thêm vào sổ dầu', product)} className="inline-flex">
          <button
            type="button"
            aria-label={productText('Mở chi tiết phiếu đổ dầu', product)}
            className={`${badge} cursor-pointer hover:bg-slate-700 focus-visible:ring-2 focus-visible:ring-amber-400`}
            onClick={(event) => {
              event.stopPropagation();
              onOpenFuel(message.id);
            }}
          >
            <Icon className={`w-3.5 h-3.5 ${product === 'urea' ? 'text-cyan-300' : 'text-amber-300'}`} />
            <Check className="w-3 h-3 text-emerald-400" strokeWidth={3} />
          </button>
        </IconTip>
      )}
    </span>
  );
}
