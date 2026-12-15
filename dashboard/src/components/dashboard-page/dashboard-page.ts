import { BaseComponent } from '../../core/base-component.ts';
import {
  loadSnapshot,
  nextUpdate,
  threatLevel,
  type DoomLoop,
  type Snapshot,
  type Velocity,
  type ThreatLevel,
} from '../../services/metrics.ts';
import {
  formatCount,
  formatDate,
  formatDateTime,
  formatTimeUtc,
  formatPercent,
} from '../../lib/format.ts';
import {
  DATA_CSV_URL,
  TRACKED_REPO,
  TRACKED_REPO_URL,
} from '../../lib/config.ts';
import type { DoomsdayClockComponent } from '../doomsday-clock/doomsday-clock.ts';
import type { VelocityGaugeComponent } from '../velocity-gauge/velocity-gauge.ts';
import type { TrendChartComponent } from '../trend-chart/trend-chart.ts';
import type { DoomLoopComponent } from '../doom-loop/doom-loop.ts';
import '../doomsday-clock/doomsday-clock.ts';
import '../velocity-gauge/velocity-gauge.ts';
import '../trend-chart/trend-chart.ts';
import '../doom-loop/doom-loop.ts';
import '../queue-compare/queue-compare.ts';
import '../closure-evidence/closure-evidence.ts';
import type { QueueCompareComponent } from '../queue-compare/queue-compare.ts';
import type { ClosureEvidenceComponent } from '../closure-evidence/closure-evidence.ts';
import {
  closureSummary,
  loadAgentQueue,
  strictRatios,
  type AgentQueue,
  type StrictRatios,
} from '../../services/insights.ts';
import {
  DEFAULT_PUBLIC_WEIGHT,
  attentionIndex,
  backlogShare,
  combinedAgentShare,
  combinedDoomLoop,
  combinedHoursToMidnight,
  combinedVelocity,
  effortShare,
  queueAgentShare,
  weightMarks,
  type Queue,
  type WeightMark,
} from '../../services/combined.ts';
import '../weight-slider/weight-slider.ts';
import '../replay-control/replay-control.ts';
import type { ReplayControlComponent } from '../replay-control/replay-control.ts';
import {
  buildFrames,
  forecastFrames,
  frameAt,
  peakRate,
  type Frame,
  type FrameForecast,
} from '../../services/replay.ts';
import {
  calibrateQueue,
  horizon,
  runEnsemble,
  summarise,
  type Ensemble,
  type QueueState,
  type WeightRule,
} from '../../services/forecast.ts';
import { loadSimulator } from '../../lib/gssk-simulator.ts';

/** Simulated runs, and days simulated before the horizon cuts them short. */
const FORECAST_RUNS = 200;
const FORECAST_DAYS = 180;
import { WeightSliderComponent } from '../weight-slider/weight-slider.ts';
import template from './dashboard-page.html?raw';
import style from './dashboard-page.css?raw';

const NO_LOOP: DoomLoop = {
  ratio: null,
  level: 'unknown',
  history: [],
  doublingDays: null,
  clearDays: null,
};

const NO_VELOCITY: Velocity = {
  agent: 0,
  human: 0,
  arrivals: 0,
  netBacklog: 0,
  days: 0,
  since: '',
};

const STATUS: Record<ThreatLevel, { icon: string; label: string }> = {
  safe: { icon: '✓', label: 'Humans hold the line' },
  elevated: { icon: '!', label: 'Elevated: agents gaining ground' },
  severe: { icon: '!', label: 'Severe: agents resolving most issues' },
  critical: { icon: '✕', label: 'Critical: midnight is near' },
};

/**
 * The dashboard: the Developer Doomsday Clock, the velocity dials and the
 * doom loops, each combined and per queue, with the indices and trends.
 */
export class DashboardPageComponent extends BaseComponent {
  static tagName = 'dashboard-page';

  constructor() {
    super(template, style);
  }

  async init() {
    const tracked = this.querySelector<HTMLAnchorElement>(
      '[data-tracked-link]'
    )!;
    tracked.href = TRACKED_REPO_URL;
    tracked.textContent = TRACKED_REPO;
    this.querySelector('[data-tracked-name]')!.textContent = TRACKED_REPO;
    this.querySelector<HTMLAnchorElement>('[data-csv-link]')!.href =
      DATA_CSV_URL;

    const asOf = this.querySelector<HTMLElement>('[data-as-of]')!;
    try {
      this.render(await loadSnapshot());
    } catch (error) {
      asOf.classList.add('error');
      asOf.textContent = `Could not load the data: ${(error as Error).message}`;
    }
  }

  private render(snapshot: Snapshot) {
    const { latest, velocity } = snapshot;
    const asOf = snapshot.status?.updatedAt;

    const tracker = snapshot.status;
    const next = tracker && nextUpdate(tracker);
    this.querySelector('[data-as-of]')!.textContent = tracker
      ? `Data as of ${formatDateTime(tracker.updatedAt)} · updated ${tracker.schedule.description}` +
        (next ? ` · next around ${formatTimeUtc(next)}` : '')
      : `Data as of ${formatDate(latest.date)} (UTC)`;
    this.querySelector('[data-schedule]')!.textContent = tracker
      ? `Updated ${tracker.schedule.description}`
      : 'Updated';

    const publicQueue: Queue = {
      latest,
      velocity,
      loop: snapshot.doomLoop,
    };

    const closures = closureSummary(latest);
    const evidence =
      this.querySelector<ClosureEvidenceComponent>('closure-evidence')!;
    evidence.closures = closures;
    evidence.issues = tracker?.issues;
    evidence.update();

    this.querySelector<TrendChartComponent>('[data-trend="public"]')!.points =
      snapshot.history;
    this.querySelector('[data-content]')!.setAttribute('aria-busy', 'false');

    this.stat(
      'verified',
      closures ? formatPercent(closures.referencedShare) : '—'
    );
    this.stat(
      'verified-note',
      closures
        ? `${formatCount(closures.byEvidence.fix_referenced)} of ${formatCount(closures.total)} public closures reference a fix`
        : 'available after the next tracker run'
    );
    const issues = tracker?.issues;
    const reopened = issues?.reopened;
    const everClosed = issues?.everClosed ?? 0;
    this.stat(
      'reopen',
      reopened !== undefined && everClosed > 0
        ? formatPercent(reopened / everClosed)
        : '—'
    );
    this.stat(
      'reopen-note',
      reopened !== undefined
        ? `${formatCount(reopened)} of ${formatCount(everClosed)} closed public issues were reopened`
        : 'available after the next tracker run'
    );

    // Everything that needs both queues waits for the agents' own queue.
    loadAgentQueue(asOf).then((queue) => {
      // Replay: the same panels, driven by the state as of a past moment.
      const history = buildFrames(
        snapshot.history,
        queue?.points ?? [],
        7,
        asOf
      );
      const agents: Queue | null = queue && {
        latest: queue.points[queue.points.length - 1],
        velocity: queue.velocity,
        loop: queue.loop,
      };
      this.frames = history;
      this.publicStart = snapshot.history[0].date;
      this.live = {
        publicQueue,
        agents,
        strict: strictRatios(snapshot.history, 7, asOf),
      };
      this.renderAgentTrend(queue);
      this.renderQueues(publicQueue, agents);

      const slider =
        this.querySelector<WeightSliderComponent>('weight-slider')!;
      const defaultWeight =
        tracker?.defaultPublicWeight ?? DEFAULT_PUBLIC_WEIGHT;
      slider.hidden = !agents;
      if (agents) {
        const marks = weightMarks(publicQueue, agents, defaultWeight);
        slider.marks = marks;
        // A saved preset is re-applied at today's value; a custom weight as saved.
        const savedMark = WeightSliderComponent.savedMark();
        const preset = marks.find((mark) => mark.id === savedMark);
        slider.mark = preset?.id ?? null;
        slider.weight =
          preset?.weight ?? WeightSliderComponent.saved() ?? defaultWeight;
        this.weight = slider.weight;
        this.mark = slider.mark;
        slider.addEventListener('weight-change', (event) => {
          this.weight = (event as CustomEvent<number>).detail;
          this.mark = slider.mark;
          this.peaks = this.scalePeaks(history);
          this.showDials();
          // The forecast's clock depends on the weighting: work it out again,
          // once the slider settles.
          window.clearTimeout(this.reforecast);
          this.reforecast = window.setTimeout(
            () => this.refreshForecast(),
            200
          );
        });
      }

      const replay =
        this.querySelector<ReplayControlComponent>('replay-control')!;
      replay.setDays(history.map((frame) => frame.date));
      replay.addEventListener('replay-position', (event) => {
        const position = (event as CustomEvent<number | null>).detail;
        this.replaying =
          position === null ? null : frameAt(this.frames, position);
        this.showDials();
      });

      // One scale per dial, from the busiest day of the whole record, for the
      // live view, the replay and the forecast alike.
      this.peaks = this.scalePeaks(history);
      this.showDials();

      // The forecast runs after the page has drawn: it loads the GSSK kernel
      // and simulates both queues a few hundred times.
      if (queue) {
        this.history = history;
        window.setTimeout(
          () =>
            this.startForecast(snapshot, queue).catch((error) => {
              console.warn('Forecast unavailable:', error);
              this.querySelector('[data-forecast-note]')!.textContent =
                'The forecast could not be run in this browser.';
            }),
          50
        );
      }
    });
  }

  /** Every frame the replay can show: the record, then the forecast. */
  private frames: Frame[] = [];
  /** The record's frames alone. */
  private history: Frame[] = [];
  private ensemble: Ensemble | null = null;
  private reforecast = 0;

  /** Calibrates and simulates both queues with GSSK. */
  private async startForecast(snapshot: Snapshot, queue: AgentQueue) {
    const agents = calibrateQueue(queue.points, queue.velocity);
    // The public record is too short to measure its own drift: it borrows
    // the agents' queue's.
    const publicIssues = calibrateQueue(
      snapshot.history,
      snapshot.velocity,
      agents.volatility
    );
    const simulator = await loadSimulator({
      public: publicIssues.start,
      agents: agents.start,
    });
    try {
      // The same seed for the same data, so a reload shows the same forecast.
      const seed = Number(snapshot.latest.date.replaceAll('-', ''));
      this.ensemble = runEnsemble(
        simulator,
        { public: publicIssues, agents },
        { runs: FORECAST_RUNS, days: FORECAST_DAYS, seed }
      );
    } finally {
      simulator.dispose();
    }
    this.refreshForecast();
  }

  /** Summarises the forecast at the current weighting and adds its frames. */
  private refreshForecast() {
    if (!this.ensemble || !this.live) return;
    const rule: WeightRule = (state) => {
      if (this.mark === 'backlog') {
        const total = state.public.open + state.agents.open;
        return total > 0 ? state.public.open / total : 0;
      }
      if (this.mark === 'effort') {
        const resolved = (s: QueueState) => s.agents + s.humans;
        const total = resolved(state.public) + resolved(state.agents);
        return total > 0 ? resolved(state.public) / total : 0;
      }
      return this.weight;
    };
    const days = summarise(this.ensemble, rule);
    const end = horizon(days);
    const last = this.history[this.history.length - 1];
    const forecast = forecastFrames(days, end.day, last.date, {
      public: this.live.publicQueue.loop.history,
      agents: this.live.agents?.loop.history ?? [],
    });
    this.frames = [...this.history, ...forecast];
    const replay =
      this.querySelector<ReplayControlComponent>('replay-control')!;
    replay.setDays(
      this.frames.map((frame) => frame.date),
      this.history.length - 1
    );
    const until = forecast[forecast.length - 1]?.date;
    this.querySelector('[data-forecast-note]')!.textContent = until
      ? `The forecast runs ${end.day} days, to ${formatDate(until)}: ` +
        (end.reason === 'limit'
          ? `it stays informative at least that far.`
          : `after that it is no better than a guess.`)
      : '';
  }

  /** The live state of both queues. */
  private live: {
    publicQueue: Queue;
    agents: Queue | null;
    strict: StrictRatios;
  } | null = null;
  /** The past state being replayed, or `null` for the live view. */
  private replaying: Frame | null = null;
  /** The public issues' weight in the combined figures, as chosen. */
  private weight = DEFAULT_PUBLIC_WEIGHT;
  /** The slider preset chosen, if any. */
  private mark: WeightMark['id'] | null = null;
  /** Each dial's fixed scale, from the busiest day of the record. */
  private peaks: Record<string, number> | null = null;

  /**
   * The weight to use for a state. A data-derived preset is a rule, so it is
   * worked out from that state's own figures; otherwise the chosen weight.
   */
  private weightFor(publicQueue: Queue, agents: Queue | null): number {
    if (!agents) return 1;
    if (this.mark === 'backlog') return backlogShare(publicQueue, agents);
    if (this.mark === 'effort') return effortShare(publicQueue, agents);
    return this.weight;
  }

  /** Each dial's largest rate over the whole record, at the current weighting. */
  private scalePeaks(frames: Frame[]): Record<string, number> {
    return {
      public: peakRate(frames, (f) => f.publicQueue?.velocity ?? null),
      agents: peakRate(frames, (f) => f.agents?.velocity ?? null),
      combined: peakRate(frames, (f) =>
        f.publicQueue
          ? combinedVelocity(
              f.publicQueue,
              f.agents,
              this.weightFor(f.publicQueue, f.agents)
            )
          : (f.agents?.velocity ?? null)
      ),
    };
  }

  /**
   * Draws the clock, the three dials and the three doom loops for the live
   * state, or for the moment being replayed.
   */
  private showDials() {
    if (!this.live) return;
    const live = this.replaying === null;
    const publicQueue = live
      ? this.live.publicQueue
      : this.replaying!.publicQueue;
    const agents = live ? this.live.agents : this.replaying!.agents;

    const forecast = live ? undefined : this.replaying!.forecast;
    for (const name of ['public', 'agents', 'combined'] as const) {
      const dial = this.dial(name);
      dial.scalePeak = this.peaks?.[name] ?? null;
      dial.range = forecast ? forecast.resolved[name] : null;
      dial.fade = forecast?.fade ?? 0;
    }

    const publicDial = this.dial('public');
    publicDial.heading = 'Public GitHub issues';
    publicDial.open = publicQueue ? publicQueue.latest.open : null;
    publicDial.velocity = publicQueue?.velocity ?? NO_VELOCITY;
    const publicLoop = this.loop('public');
    publicLoop.queue = 'Public GitHub issues';
    publicLoop.open = Math.round(publicQueue?.latest.open ?? 0);
    publicLoop.windowDays = publicQueue?.velocity.days ?? 0;
    // The stricter ratios are only worked out for the live data.
    publicLoop.strict = live ? this.live.strict : {};
    publicLoop.loop = publicQueue?.loop ?? NO_LOOP;

    const agentDial = this.dial('agents');
    agentDial.heading = "Agents' in-repo queue";
    agentDial.noun = 'items';
    agentDial.hidden = !this.live.agents;
    agentDial.open = agents ? agents.latest.open : null;
    agentDial.velocity = agents?.velocity ?? NO_VELOCITY;
    const agentLoop = this.loop('agents');
    agentLoop.queue = "Agents' own queue";
    agentLoop.caption = 'issues filed per issue resolved';
    agentLoop.open = Math.round(agents?.latest.open ?? 0);
    agentLoop.windowDays = agents?.velocity.days ?? 0;
    agentLoop.loop = agents?.loop ?? NO_LOOP;

    // Before the public issues existed, the combined view is the agents'.
    if (publicQueue) {
      this.renderCombined(
        publicQueue,
        agents,
        this.weightFor(publicQueue, agents),
        'public issues only',
        forecast
      );
    } else if (agents) {
      // The dials and doom loop can show the agents' queue alone, but the
      // clock compares the two queues: it has no reading until both exist.
      this.renderCombined(agents, null, 1, "agents' queue only");
      const started = formatDate(this.publicStart);
      this.querySelector<DoomsdayClockComponent>('doomsday-clock')!.show({
        hours: null,
        note: `No reading yet: the public issue tracker starts on ${started}.`,
      });
      this.querySelector<HTMLElement>('[data-status]')!.hidden = true;
      this.querySelector('[data-clock-note]')!.textContent =
        'The clock compares both queues, so it starts when the public issues do.';
    }
  }

  /** The first day of the public issue record. */
  private publicStart = '';

  /** The agents' own queue over time. */
  private renderAgentTrend(queue: AgentQueue | null) {
    const trend = this.querySelector<HTMLElement>('[data-queue-trend]')!;
    trend.hidden = !queue;
    if (queue) {
      const chart = this.querySelector<TrendChartComponent>(
        '[data-trend="agents"]'
      )!;
      chart.labels = {
        open: 'Open issues',
        agentClosed: 'Resolved by AI agents',
        humanClosed: 'Resolved by humans',
        totalClosed: 'Total resolved',
      };
      chart.points = queue.points;
    }
  }

  /** The side-by-side comparison and the figures that span both queues. */
  private renderQueues(publicQueue: Queue, agents: Queue | null) {
    const figures = (queue: Queue) => ({
      open: queue.latest.open,
      resolved: queue.latest.totalClosed,
      resolvedByAgents: queue.latest.agentClosed,
      resolvedByHumans: queue.latest.humanClosed,
      arrivals: queue.velocity.arrivals,
      agentResolved: queue.velocity.agent,
      humanResolved: queue.velocity.human,
      days: queue.velocity.days,
    });
    this.querySelector<QueueCompareComponent>('queue-compare')!.comparison = {
      agents: agents && figures(agents),
      publicIssues: figures(publicQueue),
    };

    this.stat(
      'open',
      formatCount(publicQueue.latest.open + (agents?.latest.open ?? 0))
    );
    this.stat(
      'open-note',
      agents
        ? `${formatCount(publicQueue.latest.open)} public GitHub issues · ${formatCount(agents.latest.open)} items in the agents' in-repo queue`
        : 'public issues'
    );

    const attention = agents ? attentionIndex(publicQueue, agents) : null;
    this.stat('attention', attention === null ? '—' : attention.toFixed(2));
    this.stat(
      'attention-note',
      agents
        ? `public issues get ${formatPercent(effortShare(publicQueue, agents))} of resolutions and hold ${formatPercent(backlogShare(publicQueue, agents))} of the backlog`
        : "needs the agents' own queue"
    );
  }

  /** The clock, large dial and top doom loop, at a weighting. */
  private renderCombined(
    publicQueue: Queue,
    agents: Queue | null,
    publicWeight: number,
    only = 'public issues only',
    forecast?: FrameForecast
  ) {
    const clock = this.querySelector<DoomsdayClockComponent>('doomsday-clock')!;
    const hours = forecast
      ? forecast.clock.mid
      : combinedHoursToMidnight(publicQueue, agents, publicWeight);
    clock.show({
      hours,
      range: forecast
        ? { low: forecast.clock.low, high: forecast.clock.high }
        : null,
      fade: forecast?.fade ?? 0,
    });
    const level = threatLevel(hours);
    const status = this.querySelector<HTMLElement>('[data-status]')!;
    status.dataset.level = level;
    this.querySelector('[data-status-icon]')!.textContent = STATUS[level].icon;
    this.querySelector('[data-status-label]')!.textContent =
      STATUS[level].label;
    status.hidden = false;

    const weights = agents
      ? `public issues ${Math.round(publicWeight * 100)}%, agents' queue ${Math.round((1 - publicWeight) * 100)}%`
      : only;
    this.querySelector('[data-clock-note]')!.textContent =
      `Weighted: ${weights}.`;

    const share = combinedAgentShare(publicQueue, agents, publicWeight);
    const percent = (queue: Queue | null) => {
      const value = queue && queueAgentShare(queue);
      return value === null ? 'n/a' : formatPercent(value);
    };
    this.stat('share', formatPercent(share));
    this.stat(
      'share-note',
      `combined · public issues ${percent(publicQueue)} · agents' queue ${percent(agents)}`
    );

    const dial = this.dial('combined');
    dial.heading = agents ? 'Both queues, weighted' : `Combined: ${only}`;
    // The rates are a weighted average of two queues of different things,
    // so the dial counts "items" and shows no open count: a raw sum of
    // GitHub issues and queue files is neither queue's backlog. The "Open"
    // tile gives that sum with its breakdown.
    dial.noun = agents ? 'items' : 'issues';
    dial.open = agents ? null : Math.round(publicQueue.latest.open);
    dial.velocity = combinedVelocity(publicQueue, agents, publicWeight);

    const loop = this.loop('combined');
    loop.queue = agents ? 'Both queues, weighted' : `Combined: ${only}`;
    loop.caption = 'issues opened per issue resolved, weighted across queues';
    loop.note = agents
      ? `Weighted geometric mean of the two queues' ratios: ${weights}.`
      : '';
    loop.open = Math.round(publicQueue.latest.open);
    loop.windowDays = publicQueue.velocity.days;
    loop.loop = combinedDoomLoop(publicQueue, agents, publicWeight);
  }

  private dial(name: string) {
    return this.querySelector<VelocityGaugeComponent>(`[data-dial="${name}"]`)!;
  }

  private loop(name: string) {
    return this.querySelector<DoomLoopComponent>(
      `[data-queue-loop="${name}"]`
    )!;
  }

  private stat(name: string, text: string, tone = '') {
    const element = this.querySelector<HTMLElement>(`[data-stat="${name}"]`)!;
    element.textContent = text;
    element.classList.remove('good', 'bad');
    if (tone) element.classList.add(tone);
  }
}

if (!customElements.get(DashboardPageComponent.tagName)) {
  customElements.define(DashboardPageComponent.tagName, DashboardPageComponent);
}
