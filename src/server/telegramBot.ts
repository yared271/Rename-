import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  DEFAULT_PREFIX,
  MAX_TELEGRAM_FILE_BYTES,
  SAMPLE_FILENAME,
  formatBytes,
  formatRenamedFilename,
  formatRenamedWithExtension,
  hasPdfMagicBytes,
  isBinLikeFileName,
  isJpegBytes,
  isPngBytes,
  isValidPdfFileName,
  sanitizePrefix,
  shouldInspectBytesForPdf,
  shouldUseCaptionAsName,
  wrapJpegInPdf,
} from '../lib/rename.ts';
import type {
  BotInfo,
  BotMode,
  BotSettings,
  BotStats,
  BotStatusResponse,
  ConversionRecord,
  NamingStyle,
} from '../types.ts';

const TELEGRAM_API_ORIGIN = 'https://api.telegram.org';
const TOKEN_PATTERN = /^\d{5,}:[A-Za-z0-9_-]{20,}$/;
const MAX_HISTORY_ITEMS = 200;

interface PersistedState {
  settings: BotSettings;
  userStyles: Record<string, NamingStyle>;
  stats: {
    totalConverted: number;
    telegramConverted: number;
    webConverted: number;
    totalBytes: number;
    totalDurationMs: number;
    uniqueUserIds: string[];
  };
  history: ConversionRecord[];
}

interface TelegramResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  can_join_groups?: boolean;
}

interface TelegramDocument {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

interface TelegramMessage {
  message_id: number;
  message_thread_id?: number;
  from?: TelegramUser;
  chat: { id: number; type: string };
  text?: string;
  caption?: string;
  document?: TelegramDocument;
  forward_origin?: unknown;
  forward_from?: unknown;
  forward_from_chat?: unknown;
  forward_sender_name?: string;
  forward_date?: number;
}

interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  channel_post?: TelegramMessage;
  edited_channel_post?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

interface TelegramFile {
  file_id: string;
  file_path?: string;
  file_size?: number;
}

const DEFAULT_SETTINGS: BotSettings = {
  defaultStyle: 'snake',
  prefix: DEFAULT_PREFIX,
  sendSuccessMessage: true,
  bilingualReplies: true,
  includeReadyCaption: false,
  includeBotTagInCaption: false,
};

function isValidNamingStyle(value: unknown): value is NamingStyle {
  return value === 'space' || value === 'snake' || value === 'prefix_space';
}

function maskToken(token: string | null): string | null {
  if (!token) return null;
  if (token.length <= 12) return '••••';
  return `${token.slice(0, 6)}••••${token.slice(-4)}`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function safeUserLabel(user?: TelegramUser): string {
  if (!user) return 'Telegram User';
  if (user.username) return `@${user.username}`;
  const full = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
  return full || `User ${user.id}`;
}

export class EfaydaTelegramBot {
  private token: string | null = null;
  private tokenSource: 'env' | 'runtime' | 'none' = 'none';
  private botInfo: BotInfo | null = null;
  private mode: BotMode = 'stopped';
  private pollingActive = false;
  private pollingAbort: AbortController | null = null;
  private pollingOffset = 0;
  private webhookUrl: string | null = null;
  private webhookSecret: string;
  private lastError: string | null = null;
  private lastUpdateAt: string | null = null;
  private commandsSynced = false;

  private readonly dataDir: string;
  private readonly statePath: string;
  private state: PersistedState;
  private saveTimer: NodeJS.Timeout | null = null;
  private readonly processedUpdateIds = new Set<number>();

  constructor() {
    this.dataDir = path.resolve(process.cwd(), 'data');
    this.statePath = path.resolve(this.dataDir, 'bot-state.json');
    if (!this.statePath.startsWith(this.dataDir + path.sep)) {
      throw new Error('Invalid state file path.');
    }

    const envSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
    this.webhookSecret =
      envSecret && envSecret.length >= 16
        ? envSecret
        : crypto.randomBytes(24).toString('hex');

    this.state = this.loadState();
  }

  private loadState(): PersistedState {
    const fallback: PersistedState = {
      settings: { ...DEFAULT_SETTINGS },
      userStyles: {},
      stats: {
        totalConverted: 0,
        telegramConverted: 0,
        webConverted: 0,
        totalBytes: 0,
        totalDurationMs: 0,
        uniqueUserIds: [],
      },
      history: [],
    };

    try {
      if (!fs.existsSync(this.statePath)) return fallback;
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as Partial<PersistedState>;
      const settings: BotSettings = {
        defaultStyle: isValidNamingStyle(raw.settings?.defaultStyle)
          ? raw.settings.defaultStyle
          : DEFAULT_SETTINGS.defaultStyle,
        prefix: sanitizePrefix(raw.settings?.prefix),
        sendSuccessMessage:
          typeof raw.settings?.sendSuccessMessage === 'boolean'
            ? raw.settings.sendSuccessMessage
            : DEFAULT_SETTINGS.sendSuccessMessage,
        bilingualReplies:
          typeof raw.settings?.bilingualReplies === 'boolean'
            ? raw.settings.bilingualReplies
            : DEFAULT_SETTINGS.bilingualReplies,
        includeReadyCaption:
          typeof raw.settings?.includeReadyCaption === 'boolean'
            ? raw.settings.includeReadyCaption
            : false,
        includeBotTagInCaption:
          typeof raw.settings?.includeReadyCaption === 'boolean' &&
          typeof raw.settings?.includeBotTagInCaption === 'boolean'
            ? raw.settings.includeBotTagInCaption
            : false,
      };

      const userStyles: Record<string, NamingStyle> = {};
      if (raw.userStyles && typeof raw.userStyles === 'object') {
        for (const [k, v] of Object.entries(raw.userStyles)) {
          if (/^\-?\d+$/.test(k) && isValidNamingStyle(v)) {
            userStyles[k] = v;
          }
        }
      }

      const history = Array.isArray(raw.history)
        ? raw.history.slice(0, MAX_HISTORY_ITEMS)
        : [];

      const uniqueUserIds = Array.isArray(raw.stats?.uniqueUserIds)
        ? raw.stats.uniqueUserIds.filter((id): id is string => typeof id === 'string').slice(0, 5000)
        : [];

      return {
        settings,
        userStyles,
        stats: {
          totalConverted: Number(raw.stats?.totalConverted) || 0,
          telegramConverted: Number(raw.stats?.telegramConverted) || 0,
          webConverted: Number(raw.stats?.webConverted) || 0,
          totalBytes: Number(raw.stats?.totalBytes) || 0,
          totalDurationMs: Number(raw.stats?.totalDurationMs) || 0,
          uniqueUserIds,
        },
        history,
      };
    } catch {
      return fallback;
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        if (!fs.existsSync(this.dataDir)) {
          fs.mkdirSync(this.dataDir, { recursive: true });
        }
        const tempPath = path.resolve(this.dataDir, 'bot-state.json.tmp');
        if (!tempPath.startsWith(this.dataDir + path.sep)) return;
        fs.writeFileSync(tempPath, JSON.stringify(this.state, null, 2), 'utf8');
        fs.renameSync(tempPath, this.statePath);
      } catch {
        // Ignore transient write failures; runtime state remains intact
      }
    }, 300);
  }

  async initFromEnv(): Promise<void> {
    const envToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
    if (!envToken) return;
    if (!TOKEN_PATTERN.test(envToken)) {
      this.lastError = 'TELEGRAM_BOT_TOKEN in environment does not match expected Telegram format.';
      return;
    }

    try {
      const publicUrl =
        process.env.RENDER_EXTERNAL_URL?.trim() || process.env.APP_URL?.trim() || '';
      const useWebhook =
        Boolean(process.env.RENDER || process.env.RENDER_EXTERNAL_URL) &&
        /^https:\/\//i.test(publicUrl) &&
        !publicUrl.includes('MY_APP_URL') &&
        process.env.BOT_FORCE_POLLING !== 'true';

      if (useWebhook) {
        await this.connect(envToken, 'env', false);
        try {
          await this.setWebhook(publicUrl);
        } catch {
          await this.startPolling();
        }
      } else {
        await this.connect(envToken, 'env', true);
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'Failed to connect bot from environment.';
    }
  }

  private getApiUrl(token: string, method: string): string {
    return `${TELEGRAM_API_ORIGIN}/bot${token}/${method}`;
  }

  private async callTelegram<T>(
    method: string,
    body?: Record<string, unknown> | FormData,
    options?: { token?: string; signal?: AbortSignal; timeoutMs?: number }
  ): Promise<TelegramResponse<T>> {
    const activeToken = options?.token ?? this.token;
    if (!activeToken) {
      throw new Error('Telegram bot token is not configured.');
    }

    const controller = new AbortController();
    const timeoutMs = options?.timeoutMs ?? 20000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onParentAbort = () => controller.abort();
    if (options?.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        throw new Error('Request aborted.');
      }
      options.signal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      const isFormData = body instanceof FormData;
      const res = await fetch(this.getApiUrl(activeToken, method), {
        method: body ? 'POST' : 'GET',
        headers: isFormData || !body ? undefined : { 'Content-Type': 'application/json' },
        body: isFormData ? body : body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      const data = (await res.json()) as TelegramResponse<T>;
      if (!data.ok) {
        const err = new Error(data.description || `Telegram API error (${res.status}).`) as Error & {
          errorCode?: number;
          retryAfterSec?: number;
        };
        err.errorCode = data.error_code ?? res.status;
        const retryAfter = (data as { parameters?: { retry_after?: number } }).parameters
          ?.retry_after;
        if (typeof retryAfter === 'number') {
          err.retryAfterSec = retryAfter;
        }
        throw err;
      }
      return data;
    } finally {
      clearTimeout(timer);
      if (options?.signal) {
        options.signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  private async callTelegramWithRetry<T>(
    method: string,
    bodyFactory: () => Record<string, unknown> | FormData,
    options?: { timeoutMs?: number; retries?: number }
  ): Promise<TelegramResponse<T>> {
    const retries = options?.retries ?? 2;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await this.callTelegram<T>(method, bodyFactory(), {
          timeoutMs: options?.timeoutMs,
        });
      } catch (err) {
        const coded = err as Error & { errorCode?: number; retryAfterSec?: number };
        const code = coded.errorCode;
        const isTransient =
          code === 429 ||
          (typeof code === 'number' && code >= 500) ||
          !code;
        if (!isTransient || attempt === retries) {
          throw err;
        }
        const delayMs = coded.retryAfterSec
          ? Math.min(coded.retryAfterSec * 1000, 10000)
          : 500 * (attempt + 1);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    throw new Error(`Telegram ${method} failed after retries.`);
  }

  async connect(
    rawToken: string,
    source: 'env' | 'runtime' = 'runtime',
    autoStartPolling = true
  ): Promise<BotStatusResponse> {
    const trimmed = rawToken.trim();
    if (!TOKEN_PATTERN.test(trimmed)) {
      throw new Error('Invalid Telegram bot token format. Copy the full token from @BotFather.');
    }

    // Verify token against Telegram before storing
    const meRes = await this.callTelegram<TelegramUser>('getMe', undefined, {
      token: trimmed,
      timeoutMs: 12000,
    });
    const me = meRes.result;
    if (!me || !me.username) {
      throw new Error('Telegram did not return valid bot information.');
    }

    // Cleanly stop any previous loop before replacing token
    this.stopPolling();

    this.token = trimmed;
    this.tokenSource = source;
    this.botInfo = {
      id: me.id,
      username: me.username,
      firstName: me.first_name || me.username,
      canJoinGroups: Boolean(me.can_join_groups),
    };
    this.lastError = null;
    this.commandsSynced = false;

    await this.syncBotCommands().catch(() => {
      // Non-fatal if command sync fails momentarily
    });

    if (autoStartPolling) {
      await this.startPolling();
    } else {
      this.mode = 'stopped';
    }

    return this.getStatus();
  }

  async disconnect(): Promise<BotStatusResponse> {
    this.stopPolling();
    if (this.token && this.webhookUrl) {
      await this.callTelegram('deleteWebhook', { drop_pending_updates: false }).catch(() => {});
    }
    this.token = null;
    this.tokenSource = 'none';
    this.botInfo = null;
    this.mode = 'stopped';
    this.webhookUrl = null;
    this.lastError = null;
    this.commandsSynced = false;
    return this.getStatus();
  }

  async syncBotCommands(): Promise<void> {
    if (!this.token) {
      throw new Error('Connect a Telegram bot first.');
    }
    await this.callTelegram('setMyCommands', {
      commands: [
        { command: 'start', description: 'Welcome & naming style selector' },
        { command: 'format', description: 'Switch efayda PDF naming style' },
        { command: 'stats', description: 'View PDF conversion stats' },
        { command: 'help', description: 'How to use this bot' },
      ],
    });
    this.commandsSynced = true;
  }

  async startPolling(): Promise<void> {
    if (!this.token) {
      throw new Error('Connect a Telegram bot token first.');
    }
    if (this.pollingActive) return;

    // Ensure no webhook conflicts with long polling
    await this.callTelegram('deleteWebhook', { drop_pending_updates: false });
    this.webhookUrl = null;
    this.mode = 'polling';
    this.pollingActive = true;
    this.lastError = null;
    const abort = new AbortController();
    this.pollingAbort = abort;

    void this.runPollingLoop(abort);
  }

  stopPolling(): void {
    this.pollingActive = false;
    if (this.pollingAbort) {
      this.pollingAbort.abort();
      this.pollingAbort = null;
    }
    if (this.mode === 'polling') {
      this.mode = 'stopped';
    }
  }

  async setWebhook(appUrl: string): Promise<void> {
    if (!this.token) {
      throw new Error('Connect a Telegram bot token first.');
    }

    let parsed: URL;
    try {
      parsed = new URL(appUrl);
    } catch {
      throw new Error('APP_URL is missing or invalid for webhook setup.');
    }
    if (parsed.protocol !== 'https:') {
      throw new Error('Telegram webhooks require an HTTPS APP_URL.');
    }

    this.stopPolling();
    const webhookUrl = `${parsed.origin}/api/telegram/webhook`;
    await this.callTelegram('setWebhook', {
      url: webhookUrl,
      secret_token: this.webhookSecret,
      allowed_updates: [
        'message',
        'edited_message',
        'channel_post',
        'edited_channel_post',
        'callback_query',
      ],
      max_connections: 40,
      drop_pending_updates: false,
    });
    this.webhookUrl = webhookUrl;
    this.mode = 'webhook';
    this.lastError = null;
  }

  async stopAll(): Promise<void> {
    this.stopPolling();
    if (this.token && this.webhookUrl) {
      await this.callTelegram('deleteWebhook', { drop_pending_updates: false }).catch(() => {});
      this.webhookUrl = null;
    }
    this.mode = 'stopped';
  }

  verifyWebhookSecret(headerValue?: string | string[]): boolean {
    const provided = Array.isArray(headerValue) ? headerValue[0] : headerValue;
    if (!provided || typeof provided !== 'string') return false;
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(this.webhookSecret, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  private async runPollingLoop(abort: AbortController): Promise<void> {
    let backoffMs = 500;

    while (this.pollingActive && !abort.signal.aborted && this.token) {
      try {
        const res = await this.callTelegram<TelegramUpdate[]>(
          'getUpdates',
          {
            offset: this.pollingOffset,
            timeout: 25,
            allowed_updates: [
              'message',
              'edited_message',
              'channel_post',
              'edited_channel_post',
              'callback_query',
            ],
          },
          { signal: abort.signal, timeoutMs: 32000 }
        );

        backoffMs = 500;
        const updates = res.result || [];
        if (updates.length > 0) {
          for (const update of updates) {
            if (update.update_id >= this.pollingOffset) {
              this.pollingOffset = update.update_id + 1;
            }
            // Dispatch each update concurrently for maximum throughput
            void this.handleUpdate(update).catch((err) => {
              this.lastError = err instanceof Error ? err.message : 'Failed handling update.';
            });
          }
        }
      } catch (err) {
        if (abort.signal.aborted || !this.pollingActive) break;
        const message = err instanceof Error ? err.message : 'Polling connection error.';
        if (!message.toLowerCase().includes('aborted')) {
          this.lastError = message;
        }
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 8000);
      }
    }

    if (this.pollingAbort === abort) {
      this.pollingActive = false;
      if (this.mode === 'polling') {
        this.mode = 'stopped';
      }
    }
  }

  private getUserStyle(userId?: number): NamingStyle {
    if (!userId) return this.state.settings.defaultStyle;
    return this.state.userStyles[String(userId)] ?? this.state.settings.defaultStyle;
  }

  private buildWelcomeText(style: NamingStyle): string {
    const prefix = sanitizePrefix(this.state.settings.prefix);
    const result = formatRenamedFilename(SAMPLE_FILENAME, style, undefined, prefix);
    const lines = [
      `<b>Welcome to eFayda PDF Renamer Bot</b>`,
      '',
      `Send me any PDF file and I will prepend "<code>${escapeHtml(prefix)}</code>" to its filename and send it right back.`,
      '',
      `Example: <code>${escapeHtml(SAMPLE_FILENAME)}</code>`,
      `Result: <code>${escapeHtml(result)}</code>`,
      '',
      `Tip: You can also attach a caption with a custom name when sending a PDF. Use /format or the buttons below to switch naming style.`,
    ];

    if (this.state.settings.bilingualReplies) {
      lines.push(
        '',
        `ማንኛውንም PDF ይላኩልኝ፤ ስሙ መጀመሪያ ላይ "<b>${escapeHtml(prefix)}</b>" ጨምሬ በፍጥነት እመልስልዎታለሁ።`
      );
    }

    return lines.join('\n');
  }

  private buildStyleKeyboard(activeStyle: NamingStyle) {
    const prefix = sanitizePrefix(this.state.settings.prefix);
    const makeLabel = (style: NamingStyle) => {
      const sample = formatRenamedFilename(SAMPLE_FILENAME, style, undefined, prefix);
      return style === activeStyle ? `✓ ${sample}` : sample;
    };

    return {
      inline_keyboard: [
        [{ text: makeLabel('space'), callback_data: 'style:space' }],
        [{ text: makeLabel('snake'), callback_data: 'style:snake' }],
        [{ text: makeLabel('prefix_space'), callback_data: 'style:prefix_space' }],
        [
          { text: '📊 Stats · ስታቲስቲክስ', callback_data: 'action:stats' },
          { text: '❓ Help · እርዳታ', callback_data: 'action:help' },
        ],
      ],
    };
  }

  private buildStatsText(): string {
    const stats = this.computeStats();
    const lines = [
      '<b>📊 eFayda Bot Statistics · ስታቲስቲክስ</b>',
      '',
      `Total PDFs renamed: <b>${stats.totalConverted}</b>`,
      `Telegram PDFs: <b>${stats.telegramConverted}</b>`,
      `Today: <b>${stats.todayConverted}</b>`,
      `Total volume: <b>${escapeHtml(formatBytes(stats.totalBytes))}</b>`,
      `Avg speed: <b>${stats.averageDurationMs > 0 ? `${stats.averageDurationMs} ms` : '—'}</b>`,
      `Active users: <b>${stats.uniqueUsers}</b>`,
    ];
    return lines.join('\n');
  }

  private buildHelpText(): string {
    const prefix = sanitizePrefix(this.state.settings.prefix);
    const activeExample = formatRenamedFilename(
      'Simbo Takilu Tadasa.pdf',
      this.state.settings.defaultStyle,
      undefined,
      prefix
    );
    return [
      '<b>❓ Help · እርዳታ</b>',
      '',
      '1. Send or forward any PDF file to this chat.',
      `2. I immediately prepend <code>${escapeHtml(prefix)}</code> and send it back.`,
      `   Example: <code>Simbo Takilu Tadasa.pdf</code> → <code>${escapeHtml(activeExample)}</code>`,
      '3. Optional: Add a caption to rename the file with a custom name.',
      '4. Use /format to switch between the 3 naming styles anytime.',
      '',
      'ማንኛውንም የፒዲኤፍ ፋይል ሲልኩ ስሙ ላይ efayda ጨምሬ በፍጥነት እመልስልዎታለሁ።',
    ].join('\n');
  }

  async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (this.processedUpdateIds.has(update.update_id)) return;
    this.processedUpdateIds.add(update.update_id);
    if (this.processedUpdateIds.size > 500) {
      const first = this.processedUpdateIds.values().next().value;
      if (typeof first === 'number') this.processedUpdateIds.delete(first);
    }

    this.lastUpdateAt = new Date().toISOString();

    if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query);
      return;
    }

    const incomingMessage =
      update.message ||
      update.edited_message ||
      update.channel_post ||
      update.edited_channel_post;
    if (incomingMessage) {
      await this.handleMessage(incomingMessage);
    }
  }

  private async handleCallbackQuery(query: TelegramCallbackQuery): Promise<void> {
    const data = query.data || '';
    const chatId = query.message?.chat.id;
    const messageId = query.message?.message_id;
    const userId = query.from.id;

    if (data.startsWith('style:')) {
      const chosen = data.slice('style:'.length);
      if (!isValidNamingStyle(chosen)) {
        await this.callTelegram('answerCallbackQuery', {
          callback_query_id: query.id,
          text: 'Unknown style.',
        }).catch(() => {});
        return;
      }

      this.state.userStyles[String(userId)] = chosen;
      this.scheduleSave();

      const previewName = formatRenamedFilename(
        SAMPLE_FILENAME,
        chosen,
        undefined,
        this.state.settings.prefix
      );

      await Promise.all([
        this.callTelegram('answerCallbackQuery', {
          callback_query_id: query.id,
          text: `Saved: ${previewName}`,
        }).catch(() => {}),
        chatId && messageId
          ? this.callTelegram('editMessageText', {
              chat_id: chatId,
              message_id: messageId,
              text: this.buildWelcomeText(chosen),
              parse_mode: 'HTML',
              reply_markup: this.buildStyleKeyboard(chosen),
            }).catch(() => {})
          : Promise.resolve(),
      ]);
      return;
    }

    if (data === 'action:stats') {
      await this.callTelegram('answerCallbackQuery', {
        callback_query_id: query.id,
      }).catch(() => {});
      if (chatId) {
        await this.callTelegram('sendMessage', {
          chat_id: chatId,
          text: this.buildStatsText(),
          parse_mode: 'HTML',
        });
      }
      return;
    }

    if (data === 'action:help') {
      await this.callTelegram('answerCallbackQuery', {
        callback_query_id: query.id,
      }).catch(() => {});
      if (chatId) {
        await this.callTelegram('sendMessage', {
          chat_id: chatId,
          text: this.buildHelpText(),
          parse_mode: 'HTML',
        });
      }
      return;
    }

    await this.callTelegram('answerCallbackQuery', {
      callback_query_id: query.id,
    }).catch(() => {});
  }

  private async handleMessage(message: TelegramMessage): Promise<void> {
    const chatId = message.chat.id;
    const userId = message.from?.id;

    if (message.document) {
      await this.handleDocumentMessage(message);
      return;
    }

    const text = (message.text || '').trim();
    const command = text.split(/\s+/)[0]?.toLowerCase().split('@')[0];

    if (command === '/start' || command === '/format' || command === '/style') {
      const style = this.getUserStyle(userId);
      await this.callTelegram('sendMessage', {
        chat_id: chatId,
        text: this.buildWelcomeText(style),
        parse_mode: 'HTML',
        reply_markup: this.buildStyleKeyboard(style),
      });
      return;
    }

    if (command === '/stats') {
      await this.callTelegram('sendMessage', {
        chat_id: chatId,
        text: this.buildStatsText(),
        parse_mode: 'HTML',
      });
      return;
    }

    if (command === '/help') {
      await this.callTelegram('sendMessage', {
        chat_id: chatId,
        text: this.buildHelpText(),
        parse_mode: 'HTML',
      });
      return;
    }

    // In groups/channels, ignore plain non-command chat messages to avoid noise
    if (message.chat.type !== 'private') {
      return;
    }

    const style = this.getUserStyle(userId);
    const tip = this.state.settings.bilingualReplies
      ? 'Please send a PDF file and I will rename it right away.\nእባክዎ የፒዲኤፍ (PDF) ፋይል ይላኩልኝ።'
      : 'Please send a PDF file and I will rename it right away.';

    await this.callTelegram('sendMessage', {
      chat_id: chatId,
      text: tip,
      reply_markup: this.buildStyleKeyboard(style),
    });
  }

  private async handleDocumentMessage(message: TelegramMessage): Promise<void> {
    const doc = message.document!;
    const chatId = message.chat.id;
    const threadId = message.message_thread_id;
    const userId = message.from?.id;
    const originalName = (doc.file_name || '').trim() || 'document.pdf';
    const isKnownPdf = isValidPdfFileName(originalName, doc.mime_type);
    const inspectBytes = !isKnownPdf && shouldInspectBytesForPdf(originalName, doc.mime_type);

    if (!isKnownPdf && !inspectBytes) {
      await this.callTelegram('sendMessage', {
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: this.state.settings.bilingualReplies
          ? '⚠️ Only PDF files are supported. Please send a .pdf document.\n⚠️ የሚደገፈው የPDF ፋይል ብቻ ነው።'
          : '⚠️ Only PDF files are supported. Please send a .pdf document.',
      }).catch(() => {});
      return;
    }

    if (doc.file_size && doc.file_size > MAX_TELEGRAM_FILE_BYTES) {
      await this.callTelegram('sendMessage', {
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: this.state.settings.bilingualReplies
          ? `⚠️ This file is ${formatBytes(doc.file_size)}. Telegram bots can only process files up to 20 MB.\n⚠️ ይህ ፋይል ${formatBytes(doc.file_size)} ነው፤ Telegram bot እስከ 20 MB ብቻ ይቀበላል።`
          : `⚠️ This file is ${formatBytes(doc.file_size)}. Telegram bots can only download files up to 20 MB.`,
      }).catch(() => {});
      return;
    }

    const startedAt = Date.now();
    const style = this.getUserStyle(userId);
    const isForwarded = Boolean(
      message.forward_origin ||
        message.forward_from ||
        message.forward_from_chat ||
        message.forward_sender_name ||
        message.forward_date
    );
    const rawCaption = message.caption?.trim();
    // Always keep the PDF's real filename when forwarded or when caption is from another bot
    const customCaption =
      rawCaption && shouldUseCaptionAsName(rawCaption, isForwarded)
        ? rawCaption
        : undefined;
    const renamedName = formatRenamedFilename(
      originalName,
      style,
      customCaption,
      this.state.settings.prefix
    );

    try {
      // Fire upload indicator in parallel with getFile for snappier UX
      const [, fileMetaRes] = await Promise.all([
        this.callTelegram('sendChatAction', {
          chat_id: chatId,
          ...(threadId ? { message_thread_id: threadId } : {}),
          action: 'upload_document',
        }).catch(() => {}),
        this.callTelegramWithRetry<TelegramFile>('getFile', () => ({
          file_id: doc.file_id,
        })),
      ]);

      const filePath = fileMetaRes.result?.file_path;
      if (!filePath || !this.token) {
        throw new Error('Could not retrieve file path from Telegram.');
      }

      // Download straight into memory with a single retry on transient failure
      const downloadUrl = `${TELEGRAM_API_ORIGIN}/file/bot${this.token}/${filePath}`;
      let fileBuffer: ArrayBuffer | null = null;
      let lastDownloadErr: unknown;
      for (let attempt = 0; attempt <= 1; attempt++) {
        try {
          const downloadRes = await fetch(downloadUrl, {
            signal: AbortSignal.timeout(45000),
          });
          if (!downloadRes.ok) {
            throw new Error(`Failed downloading PDF from Telegram (${downloadRes.status}).`);
          }
          fileBuffer = await downloadRes.arrayBuffer();
          break;
        } catch (err) {
          lastDownloadErr = err;
          if (attempt === 0) {
            await new Promise((resolve) => setTimeout(resolve, 400));
          }
        }
      }
      if (!fileBuffer) {
        throw lastDownloadErr instanceof Error
          ? lastDownloadErr
          : new Error('Failed downloading file from Telegram.');
      }

      // Handle extensionless, octet-stream, or .bin files (such as @FaydaIdDownloaderbot uv.bin)
      let outputName = renamedName;
      let outputBytes: ArrayBuffer | Uint8Array = fileBuffer;
      let outputMime = 'application/pdf';

      if (inspectBytes && !hasPdfMagicBytes(fileBuffer)) {
        if (isJpegBytes(fileBuffer)) {
          const wrappedPdf = wrapJpegInPdf(fileBuffer);
          if (wrappedPdf) {
            outputBytes = wrappedPdf;
            outputName = renamedName;
            outputMime = 'application/pdf';
          } else {
            outputName = formatRenamedWithExtension(
              originalName,
              style,
              customCaption,
              this.state.settings.prefix,
              '.jpg'
            );
            outputMime = 'image/jpeg';
          }
        } else if (isPngBytes(fileBuffer)) {
          outputName = formatRenamedWithExtension(
            originalName,
            style,
            customCaption,
            this.state.settings.prefix,
            '.png'
          );
          outputMime = 'image/png';
        } else if (isBinLikeFileName(originalName)) {
          // Never reject .bin files from Fayda downloader bots — rename with efayda prefix and preserve original bytes
          outputName = formatRenamedWithExtension(
            originalName,
            style,
            customCaption,
            this.state.settings.prefix,
            '.bin'
          );
          outputMime = doc.mime_type || 'application/octet-stream';
        } else {
          await this.callTelegram('sendMessage', {
            chat_id: chatId,
            ...(threadId ? { message_thread_id: threadId } : {}),
            text: this.state.settings.bilingualReplies
              ? '⚠️ Only PDF files are supported. Please send a .pdf document.\n⚠️ የሚደገፈው የPDF ፋይል ብቻ ነው።'
              : '⚠️ Only PDF files are supported. Please send a .pdf document.',
          }).catch(() => {});
          return;
        }
      }

      const blobPart: BlobPart =
        outputBytes instanceof Uint8Array
          ? Uint8Array.from(outputBytes).buffer
          : outputBytes;
      const outputBlob = new Blob([blobPart], { type: outputMime });

      const captionParts: string[] = [];
      if (this.state.settings.includeReadyCaption) {
        captionParts.push(
          this.state.settings.bilingualReplies
            ? '✅ Your PDF is ready · የእርስዎ PDF ዝግጁ ነው።'
            : '✅ Your PDF is ready.'
        );
      }
      if (this.state.settings.includeBotTagInCaption && this.botInfo?.username) {
        captionParts.push(`@${this.botInfo.username}`);
      }

      const buildForm = (filename: string) => {
        const form = new FormData();
        form.append('chat_id', String(chatId));
        if (threadId) {
          form.append('message_thread_id', String(threadId));
        }
        form.append('disable_content_type_detection', 'true');
        form.append('document', outputBlob, filename);
        if (captionParts.length > 0) {
          form.append('caption', captionParts.join('\n'));
        }
        return form;
      };

      let finalSentName = outputName;
      try {
        await this.callTelegramWithRetry('sendDocument', () => buildForm(outputName), {
          timeoutMs: 90000,
          retries: 2,
        });
      } catch (uploadErr) {
        const coded = uploadErr as Error & { errorCode?: number };
        // If Telegram rejects a rare Unicode/special filename, fall back to a clean ASCII name so the user always gets their file
        if (coded.errorCode === 400) {
          const extMatch = outputName.match(/\.[a-z0-9]+$/i);
          const ext = extMatch ? extMatch[0].toLowerCase() : '.pdf';
          const asciiSafe = outputName
            .normalize('NFKD')
            .replace(/[^\x20-\x7E]/g, '')
            .replace(/\s+/g, '_')
            .replace(/_+/g, '_')
            .replace(/^_+|_+$/g, '');
          const fallbackName =
            asciiSafe && asciiSafe.toLowerCase().endsWith(ext) && asciiSafe.length > ext.length
              ? asciiSafe
              : `${sanitizePrefix(this.state.settings.prefix)}_document${ext}`;
          finalSentName = fallbackName;
          await this.callTelegramWithRetry('sendDocument', () => buildForm(fallbackName), {
            timeoutMs: 90000,
            retries: 1,
          });
        } else {
          throw uploadErr;
        }
      }

      const durationMs = Math.max(1, Date.now() - startedAt);

      this.recordConversion({
        originalName,
        renamedName: finalSentName,
        fileSizeBytes: doc.file_size || fileBuffer.byteLength,
        style,
        source: 'telegram',
        durationMs,
        usedCustomCaption: Boolean(customCaption),
        userLabel: safeUserLabel(message.from),
        userId: userId ? String(userId) : undefined,
      });

      if (this.state.settings.sendSuccessMessage) {
        await this.callTelegram('sendMessage', {
          chat_id: chatId,
          ...(threadId ? { message_thread_id: threadId } : {}),
          text: '✅ PDF sent successfully!',
        }).catch(() => {});
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unexpected error while renaming PDF.';
      this.lastError = msg;
      const isTooBig = /file is too big/i.test(msg);
      const replyText = isTooBig
        ? '⚠️ This PDF is larger than 20 MB. Telegram bots can only download files up to 20 MB.\n⚠️ ይህ PDF ከ 20 MB ይበልጣል፤ Telegram bot እስከ 20 MB ብቻ ይቀበላል።'
        : `❌ Could not process that PDF: ${msg}`;
      await this.callTelegram('sendMessage', {
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: replyText,
      }).catch(() => {});
    }
  }

  recordConversion(params: {
    originalName: string;
    renamedName: string;
    fileSizeBytes: number;
    style: NamingStyle;
    source: 'telegram' | 'web';
    durationMs: number;
    usedCustomCaption: boolean;
    userLabel: string;
    userId?: string;
  }): ConversionRecord {
    const entry: ConversionRecord = {
      id: crypto.randomUUID(),
      originalName: params.originalName.slice(0, 200),
      renamedName: params.renamedName.slice(0, 200),
      fileSizeBytes: Math.max(0, Math.round(params.fileSizeBytes)),
      style: isValidNamingStyle(params.style) ? params.style : 'snake',
      source: params.source,
      durationMs: Math.max(0, Math.round(params.durationMs)),
      usedCustomCaption: Boolean(params.usedCustomCaption),
      userLabel: params.userLabel.slice(0, 80),
      timestamp: new Date().toISOString(),
    };

    this.state.history.unshift(entry);
    if (this.state.history.length > MAX_HISTORY_ITEMS) {
      this.state.history.length = MAX_HISTORY_ITEMS;
    }

    this.state.stats.totalConverted += 1;
    if (params.source === 'telegram') {
      this.state.stats.telegramConverted += 1;
    } else {
      this.state.stats.webConverted += 1;
    }
    this.state.stats.totalBytes += entry.fileSizeBytes;
    this.state.stats.totalDurationMs += entry.durationMs;

    if (params.userId && !this.state.stats.uniqueUserIds.includes(params.userId)) {
      this.state.stats.uniqueUserIds.push(params.userId);
    }

    this.scheduleSave();
    return entry;
  }

  updateSettings(patch: Partial<BotSettings>): BotSettings {
    if (patch.defaultStyle && isValidNamingStyle(patch.defaultStyle)) {
      this.state.settings.defaultStyle = patch.defaultStyle;
    }
    if (typeof patch.prefix === 'string') {
      this.state.settings.prefix = sanitizePrefix(patch.prefix);
    }
    if (typeof patch.sendSuccessMessage === 'boolean') {
      this.state.settings.sendSuccessMessage = patch.sendSuccessMessage;
    }
    if (typeof patch.bilingualReplies === 'boolean') {
      this.state.settings.bilingualReplies = patch.bilingualReplies;
    }
    if (typeof patch.includeReadyCaption === 'boolean') {
      this.state.settings.includeReadyCaption = patch.includeReadyCaption;
    }
    if (typeof patch.includeBotTagInCaption === 'boolean') {
      this.state.settings.includeBotTagInCaption = patch.includeBotTagInCaption;
    }
    this.scheduleSave();
    return { ...this.state.settings };
  }

  clearHistory(): void {
    this.state.history = [];
    this.scheduleSave();
  }

  private computeStats(): BotStats {
    const todayPrefix = new Date().toISOString().slice(0, 10);
    const todayConverted = this.state.history.filter((item) =>
      item.timestamp.startsWith(todayPrefix)
    ).length;

    const avg =
      this.state.stats.totalConverted > 0
        ? Math.round(this.state.stats.totalDurationMs / this.state.stats.totalConverted)
        : 0;

    return {
      totalConverted: this.state.stats.totalConverted,
      telegramConverted: this.state.stats.telegramConverted,
      webConverted: this.state.stats.webConverted,
      totalBytes: this.state.stats.totalBytes,
      averageDurationMs: avg,
      uniqueUsers: this.state.stats.uniqueUserIds.length,
      todayConverted,
    };
  }

  getStatus(): BotStatusResponse {
    const appUrl =
      process.env.APP_URL?.trim() || process.env.RENDER_EXTERNAL_URL?.trim() || '';
    const appUrlConfigured = /^https:\/\//i.test(appUrl) && !appUrl.includes('MY_APP_URL');

    return {
      configured: Boolean(this.token),
      tokenSource: this.tokenSource,
      maskedToken: maskToken(this.token),
      connected: Boolean(this.token && this.botInfo),
      mode: this.mode,
      pollingActive: this.pollingActive,
      webhookUrl: this.webhookUrl,
      lastError: this.lastError,
      lastUpdateAt: this.lastUpdateAt,
      commandsSynced: this.commandsSynced,
      bot: this.botInfo,
      settings: { ...this.state.settings },
      stats: this.computeStats(),
      history: this.state.history.slice(0, 100),
      appUrlConfigured,
    };
  }
}
