// Small interfaces that plugins and modules share besides Storage, Provider, Clock and Logger.

// The `Channel` interface of the `channel` slot is in channel.ts (core-extensions 4.15.7).

export type MetricLabels = Record<string, string>;

/** Counters, gauges and timings. The default implementation drops everything. */
export interface Metrics {
  inc(name: string, by?: number, labels?: MetricLabels): void;
  gauge(name: string, value: number, labels?: MetricLabels): void;
  observe(name: string, value: number, labels?: MetricLabels): void;
}

export const nullMetrics: Metrics = { inc() {}, gauge() {}, observe() {} };
