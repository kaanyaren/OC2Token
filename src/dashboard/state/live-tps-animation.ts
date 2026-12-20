import type { LiveTpsMeter, LiveTpsSnapshot } from "../../opencode/live.js";

export interface AnimatedLiveTpsView {
  readonly available: boolean;
  readonly tps: number;
  readonly activeSessions: number;
  readonly averageTps: number;
  readonly rateLevel: number;
}

export interface LiveTpsAnimationOptions {
  readonly omega?: number;
  readonly levelOmega?: number;
}

const DEFAULT_OMEGA = 14;
const DEFAULT_LEVEL_OMEGA = 10;
const MAX_FRAME_SECONDS = 0.064;
const MAX_SUBSTEP_SECONDS = 1 / 120;
const TPS_REST_DISTANCE = 0.05;
const TPS_REST_VELOCITY = 0.5;
const LEVEL_REST_DISTANCE = 0.01;
const LEVEL_REST_VELOCITY = 0.01;

interface SpringState {
  x: number;
  v: number;
}

function rateLevelTarget(raw: LiveTpsSnapshot): number {
  const tps = Number.isFinite(raw.tps) ? raw.tps : 0;
  const averageTps = Number.isFinite(raw.averageTps) ? raw.averageTps : 0;
  if (averageTps > 0) {
    const ratio = tps / averageTps;
    if (ratio >= 1.25) return 2;
    if (ratio >= 0.75) return 1;
    return 0;
  }
  if (tps > 50) return 2;
  if (tps >= 10) return 1;
  return 0;
}

function stepSpring(
  spring: SpringState,
  target: number,
  omega: number,
  dt: number,
  restDistance: number,
  restVelocity: number,
): boolean {
  if (dt > 0) {
    const substeps = Math.max(1, Math.ceil(dt / MAX_SUBSTEP_SECONDS));
    const h = dt / substeps;
    const omegaSquared = omega * omega;
    for (let index = 0; index < substeps; index += 1) {
      const acceleration = omegaSquared * (target - spring.x) - 2 * omega * spring.v;
      spring.v += acceleration * h;
      spring.x += spring.v * h;
    }
  }
  if (Math.abs(spring.x - target) < restDistance && Math.abs(spring.v) < restVelocity) {
    spring.x = target;
    spring.v = 0;
    return true;
  }
  return false;
}

export class LiveTpsAnimation {
  private readonly meter: Pick<LiveTpsMeter, "snapshot">;
  private readonly omega: number;
  private readonly levelOmega: number;
  private readonly tpsSpring: SpringState = { x: 0, v: 0 };
  private readonly levelSpring: SpringState = { x: 0, v: 0 };
  private tpsTarget = 0;
  private levelTarget = 0;
  private initialized = false;
  private lastTime: number | undefined;
  private active = false;

  constructor(meter: Pick<LiveTpsMeter, "snapshot">, options: LiveTpsAnimationOptions = {}) {
    this.meter = meter;
    this.omega = options.omega ?? DEFAULT_OMEGA;
    this.levelOmega = options.levelOmega ?? DEFAULT_LEVEL_OMEGA;
  }

  sample(now: number = Date.now()): AnimatedLiveTpsView {
    const raw = this.meter.snapshot(now);

    if (!this.initialized) {
      this.initialized = true;
      this.lastTime = Number.isFinite(now) ? now : undefined;
      if (raw.available) {
        this.tpsTarget = Number.isFinite(raw.tps) ? raw.tps : 0;
        this.tpsSpring.x = this.tpsTarget;
        this.tpsSpring.v = 0;
        this.levelTarget = rateLevelTarget(raw);
        this.levelSpring.x = this.levelTarget;
        this.levelSpring.v = 0;
      } else {
        this.snapUnavailable();
      }
      this.active = false;
    } else {
      const dt = this.advanceTime(now);
      if (raw.available) {
        this.tpsTarget = Number.isFinite(raw.tps) ? raw.tps : 0;
        this.levelTarget = rateLevelTarget(raw);
        const tpsRest = stepSpring(
          this.tpsSpring,
          this.tpsTarget,
          this.omega,
          dt,
          TPS_REST_DISTANCE,
          TPS_REST_VELOCITY,
        );
        const levelRest = stepSpring(
          this.levelSpring,
          this.levelTarget,
          this.levelOmega,
          dt,
          LEVEL_REST_DISTANCE,
          LEVEL_REST_VELOCITY,
        );
        this.active = !tpsRest || !levelRest;
      } else {
        this.snapUnavailable();
        this.active = false;
      }
    }

    return {
      available: raw.available,
      tps: this.tpsSpring.x,
      activeSessions: raw.activeSessions,
      averageTps: raw.averageTps,
      rateLevel: this.levelSpring.x,
    };
  }

  isActive(): boolean {
    return this.active;
  }

  reset(): void {
    this.tpsSpring.x = 0;
    this.tpsSpring.v = 0;
    this.levelSpring.x = 0;
    this.levelSpring.v = 0;
    this.tpsTarget = 0;
    this.levelTarget = 0;
    this.initialized = false;
    this.lastTime = undefined;
    this.active = false;
  }

  private snapUnavailable(): void {
    this.tpsTarget = 0;
    this.tpsSpring.x = 0;
    this.tpsSpring.v = 0;
    this.levelTarget = 0;
    this.levelSpring.x = 0;
    this.levelSpring.v = 0;
  }

  private advanceTime(now: number): number {
    if (!Number.isFinite(now)) return 0;
    if (this.lastTime === undefined || now <= this.lastTime) {
      if (this.lastTime === undefined) this.lastTime = now;
      return 0;
    }
    const dt = Math.min((now - this.lastTime) / 1_000, MAX_FRAME_SECONDS);
    this.lastTime = now;
    return dt;
  }
}

export function createLiveTpsAnimation(
  meter: Pick<LiveTpsMeter, "snapshot">,
  options?: LiveTpsAnimationOptions,
): LiveTpsAnimation {
  return new LiveTpsAnimation(meter, options);
}
