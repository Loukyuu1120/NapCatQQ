import { LogWrapper } from '@/napcat-core/helper/log';
import { Peer } from '@/napcat-core/types';
import { createHash } from 'node:crypto';

export interface AntiRiskOptions {
  enabled?: boolean;
  minIntervalMs?: number;
  maxJitterMs?: number;
  globalMinIntervalMs?: number;
  maxPerMinutePerPeer?: number;
  maxPerMinuteGlobal?: number;
  duplicateWindowMs?: number;
  duplicateCooldownMs?: number;
  blockDuplicates?: boolean;
  circuitBreakerThreshold?: number;
  circuitBreakerCooldownMs?: number;
  maxQueueWaitMs?: number;
}

export const DEFAULT_ANTI_RISK_OPTIONS: Required<AntiRiskOptions> = {
  enabled: true,
  minIntervalMs: 800,
  maxJitterMs: 600,
  globalMinIntervalMs: 250,
  maxPerMinutePerPeer: 20,
  maxPerMinuteGlobal: 60,
  duplicateWindowMs: 15000,
  duplicateCooldownMs: 3000,
  blockDuplicates: false,
  circuitBreakerThreshold: 3,
  circuitBreakerCooldownMs: 120000,
  maxQueueWaitMs: 30000,
};

interface PeerRiskState {
  lastSentAt: number;
  recentSentTimestamps: number[];
  recentTextHashes: Map<string, number>;
  consecutiveFailures: number;
  circuitOpenUntil: number;
  lastActiveAt: number;
}

const ONE_MINUTE_MS = 60000;
const STALE_PEER_TTL_MS = 30 * 60 * 1000;

function sleep (ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

function hashText (text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * 出站消息防风控控制器
 * - 按会话串行化发送队列，避免并发突刺
 * - 为同会话与全局发送添加最小间隔与随机抖动
 * - 基于 60 秒滑窗限制单会话和全局发送速率
 * - 识别短时间重复文本并增加额外间隔（或可选拦截）
 * - 连续失败或超时后对目标会话触发短时熔断冷却
 */
export class AntiRiskGuard {
  private readonly logger: LogWrapper;
  private readonly getOptions: () => AntiRiskOptions | undefined;
  private readonly peerStates: Map<string, PeerRiskState> = new Map();
  private readonly peerQueues: Map<string, Promise<void>> = new Map();
  private globalLastSentAt = 0;
  private globalSentTimestamps: number[] = [];
  private lastPruneAt = 0;
  private globalPausedUntil = 0;
  private globalPauseReason = '';

  constructor (logger: LogWrapper, getOptions: () => AntiRiskOptions | undefined) {
    this.logger = logger;
    this.getOptions = getOptions;
  }

  private resolveOptions (): Required<AntiRiskOptions> {
    const raw = this.getOptions();
    if (process.env['NAPCAT_DISABLE_ANTI_RISK'] === '1') {
      return { ...DEFAULT_ANTI_RISK_OPTIONS, ...raw, enabled: false };
    }
    return {
      enabled: raw?.enabled ?? DEFAULT_ANTI_RISK_OPTIONS.enabled,
      minIntervalMs: Math.max(0, raw?.minIntervalMs ?? DEFAULT_ANTI_RISK_OPTIONS.minIntervalMs),
      maxJitterMs: Math.max(0, raw?.maxJitterMs ?? DEFAULT_ANTI_RISK_OPTIONS.maxJitterMs),
      globalMinIntervalMs: Math.max(0, raw?.globalMinIntervalMs ?? DEFAULT_ANTI_RISK_OPTIONS.globalMinIntervalMs),
      maxPerMinutePerPeer: Math.max(0, raw?.maxPerMinutePerPeer ?? DEFAULT_ANTI_RISK_OPTIONS.maxPerMinutePerPeer),
      maxPerMinuteGlobal: Math.max(0, raw?.maxPerMinuteGlobal ?? DEFAULT_ANTI_RISK_OPTIONS.maxPerMinuteGlobal),
      duplicateWindowMs: Math.max(0, raw?.duplicateWindowMs ?? DEFAULT_ANTI_RISK_OPTIONS.duplicateWindowMs),
      duplicateCooldownMs: Math.max(0, raw?.duplicateCooldownMs ?? DEFAULT_ANTI_RISK_OPTIONS.duplicateCooldownMs),
      blockDuplicates: raw?.blockDuplicates ?? DEFAULT_ANTI_RISK_OPTIONS.blockDuplicates,
      circuitBreakerThreshold: Math.max(0, raw?.circuitBreakerThreshold ?? DEFAULT_ANTI_RISK_OPTIONS.circuitBreakerThreshold),
      circuitBreakerCooldownMs: Math.max(0, raw?.circuitBreakerCooldownMs ?? DEFAULT_ANTI_RISK_OPTIONS.circuitBreakerCooldownMs),
      maxQueueWaitMs: Math.max(0, raw?.maxQueueWaitMs ?? DEFAULT_ANTI_RISK_OPTIONS.maxQueueWaitMs),
    };
  }

  private getPeerKey (peer: Peer): string {
    return `${peer.chatType}:${peer.peerUid}`;
  }

  private getOrCreateState (peerKey: string, now: number): PeerRiskState {
    let state = this.peerStates.get(peerKey);
    if (!state) {
      state = {
        lastSentAt: 0,
        recentSentTimestamps: [],
        recentTextHashes: new Map(),
        consecutiveFailures: 0,
        circuitOpenUntil: 0,
        lastActiveAt: now,
      };
      this.peerStates.set(peerKey, state);
    }
    state.lastActiveAt = now;
    return state;
  }

  private pruneWindow (timestamps: number[], now: number): void {
    const cutoff = now - ONE_MINUTE_MS;
    while (timestamps.length > 0 && timestamps[0]! <= cutoff) {
      timestamps.shift();
    }
  }

  private pruneStaleStates (now: number): void {
    if (now - this.lastPruneAt < 5 * 60 * 1000) return;
    this.lastPruneAt = now;
    for (const [key, state] of this.peerStates.entries()) {
      if (
        !this.peerQueues.has(key) &&
        state.circuitOpenUntil <= now &&
        now - state.lastActiveAt > STALE_PEER_TTL_MS
      ) {
        this.peerStates.delete(key);
      }
    }
  }

  private computeWaitMs (
    peerKey: string,
    state: PeerRiskState,
    opts: Required<AntiRiskOptions>,
    textSummary: string,
    now: number
  ): { waitMs: number; isDuplicate: boolean; } {
    this.pruneWindow(state.recentSentTimestamps, now);
    this.pruneWindow(this.globalSentTimestamps, now);

    // 清理过期文本哈希
    if (opts.duplicateWindowMs > 0) {
      for (const [hash, ts] of state.recentTextHashes.entries()) {
        if (now - ts > opts.duplicateWindowMs) {
          state.recentTextHashes.delete(hash);
        }
      }
    }

    let waitMs = 0;

    // 单会话最小间隔 + 随机抖动
    if (opts.minIntervalMs > 0 && state.lastSentAt > 0) {
      const jitter = opts.maxJitterMs > 0 ? Math.floor(Math.random() * opts.maxJitterMs) : 0;
      const targetAt = state.lastSentAt + opts.minIntervalMs + jitter;
      waitMs = Math.max(waitMs, targetAt - now);
    }

    // 全局最小间隔
    if (opts.globalMinIntervalMs > 0 && this.globalLastSentAt > 0) {
      const targetAt = this.globalLastSentAt + opts.globalMinIntervalMs;
      waitMs = Math.max(waitMs, targetAt - now);
    }

    // 单会话 60 秒滑窗限流
    if (opts.maxPerMinutePerPeer > 0 && state.recentSentTimestamps.length >= opts.maxPerMinutePerPeer) {
      const oldest = state.recentSentTimestamps[0]!;
      waitMs = Math.max(waitMs, oldest + ONE_MINUTE_MS - now);
    }

    // 全局 60 秒滑窗限流
    if (opts.maxPerMinuteGlobal > 0 && this.globalSentTimestamps.length >= opts.maxPerMinuteGlobal) {
      const oldest = this.globalSentTimestamps[0]!;
      waitMs = Math.max(waitMs, oldest + ONE_MINUTE_MS - now);
    }

    // 重复文本检测
    let isDuplicate = false;
    const trimmed = textSummary.trim();
    if (trimmed.length > 0 && opts.duplicateWindowMs > 0) {
      const hash = hashText(trimmed);
      const prevTs = state.recentTextHashes.get(hash);
      if (prevTs !== undefined && now - prevTs < opts.duplicateWindowMs) {
        isDuplicate = true;
        if (opts.blockDuplicates) {
          throw new Error(`[AntiRisk] 会话 ${peerKey} 在 ${opts.duplicateWindowMs}ms 内重复发送相同文本，已拦截`);
        }
        if (opts.duplicateCooldownMs > 0) {
          waitMs = Math.max(waitMs, prevTs + opts.duplicateCooldownMs - now);
        }
      }
    }

    return { waitMs, isDuplicate };
  }

  private recordSent (peerKey: string, state: PeerRiskState, textSummary: string, now: number): void {
    state.lastSentAt = now;
    state.recentSentTimestamps.push(now);
    this.globalLastSentAt = now;
    this.globalSentTimestamps.push(now);
    const trimmed = textSummary.trim();
    if (trimmed.length > 0) {
      state.recentTextHashes.set(hashText(trimmed), now);
    }
  }

  private recordSuccess (state: PeerRiskState): void {
    state.consecutiveFailures = 0;
  }

  private recordFailure (peerKey: string, state: PeerRiskState, opts: Required<AntiRiskOptions>, err: unknown): void {
    if (opts.circuitBreakerThreshold <= 0 || opts.circuitBreakerCooldownMs <= 0) return;
    state.consecutiveFailures += 1;
    if (state.consecutiveFailures >= opts.circuitBreakerThreshold) {
      state.circuitOpenUntil = Date.now() + opts.circuitBreakerCooldownMs;
      state.consecutiveFailures = 0;
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.logWarn(
        `[AntiRisk] 会话 ${peerKey} 连续发送失败达到阈值 (${opts.circuitBreakerThreshold})，触发熔断冷却 ${Math.round(opts.circuitBreakerCooldownMs / 1000)}s，原因: ${reason}`
      );
    }
  }

  pauseAll (reason: string, durationMs = 5 * 60 * 1000): void {
    const until = Date.now() + Math.max(0, durationMs);
    if (until > this.globalPausedUntil) {
      this.globalPausedUntil = until;
      this.globalPauseReason = reason;
      this.logger.logWarn(`[AntiRisk] 已全局暂停出站发送 ${Math.round(durationMs / 1000)}s，原因: ${reason}`);
    }
  }

  resumeAll (): void {
    if (this.globalPausedUntil > 0) {
      this.globalPausedUntil = 0;
      this.globalPauseReason = '';
      this.logger.log('[AntiRisk] 账号恢复在线，已解除全局发送暂停');
    }
  }

  private assertNotGlobalPaused (now: number): void {
    if (this.globalPausedUntil > now) {
      const remainingSec = Math.ceil((this.globalPausedUntil - now) / 1000);
      const reasonSuffix = this.globalPauseReason ? `（${this.globalPauseReason}）` : '';
      throw new Error(`[AntiRisk] 账号处于全局风控暂停期，剩余 ${remainingSec}s${reasonSuffix}`);
    }
  }

  async run<T> (peer: Peer, textSummary: string, task: () => Promise<T>): Promise<T> {
    const opts = this.resolveOptions();
    if (!opts.enabled) {
      return await task();
    }

    this.assertNotGlobalPaused(Date.now());

    const peerKey = this.getPeerKey(peer);
    const prevQueue = this.peerQueues.get(peerKey) ?? Promise.resolve();

    let releaseQueue!: () => void;
    const currentQueue = new Promise<void>(resolve => {
      releaseQueue = resolve;
    });
    const chainedQueue = prevQueue.catch(() => undefined).then(() => currentQueue);
    this.peerQueues.set(peerKey, chainedQueue);

    await prevQueue.catch(() => undefined);

    try {
      const now = Date.now();
      this.assertNotGlobalPaused(now);
      this.pruneStaleStates(now);
      const state = this.getOrCreateState(peerKey, now);

      if (state.circuitOpenUntil > now) {
        const remainingSec = Math.ceil((state.circuitOpenUntil - now) / 1000);
        throw new Error(`[AntiRisk] 会话 ${peerKey} 处于防风控熔断冷却期，剩余 ${remainingSec}s`);
      }

      const { waitMs, isDuplicate } = this.computeWaitMs(peerKey, state, opts, textSummary, now);
      if (isDuplicate) {
        this.logger.logWarn(`[AntiRisk] 会话 ${peerKey} 短时间内出现重复文本发送，已附加防风控延迟 ${waitMs}ms`);
      }

      if (waitMs > 0) {
        const boundedWait = opts.maxQueueWaitMs > 0 ? Math.min(waitMs, opts.maxQueueWaitMs) : waitMs;
        if (boundedWait > 0) {
          this.logger.logDebug(`[AntiRisk] 会话 ${peerKey} 发送节流等待 ${boundedWait}ms`);
          await sleep(boundedWait);
        }
      }

      const sendAt = Date.now();
      this.assertNotGlobalPaused(sendAt);
      this.recordSent(peerKey, state, textSummary, sendAt);

      try {
        const result = await task();
        this.recordSuccess(state);
        return result;
      } catch (err) {
        this.recordFailure(peerKey, state, opts, err);
        throw err;
      }
    } finally {
      releaseQueue();
      if (this.peerQueues.get(peerKey) === chainedQueue) {
        this.peerQueues.delete(peerKey);
      }
    }
  }
}
