import { isSensitiveKey } from "../redact.js";

// Prometheus 텍스트 형식 지표 (명세 02 F-OPS-02, 규약 10, 이슈 #168).
// 라이브러리를 더하지 않고 필요한 만큼(카운터·게이지·히스토그램, 텍스트 형식 0.0.4)만 둡니다.
// 지표 이름은 snake_case에 단위를 끝에 붙입니다(`_seconds`, `_total`).
// 라벨 이름이 개인정보 키(`name`, `phone`, `token` 등, 규약 10)이면 만들 때 던집니다. 라벨 값에는 ID·코드만 넣습니다.

export const PROMETHEUS_CONTENT_TYPE =
  "text/plain; version=0.0.4; charset=utf-8";

const NAME_PATTERN = /^[a-z_][a-z0-9_]*$/;

export type LabelValues = Readonly<Record<string, string>>;

interface MetricDefinition<L extends string> {
  name: string;
  help: string;
  labelNames?: readonly L[];
}

export interface HistogramDefinition<
  L extends string,
> extends MetricDefinition<L> {
  /** 오름차순 경계값. `+Inf`는 자동으로 붙습니다. */
  buckets: readonly number[];
}

export class MetricDefinitionError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "MetricDefinitionError";
  }
}

function validateDefinition(def: MetricDefinition<string>): void {
  if (!NAME_PATTERN.test(def.name)) {
    throw new MetricDefinitionError(
      `지표 이름은 snake_case여야 합니다: ${def.name}`,
    );
  }
  for (const label of def.labelNames ?? []) {
    if (!NAME_PATTERN.test(label) || label === "le") {
      throw new MetricDefinitionError(`쓸 수 없는 라벨 이름입니다: ${label}`);
    }
    if (isSensitiveKey(label)) {
      throw new MetricDefinitionError(
        `개인정보로 보이는 라벨 이름입니다: ${label}`,
      );
    }
  }
}

function escapeLabelValue(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/"/g, '\\"');
}

function escapeHelp(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

function formatNumber(value: number): string {
  if (Number.isNaN(value)) {
    return "NaN";
  }
  if (value === Infinity) {
    return "+Inf";
  }
  if (value === -Infinity) {
    return "-Inf";
  }
  return String(value);
}

function formatLabels(
  labels: LabelValues,
  extra?: Record<string, string>,
): string {
  const entries = [...Object.entries(labels), ...Object.entries(extra ?? {})];
  if (entries.length === 0) {
    return "";
  }
  return `{${entries.map(([key, value]) => `${key}="${escapeLabelValue(value)}"`).join(",")}}`;
}

/** 라벨 묶음마다 값을 둡니다. 라벨 이름은 정의한 순서로 고정합니다. */
abstract class LabeledMetric<L extends string, V> {
  readonly name: string;
  readonly help: string;
  readonly labelNames: readonly L[];
  protected readonly series = new Map<
    string,
    { labels: LabelValues; value: V }
  >();

  constructor(def: MetricDefinition<L>) {
    validateDefinition(def);
    this.name = def.name;
    this.help = def.help;
    this.labelNames = def.labelNames ?? [];
  }

  abstract readonly type: "counter" | "gauge" | "histogram";

  protected entry(
    labels: Partial<Record<L, string>> | undefined,
    init: () => V,
  ): { labels: LabelValues; value: V } {
    const given = labels ?? {};
    const ordered: Record<string, string> = {};
    for (const key of Object.keys(given)) {
      if (!(this.labelNames as readonly string[]).includes(key)) {
        throw new MetricDefinitionError(
          `${this.name}에 없는 라벨입니다: ${key}`,
        );
      }
    }
    for (const key of this.labelNames) {
      const value = (given as Record<string, string | undefined>)[key];
      if (value === undefined) {
        throw new MetricDefinitionError(
          `${this.name}의 라벨 값이 빠졌습니다: ${key}`,
        );
      }
      ordered[key] = value;
    }
    const id = JSON.stringify(ordered);
    let found = this.series.get(id);
    if (!found) {
      found = { labels: ordered, value: init() };
      this.series.set(id, found);
    }
    return found;
  }

  /** 모든 라벨 묶음을 지웁니다. DB에서 다시 세는 지표가 읽기 전에 부릅니다. */
  reset(): void {
    this.series.clear();
  }

  protected header(): string[] {
    return [
      `# HELP ${this.name} ${escapeHelp(this.help)}`,
      `# TYPE ${this.name} ${this.type}`,
    ];
  }

  abstract render(): string[];
}

export class Counter<L extends string = never> extends LabeledMetric<
  L,
  number
> {
  readonly type = "counter" as const;

  inc(labels?: Partial<Record<L, string>>, value = 1): void {
    if (!(value >= 0)) {
      throw new MetricDefinitionError(`${this.name}는 줄어들 수 없습니다`);
    }
    this.entry(labels, () => 0).value += value;
  }

  /** DB에서 센 누적값을 그대로 둘 때 씁니다(사건·알림 행은 지우지 않아 줄지 않습니다). */
  setTotal(
    labels: Partial<Record<L, string>> | undefined,
    value: number,
  ): void {
    this.entry(labels, () => 0).value = value;
  }

  get(labels?: Partial<Record<L, string>>): number {
    return this.entry(labels, () => 0).value;
  }

  render(): string[] {
    const lines = this.header();
    if (this.labelNames.length === 0 && this.series.size === 0) {
      lines.push(`${this.name} 0`);
    }
    for (const { labels, value } of this.series.values()) {
      lines.push(`${this.name}${formatLabels(labels)} ${formatNumber(value)}`);
    }
    return lines;
  }
}

export class Gauge<L extends string = never> extends LabeledMetric<L, number> {
  readonly type = "gauge" as const;

  set(labels: Partial<Record<L, string>> | undefined, value: number): void {
    this.entry(labels, () => 0).value = value;
  }

  inc(labels?: Partial<Record<L, string>>, value = 1): void {
    this.entry(labels, () => 0).value += value;
  }

  dec(labels?: Partial<Record<L, string>>, value = 1): void {
    this.entry(labels, () => 0).value -= value;
  }

  get(labels?: Partial<Record<L, string>>): number {
    return this.entry(labels, () => 0).value;
  }

  render(): string[] {
    const lines = this.header();
    if (this.labelNames.length === 0 && this.series.size === 0) {
      lines.push(`${this.name} 0`);
    }
    for (const { labels, value } of this.series.values()) {
      lines.push(`${this.name}${formatLabels(labels)} ${formatNumber(value)}`);
    }
    return lines;
  }
}

interface HistogramValue {
  /** 경계마다 그 값 이하로 들어온 수(누적 아님). 마지막 칸은 `+Inf`. */
  bucketCounts: number[];
  sum: number;
  count: number;
}

export interface HistogramSnapshot {
  /** 경계마다 그 값 이하인 누적 수. 길이는 경계 수와 같습니다(`+Inf`는 `count`). */
  cumulativeCounts: readonly number[];
  sum: number;
  count: number;
}

export class Histogram<L extends string = never> extends LabeledMetric<
  L,
  HistogramValue
> {
  readonly type = "histogram" as const;
  readonly buckets: readonly number[];

  constructor(def: HistogramDefinition<L>) {
    super(def);
    if (
      def.buckets.length === 0 ||
      def.buckets.some(
        (b, i) =>
          !Number.isFinite(b) || (i > 0 && b <= (def.buckets[i - 1] as number)),
      )
    ) {
      throw new MetricDefinitionError(
        `${def.name}의 경계값은 오름차순 유한수여야 합니다`,
      );
    }
    this.buckets = [...def.buckets];
  }

  private init = (): HistogramValue => ({
    bucketCounts: new Array<number>(this.buckets.length + 1).fill(0),
    sum: 0,
    count: 0,
  });

  observe(labels: Partial<Record<L, string>> | undefined, value: number): void {
    if (!Number.isFinite(value)) {
      return;
    }
    const entry = this.entry(labels, this.init).value;
    const index = this.buckets.findIndex((b) => value <= b);
    entry.bucketCounts[index === -1 ? this.buckets.length : index]! += 1;
    entry.sum += value;
    entry.count += 1;
  }

  /** DB에서 센 분포를 그대로 둘 때 씁니다. */
  setSnapshot(
    labels: Partial<Record<L, string>> | undefined,
    snapshot: HistogramSnapshot,
  ): void {
    if (snapshot.cumulativeCounts.length !== this.buckets.length) {
      throw new MetricDefinitionError(`${this.name}의 경계 수가 맞지 않습니다`);
    }
    const entry = this.entry(labels, this.init).value;
    let previous = 0;
    snapshot.cumulativeCounts.forEach((cumulative, i) => {
      entry.bucketCounts[i] = cumulative - previous;
      previous = cumulative;
    });
    entry.bucketCounts[this.buckets.length] = snapshot.count - previous;
    entry.sum = snapshot.sum;
    entry.count = snapshot.count;
  }

  render(): string[] {
    const lines = this.header();
    for (const { labels, value } of this.series.values()) {
      let cumulative = 0;
      this.buckets.forEach((bound, i) => {
        cumulative += value.bucketCounts[i] as number;
        lines.push(
          `${this.name}_bucket${formatLabels(labels, { le: formatNumber(bound) })} ${cumulative}`,
        );
      });
      lines.push(
        `${this.name}_bucket${formatLabels(labels, { le: "+Inf" })} ${value.count}`,
      );
      lines.push(
        `${this.name}_sum${formatLabels(labels)} ${formatNumber(value.sum)}`,
      );
      lines.push(`${this.name}_count${formatLabels(labels)} ${value.count}`);
    }
    return lines;
  }
}

type AnyMetric = Counter<string> | Gauge<string> | Histogram<string>;

/** `/metrics`를 읽을 때마다 부르는 함수(예: DB에서 다시 세기, 연결 수 읽기). 던지면 그 이름으로 실패 수만 올리고 나머지는 그대로 냅니다. */
export type MetricsCollector = () => Promise<void> | void;

export class MetricsRegistry {
  private readonly metrics = new Map<string, AnyMetric>();
  private readonly collectors = new Map<string, MetricsCollector>();
  /** 진행 중인 수집기 호출. `/metrics`가 겹쳐 읽혀도 같은 수집기를 동시에 두 번 돌리지 않고 이 Promise를 같이 기다립니다(DB 풀을 긴급 체인과 함께 쓰므로). */
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly collectFailures: Counter<"collector">;

  constructor() {
    this.collectFailures = this.counter({
      name: "metrics_collect_failures_total",
      help: "지표를 읽는 중 실패한 수집기 호출 수",
      labelNames: ["collector"],
    });
  }

  private add<M extends AnyMetric>(metric: M): M {
    if (this.metrics.has(metric.name)) {
      throw new MetricDefinitionError(
        `이미 있는 지표 이름입니다: ${metric.name}`,
      );
    }
    this.metrics.set(metric.name, metric);
    return metric;
  }

  counter<L extends string = never>(def: MetricDefinition<L>): Counter<L> {
    return this.add(
      new Counter<L>(def) as unknown as AnyMetric,
    ) as unknown as Counter<L>;
  }

  gauge<L extends string = never>(def: MetricDefinition<L>): Gauge<L> {
    return this.add(
      new Gauge<L>(def) as unknown as AnyMetric,
    ) as unknown as Gauge<L>;
  }

  histogram<L extends string = never>(
    def: HistogramDefinition<L>,
  ): Histogram<L> {
    return this.add(
      new Histogram<L>(def) as unknown as AnyMetric,
    ) as unknown as Histogram<L>;
  }

  /** 같은 이름이면 바꿔 끼웁니다(서버를 다시 만드는 시험). */
  setCollector(name: string, collector: MetricsCollector): void {
    this.collectors.set(name, collector);
  }

  removeCollector(name: string): void {
    this.collectors.delete(name);
  }

  /** 시험용: 값을 모두 비웁니다. 정의와 수집기는 그대로 둡니다. */
  resetValues(): void {
    for (const metric of this.metrics.values()) {
      metric.reset();
    }
  }

  private runCollector(name: string, collector: MetricsCollector): Promise<void> {
    const running = this.inFlight.get(name);
    if (running) {
      return running;
    }
    const run = Promise.resolve()
      .then(() => collector())
      .catch(() => {
        // 오류 내용은 내보내지 않습니다(DB 주소 등이 섞일 수 있음). 수집기 이름으로 횟수만 셉니다.
        this.collectFailures.inc({ collector: name });
      })
      .finally(() => {
        this.inFlight.delete(name);
      });
    this.inFlight.set(name, run);
    return run;
  }

  async render(): Promise<string> {
    for (const [name, collector] of this.collectors) {
      await this.runCollector(name, collector);
    }
    const lines: string[] = [];
    for (const metric of this.metrics.values()) {
      lines.push(...metric.render());
    }
    return `${lines.join("\n")}\n`;
  }
}
