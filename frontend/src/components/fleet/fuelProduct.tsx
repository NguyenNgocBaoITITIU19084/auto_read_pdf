/** The "Đổ dầu" and "Đổ urê" tabs are the same screens on two separate logs. The tab sets this context; everything
 * inside takes its words (`F`), its API filter (`scope`) and its icon from it. */
import { createContext, useContext } from 'react';
import { Droplets, Fuel } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import type { FuelProduct } from '../../types';

export const FuelProductContext = createContext<FuelProduct>('diesel');

/** Any fuel text (or a whole tree of them) worded for urea: "Sổ đổ dầu" -> "Sổ đổ urê", "Fuel log" -> "Urea log". */
export function productText<T>(value: T, product: FuelProduct): T {
  if (product === 'diesel') return value;
  if (typeof value === 'string') {
    return value.replace(/dầu/g, 'urê').replace(/Dầu/g, 'Urê').replace(/\bfuel\b/g, 'urea').replace(/\bFuel\b/g, 'Urea') as T;
  }
  if (!value || typeof value !== 'object') return value;
  const done = cache.get(value);
  if (done) return done as T;
  const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, productText(v, product)]));
  cache.set(value, out);
  return out as T;
}
const cache = new WeakMap<object, unknown>();

export const PRODUCT_ICON = { diesel: Fuel, urea: Droplets };

export function useFuelProduct() {
  const { t } = useApp();
  const product = useContext(FuelProductContext);
  return {
    product,
    F: productText(t.fuel, product),
    say: (text: string) => productText(text, product),
    /** goes into every request about the log as a whole; the diesel log is the API's default */
    scope: product === 'diesel' ? NO_SCOPE : UREA_SCOPE,
    Icon: PRODUCT_ICON[product],
  };
}
const NO_SCOPE: { product?: FuelProduct } = {};
const UREA_SCOPE: { product?: FuelProduct } = { product: 'urea' };
