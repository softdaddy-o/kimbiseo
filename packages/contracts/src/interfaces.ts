// Small interfaces that plugins and modules share besides Storage, Provider, Clock and Logger.

export interface ChannelMessage {
  title: string;
  body: string;
  level: 'info' | 'warn' | 'error';
  /** Messages with the same key may be collapsed by the channel. */
  dedupeKey?: string;
}

/** A way to reach the user (webhook, chat, ...). Implementations are plugins in the `channel` slot. */
export interface Channel {
  /** Opaque plugin id. */
  id: string;
  send(message: ChannelMessage): Promise<{ delivered: boolean; ref?: string }>;
}

export type MetricLabels = Record<string, string>;

/** Counters, gauges and timings. The default implementation drops everything. */
export interface Metrics {
  inc(name: string, by?: number, labels?: MetricLabels): void;
  gauge(name: string, value: number, labels?: MetricLabels): void;
  observe(name: string, value: number, labels?: MetricLabels): void;
}

export const nullMetrics: Metrics = { inc() {}, gauge() {}, observe() {} };
