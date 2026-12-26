export type NamingStyle = 'space' | 'snake' | 'prefix_space';

export type BotMode = 'polling' | 'webhook' | 'stopped';

export type ConversionSource = 'telegram' | 'web';

export interface BotSettings {
  defaultStyle: NamingStyle;
  prefix: string;
  sendSuccessMessage: boolean;
  bilingualReplies: boolean;
  includeReadyCaption: boolean;
  includeBotTagInCaption: boolean;
}

export interface ConversionRecord {
  id: string;
  originalName: string;
  renamedName: string;
  fileSizeBytes: number;
  style: NamingStyle;
  source: ConversionSource;
  durationMs: number;
  usedCustomCaption: boolean;
  userLabel: string;
  timestamp: string;
}

export interface BotStats {
  totalConverted: number;
  telegramConverted: number;
  webConverted: number;
  totalBytes: number;
  averageDurationMs: number;
  uniqueUsers: number;
  todayConverted: number;
}

export interface BotInfo {
  id: number;
  username: string;
  firstName: string;
  canJoinGroups: boolean;
}

export interface BotStatusResponse {
  configured: boolean;
  tokenSource: 'env' | 'runtime' | 'none';
  maskedToken: string | null;
  connected: boolean;
  mode: BotMode;
  pollingActive: boolean;
  webhookUrl: string | null;
  lastError: string | null;
  lastUpdateAt: string | null;
  commandsSynced: boolean;
  bot: BotInfo | null;
  settings: BotSettings;
  stats: BotStats;
  history: ConversionRecord[];
  appUrlConfigured: boolean;
}

export interface NavItem {
  id: 'overview' | 'renamer' | 'history' | 'setup';
  label: string;
  amharic: string;
}
