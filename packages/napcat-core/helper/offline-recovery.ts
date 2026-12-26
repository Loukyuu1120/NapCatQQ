export interface OfflineRecoveryOptions {
  // 当前账号是否在线
  isOnline: () => boolean;
  // 刚下线：同步 WebUI 状态
  onOffline: (tips: string) => void;
  // 静默离线期间账号自己恢复了，不需要重启
  onRecovered: () => void;
  // 重启 Worker；返回 false 或抛错表示失败，之后可以再次触发
  restart: (tips: string) => Promise<boolean>;
  // 被踢下线后基础等待时间。默认提高到 30 秒，避免风控踢出后立即高频重连加剧封禁
  kickedDelayMs?: number;
  // 静默离线后多久重启。网络短暂断开时 QQ 也可能报离线，先给它自己重连的机会，
  // 不然一次网络抖动就会把整个 Worker 重启掉
  selfOfflineDelayMs?: number;
  // 连续下线时的指数退避上限（毫秒），默认 5 分钟
  maxBackoffDelayMs?: number;
  // 连续下线计数重置窗口（毫秒），默认 10 分钟
  backoffResetWindowMs?: number;
}

/**
 * 下线恢复：被踢下线（KickedOffLine）和静默离线（SelfOffline）共用。
 * 返回的函数在每次收到下线事件时调用，allowSelfRecovery 为 true 表示静默离线。
 * 内置连续下线指数退避，防止被风控踢出后立即反复重连。
 */
export function createOfflineRecovery ({
  isOnline,
  onOffline,
  onRecovered,
  restart,
  kickedDelayMs = 30_000,
  selfOfflineDelayMs = 60_000,
  maxBackoffDelayMs = 300_000,
  backoffResetWindowMs = 600_000,
}: OfflineRecoveryOptions) {
  let restartRequested = false;
  let selfRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let consecutiveOfflineCount = 0;
  let lastOfflineAt = 0;

  return (tips: string, allowSelfRecovery: boolean) => {
    onOffline(tips);

    const now = Date.now();
    if (now - lastOfflineAt > backoffResetWindowMs) {
      consecutiveOfflineCount = 0;
    }
    lastOfflineAt = now;

    if (restartRequested) {
      // 被踢时离线状态可能先到：还在等静默离线自行恢复的话，不用再等了
      if (allowSelfRecovery || !selfRecoveryTimer) return;
      clearTimeout(selfRecoveryTimer);
    }
    restartRequested = true;
    consecutiveOfflineCount += 1;
    const baseDelay = allowSelfRecovery ? selfOfflineDelayMs : kickedDelayMs;
    const multiplier = Math.pow(2, Math.max(0, consecutiveOfflineCount - 1));
    const delayMs = Math.min(baseDelay * multiplier, Math.max(baseDelay, maxBackoffDelayMs));
    // 不在 RefreshQRcode 请求里直接重启 Worker，否则请求在返回前就被中断，
    // 浏览器只能得到 ERR_EMPTY_RESPONSE；延后调度也让前端先看到「二维码已清空、正在恢复」
    const timer = setTimeout(() => {
      selfRecoveryTimer = undefined;
      if (allowSelfRecovery && isOnline()) {
        restartRequested = false;
        consecutiveOfflineCount = 0;
        onRecovered();
        return;
      }
      restart(tips).then((ok) => {
        if (!ok) restartRequested = false;
      }, () => {
        restartRequested = false;
      });
    }, delayMs);
    selfRecoveryTimer = allowSelfRecovery ? timer : undefined;
  };
}
