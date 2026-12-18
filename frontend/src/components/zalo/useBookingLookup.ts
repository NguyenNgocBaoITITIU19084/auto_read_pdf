import { useEffect, useState } from 'react';
import { lookupBookingTasksApi } from '../../services/api';
import type { BookingTask } from '../../types';

export function useBookingLookup(query: string, limit = 12) {
  const term = query.trim();
  const [response, setResponse] = useState<{ term: string; rows: BookingTask[]; failed: boolean }>();
  useEffect(() => {
    if (term.length < 2) {
      setResponse(undefined);
      return;
    }
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const rows = await lookupBookingTasksApi(term, limit);
        if (active) setResponse({ term, rows, failed: false });
      } catch {
        if (active) setResponse({ term, rows: [], failed: true });
      }
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [term, limit]);

  const current = response?.term === term ? response : undefined;
  return { results: current?.rows ?? [], loading: term.length >= 2 && !current, failed: !!current?.failed };
}
