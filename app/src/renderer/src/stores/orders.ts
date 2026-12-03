import { create } from 'zustand';
import { z } from 'zod';
import { ordersChannels, ordersEvents, type OrderFilter, type OrderView } from '@shared/ipc/orders';
import { call, errorText, on } from '@renderer/lib/ipc';

interface OrdersStore {
  filter: OrderFilter;
  orders: OrderView[] | null;
  counts: { active: number; done: number; duePkr: number } | null;
  error: string | null;
  setFilter: (f: OrderFilter) => void;
  load: () => Promise<void>;
  /** Live: main's change event and window focus. Returns the stop function. */
  watch: () => () => void;
}

export const useOrders = create<OrdersStore>((set, get) => ({
  filter: 'active',
  orders: null,
  counts: null,
  error: null,
  setFilter: (filter) => {
    set({ filter });
    void get().load();
  },
  load: async () => {
    try {
      const [orders, counts] = await Promise.all([call(ordersChannels.list, { filter: get().filter }), call(ordersChannels.counts)]);
      set({ orders, counts, error: null });
    } catch (err) {
      set({ error: errorText(err) });
    }
  },
  watch: () => {
    const reload = () => void get().load();
    const off = on(ordersEvents.changed, z.unknown(), reload);
    window.addEventListener('focus', reload);
    return () => {
      off();
      window.removeEventListener('focus', reload);
    };
  },
}));
