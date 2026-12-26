interface BypassOptions {
  hook: boolean;
  window: boolean;
  module: boolean;
  process: boolean;
  container: boolean;
  js: boolean;
}

interface AntiRiskConfig {
  enabled: boolean;
  minIntervalMs: number;
  maxJitterMs: number;
  globalMinIntervalMs: number;
  maxPerMinutePerPeer: number;
  maxPerMinuteGlobal: number;
  duplicateWindowMs: number;
  duplicateCooldownMs: number;
  blockDuplicates: boolean;
  circuitBreakerThreshold: number;
  circuitBreakerCooldownMs: number;
  maxQueueWaitMs: number;
}

interface NapCatConfig {
  fileLog: boolean;
  consoleLog: boolean;
  fileLogLevel: string;
  consoleLogLevel: string;
  packetBackend: string;
  packetServer: string;
  o3HookMode: number;
  autoTimeSync: boolean;
  bypass?: BypassOptions;
  antiRisk?: AntiRiskConfig;
}
