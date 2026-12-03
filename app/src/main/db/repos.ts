import type { AgentRun, AiUsage, Order, OrderPayment, Provider, SalesKit, Schedule, ScheduleSlot, ServiceTrial, ServiceWork, WorkItem } from '@shared/models';
import { db as appDb, type Db } from './connection';
import { defineRepo } from './repo';

/** All repos, bound to one database. Main uses `repos` (the app database); tests pass their own. */
export function createRepos(getDb: () => Db = appDb) {
  return {
    settings: settingsRepo(getDb),
    providers: defineRepo<Provider, 'models' | 'enabled' | 'isDefault'>(
      'providers',
      {
        id: 'text',
        kind: 'text',
        name: 'text',
        baseUrl: 'text',
        models: 'json',
        secret: 'blob',
        enabled: 'bool',
        defaultModel: 'text',
        isDefault: 'bool',
        testOk: 'bool',
        testError: 'text',
        testedAt: 'text',
        createdAt: 'text',
        updatedAt: 'text',
      },
      getDb,
    ),
    aiUsage: defineRepo<AiUsage, 'attempt' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'durationMs'>(
      'ai_usage',
      {
        id: 'text',
        providerId: 'text',
        providerKind: 'text',
        providerName: 'text',
        model: 'text',
        slot: 'text',
        purpose: 'text',
        attempt: 'int',
        ok: 'bool',
        error: 'text',
        inputTokens: 'int',
        outputTokens: 'int',
        cacheReadTokens: 'int',
        cacheWriteTokens: 'int',
        costUsd: 'real',
        billing: 'text',
        durationMs: 'int',
        runId: 'text',
        createdAt: 'text',
        updatedAt: 'text',
      },
      getDb,
    ),
    agentRuns: defineRepo<AgentRun, 'messages' | 'pending' | 'steps' | 'usedTokens' | 'starts'>(
      'agent_runs',
      {
        id: 'text',
        agent: 'text',
        slot: 'text',
        runner: 'text',
        status: 'text',
        stopReason: 'text',
        task: 'json',
        messages: 'json',
        state: 'json',
        pending: 'json',
        steps: 'int',
        usedTokens: 'int',
        text: 'text',
        error: 'text',
        retryAfter: 'text',
        workerPid: 'int',
        workdir: 'text',
        starts: 'int',
        checkpointAt: 'text',
        createdAt: 'text',
        updatedAt: 'text',
      },
      getDb,
    ),
    workItems: defineRepo<WorkItem, 'status'>(
      'work_items',
      {
        id: 'text',
        kind: 'text',
        title: 'text',
        payload: 'json',
        makerRunId: 'text',
        status: 'text',
        checks: 'json',
        claimedAt: 'text',
        doneAt: 'text',
        createdAt: 'text',
        updatedAt: 'text',
      },
      getDb,
    ),
    orders: defineRepo<Order, 'request' | 'status' | 'keepFiles' | 'filesDeletedAt' | 'checks' | 'checkedAt'>(
      'orders',
      {
        id: 'text',
        customerName: 'text',
        customerContact: 'text',
        service: 'text',
        request: 'text',
        pricePkr: 'int',
        status: 'text',
        deliveredAt: 'text',
        cancelledAt: 'text',
        keepFiles: 'bool',
        filesDeletedAt: 'text',
        checks: 'json',
        checkedAt: 'text',
        createdAt: 'text',
        updatedAt: 'text',
      },
      getDb,
    ),
    orderPayments: defineRepo<OrderPayment>(
      'order_payments',
      { id: 'text', orderId: 'text', amountPkr: 'int', method: 'text', paidAt: 'text', createdAt: 'text', updatedAt: 'text' },
      getDb,
    ),
    salesKits: defineRepo<SalesKit, 'prices'>(
      'sales_kits',
      { id: 'text', prices: 'json', pricesAt: 'text', kit: 'json', madeAt: 'text', model: 'text', createdAt: 'text', updatedAt: 'text' },
      getDb,
    ),
    serviceWork: defineRepo<ServiceWork>(
      'service_work',
      { id: 'text', service: 'text', data: 'json', madeAt: 'text', model: 'text', createdAt: 'text', updatedAt: 'text' },
      getDb,
    ),
    serviceTrials: defineRepo<ServiceTrial, 'state' | 'chats'>(
      'service_trials',
      { id: 'text', state: 'text', startedAt: 'text', chats: 'int', stoppedAt: 'text', createdAt: 'text', updatedAt: 'text' },
      getDb,
    ),
    schedules: defineRepo<Schedule, 'way' | 'paused' | 'nextRunAt'>(
      'schedules',
      { id: 'text', name: 'text', job: 'text', way: 'text', time: 'text', days: 'json', timeZone: 'text', missedPolicy: 'text', paused: 'bool', nextRunAt: 'text', createdAt: 'text', updatedAt: 'text' },
      getDb,
    ),
    scheduleSlots: defineRepo<ScheduleSlot, 'missed' | 'reason' | 'result' | 'decidedAt' | 'finishedAt'>(
      'schedule_slots',
      { id: 'text', scheduleId: 'text', slotAt: 'text', state: 'text', missed: 'bool', reason: 'text', result: 'text', decidedAt: 'text', finishedAt: 'text', createdAt: 'text', updatedAt: 'text' },
      getDb,
    ),
  };
}

/** Key/value settings. Values are JSON. */
function settingsRepo(getDb: () => Db) {
  return {
    get<T>(key: string): T | undefined {
      const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
      return row ? (JSON.parse(row.value) as T) : undefined;
    },
    set(key: string, value: unknown): void {
      getDb()
        .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
        .run(key, JSON.stringify(value ?? null), new Date().toISOString());
    },
    remove(key: string): boolean {
      return Number(getDb().prepare('DELETE FROM settings WHERE key = ?').run(key).changes) > 0;
    },
    all(): Record<string, unknown> {
      const rows = getDb().prepare('SELECT key, value FROM settings ORDER BY key').all() as { key: string; value: string }[];
      return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
    },
  };
}

export type Repos = ReturnType<typeof createRepos>;
export const repos = createRepos();
