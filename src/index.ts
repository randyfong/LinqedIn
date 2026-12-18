import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import Linq from '@linqapp/sdk';

export interface ChatMessage {
  id: string;
  direction: 'outbound' | 'inbound';
  peer: string;
  text: string;
  chatId?: string;
  service?: string;
  timestamp: string;
}

export type InboundMessageHandler = (message: ChatMessage) => void | Promise<void>;

export interface LinqAgentOptions {
  apiKey?: string;
  webhookSecret?: string;
  stateFilePath?: string;
  contactCardFirstName?: string;
  contactCardLastName?: string;
  onMessage?: InboundMessageHandler;
}

export interface SendMessageResult {
  ok: boolean;
  status: number;
  message?: ChatMessage;
  error?: string;
}

interface ChatTrackingState {
  outboundCount: number;
  unansweredOutbound: number;
  lastContactCardSharedAt?: number;
  lastSendAt?: number;
}

const OPT_OUT_EXACT_KEYWORDS = new Set(['STOP', 'UNSUBSCRIBE', 'OPTOUT', 'CANCEL', 'END', 'QUIT']);
const OPT_OUT_OPT_OUT_RE = /^opt[\s-]?out$/i;
const CONVERSATIONAL_STOP_RE =
  /\b(stop messaging me|do not message me|don't message me|leave me alone|remove me|take me off|stop texting me)\b/i;

const DAILY_LINE_LIMIT = 7000;
const ROLLING_24H_NEW_CHATS_LIMIT = 50;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const NEEDS_ATTENTION_COOLDOWN_MS = 10_000;

export function isOptOutMessage(text: string): boolean {
  const trimmed = text.trim();
  if (OPT_OUT_EXACT_KEYWORDS.has(trimmed)) return true;
  if (OPT_OUT_OPT_OUT_RE.test(trimmed)) return true;
  return CONVERSATIONAL_STOP_RE.test(trimmed);
}

export function normalizeE164(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('@')) {
    return trimmed;
  }
  if (trimmed.startsWith('+')) {
    return '+' + trimmed.slice(1).replace(/\D/g, '');
  }
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length === 10) {
    return `+1${digits}`;
  }
  if (digits.length === 11 && digits.startsWith('1')) {
    return `+${digits}`;
  }
  return `+${digits}`;
}

function isError2024(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as Record<string, any>;
  return e.status === 403 || e.code === 2024 || e.error?.code === 2024;
}

function getTodayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Headless Linq messaging agent with compliance, reputation, contact card,
 * volume-limit tracking, and webhook event handling.
 */
export class LinqAgent {
  private readonly client: Linq;
  private readonly apiKey?: string;
  private readonly webhookSecret?: string;
  private readonly stateFilePath: string;
  private readonly contactCardFirstName: string;
  private readonly contactCardLastName: string;
  private onMessageHandler?: InboundMessageHandler;

  private readonly optedOutPeers = new Set<string>();
  private readonly peerChatIds = new Map<string, string>();
  private readonly lineReputations = new Map<string, string>();
  private readonly chatState = new Map<string, ChatTrackingState>();
  private readonly dailyLineCounts = new Map<string, { date: string; count: number }>();
  private readonly rollingNewChats = new Map<string, number[]>();

  constructor(options: LinqAgentOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.LINQ_API_V3_API_KEY;
    this.webhookSecret = options.webhookSecret ?? process.env.LINQ_WEBHOOK_SECRET;
    this.stateFilePath = options.stateFilePath ?? path.join(process.cwd(), 'data', 'linq-state.json');
    this.contactCardFirstName = options.contactCardFirstName ?? process.env.LINQ_CONTACT_CARD_FIRST_NAME ?? 'Linq';
    this.contactCardLastName = options.contactCardLastName ?? process.env.LINQ_CONTACT_CARD_LAST_NAME ?? 'Agent';
    this.onMessageHandler = options.onMessage;
    this.client = new Linq({ apiKey: this.apiKey });

    this.loadState();
  }

  /** Register or replace the inbound message handler. */
  setOnMessage(handler: InboundMessageHandler): void {
    this.onMessageHandler = handler;
  }

  private loadState(): void {
    try {
      if (!fs.existsSync(this.stateFilePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8')) as Record<string, any>;
      for (const p of raw.optedOutPeers ?? []) this.optedOutPeers.add(p);
      for (const [k, v] of Object.entries(raw.peerChatIds ?? {})) this.peerChatIds.set(k, v as string);
      for (const [k, v] of Object.entries(raw.lineReputations ?? {})) this.lineReputations.set(k, v as string);
      for (const [k, v] of Object.entries(raw.chatState ?? {})) this.chatState.set(k, v as ChatTrackingState);
      for (const [k, v] of Object.entries(raw.dailyLineCounts ?? {})) this.dailyLineCounts.set(k, v as any);
      for (const [k, v] of Object.entries(raw.rollingNewChats ?? {})) this.rollingNewChats.set(k, v as number[]);
    } catch {
      // Ignore corrupt or missing state file on startup
    }
  }

  private saveState(): void {
    try {
      fs.mkdirSync(path.dirname(this.stateFilePath), { recursive: true });
      const payload = {
        optedOutPeers: Array.from(this.optedOutPeers),
        peerChatIds: Object.fromEntries(this.peerChatIds),
        lineReputations: Object.fromEntries(this.lineReputations),
        chatState: Object.fromEntries(this.chatState),
        dailyLineCounts: Object.fromEntries(this.dailyLineCounts),
        rollingNewChats: Object.fromEntries(this.rollingNewChats),
      };
      fs.writeFileSync(this.stateFilePath, JSON.stringify(payload, null, 2), 'utf8');
    } catch {
      // Best-effort persistence
    }
  }

  private recordLineVolume(lineKey: string, isNewChat: boolean): { allowed: boolean; reason?: string } {
    const today = getTodayKey();
    const entry = this.dailyLineCounts.get(lineKey);
    const currentCount = entry && entry.date === today ? entry.count : 0;
    if (currentCount >= DAILY_LINE_LIMIT) {
      return { allowed: false, reason: `Daily line volume limit (${DAILY_LINE_LIMIT}) reached.` };
    }

    if (isNewChat) {
      const cutoff = Date.now() - ONE_DAY_MS;
      const timestamps = (this.rollingNewChats.get(lineKey) ?? []).filter((t) => t > cutoff);
      if (timestamps.length >= ROLLING_24H_NEW_CHATS_LIMIT) {
        return {
          allowed: false,
          reason: `Rolling 24h new conversation limit (${ROLLING_24H_NEW_CHATS_LIMIT}) reached.`,
        };
      }
      timestamps.push(Date.now());
      this.rollingNewChats.set(lineKey, timestamps);
    }

    this.dailyLineCounts.set(lineKey, { date: today, count: currentCount + 1 });
    return { allowed: true };
  }

  /** Best-effort one-time contact card setup for all configured phone numbers. */
  async ensureContactCards(): Promise<void> {
    if (!this.apiKey) return;
    try {
      const phonesRes = (await this.client.phoneNumbers.list()) as {
        phone_numbers?: Array<{ phone_number?: string }>;
      };
      for (const p of phonesRes?.phone_numbers ?? []) {
        if (!p.phone_number) continue;
        try {
          await this.client.contactCard.retrieve({ phone_number: p.phone_number } as any);
        } catch {
          await this.client.contactCard.create({
            phone_number: p.phone_number,
            first_name: this.contactCardFirstName,
            last_name: this.contactCardLastName,
          } as any);
        }
      }
    } catch {
      // Best-effort one-time contact card setup
    }
  }

  /**
   * Process an incoming Linq webhook payload (verifying signature if `webhookSecret` is set).
   * Returns the parsed inbound `ChatMessage` if a text message was received.
   */
  async handleWebhook(rawBody: string, headers: Record<string, string> = {}): Promise<ChatMessage | null> {
    let event: Record<string, any>;

    if (this.webhookSecret) {
      event = this.client.webhooks.unwrap(rawBody, {
        headers,
        key: this.webhookSecret,
      }) as Record<string, any>;
    } else {
      event = JSON.parse(rawBody) as Record<string, any>;
    }

    const eventType = event.event_type ?? event.type;
    if (eventType === 'phone_number.status_updated') {
      const data = event.data ?? event;
      const lineKey = data.phone_number ?? data.phone_number_id ?? 'default';
      const nextState = data.new_state ?? data.new_reputation;
      if (typeof nextState === 'string') {
        this.lineReputations.set(lineKey, nextState);
        this.saveState();
      }
      return null;
    }

    if (eventType === 'message.received' || event.data?.message || event.data?.parts) {
      const data = event.data ?? event;
      if (
        data.direction === 'outbound' ||
        data.sender_handle?.is_me === true ||
        data.from_handle?.is_me === true ||
        data.message?.is_me === true
      ) {
        return null;
      }
      const parts: Array<{ type?: string; value?: string }> = data.message?.parts ?? data.parts ?? [];
      const text = parts
        .filter((p) => p.type === 'text' && typeof p.value === 'string')
        .map((p) => p.value)
        .join('\n')
        .trim();

      if (!text) return null;

      const rawPeer =
        data.sender_handle?.handle ||
        data.from_handle?.handle ||
        data.message?.from_handle?.handle ||
        (typeof data.sender_handle === 'string' ? data.sender_handle : '') ||
        (typeof data.from_handle === 'string' ? data.from_handle : '') ||
        data.from ||
        data.sender ||
        data.chat?.peer ||
        'Unknown';
      const normalized = rawPeer !== 'Unknown' ? normalizeE164(rawPeer) : rawPeer;
      const peer = normalized === '+' ? 'Unknown' : normalized;
      const chatId = data.chat_id ?? data.chat?.id;
      if (chatId && peer !== 'Unknown') {
        this.peerChatIds.set(peer, chatId);
      }

      if (isOptOutMessage(text)) {
        this.optedOutPeers.add(peer);
      } else {
        this.optedOutPeers.delete(peer);
        if (chatId) {
          const state = this.chatState.get(chatId) ?? { outboundCount: 0, unansweredOutbound: 0 };
          state.unansweredOutbound = 0;
          this.chatState.set(chatId, state);
        }
      }
      this.saveState();

      const inbound: ChatMessage = {
        id: data.message?.id ?? data.id ?? `in-${Date.now()}`,
        direction: 'inbound',
        peer,
        text,
        chatId,
        service: data.service ?? data.sender_handle?.service ?? data.from_handle?.service,
        timestamp: data.created_at ?? new Date().toISOString(),
      };

      if (!isOptOutMessage(text) && this.onMessageHandler) {
        await this.onMessageHandler(inbound);
      }

      return inbound;
    }

    return null;
  }

  /**
   * Send an outbound message to `to` (normalized to E.164), enforcing opt-out,
   * unanswered-outbound, line-reputation, and volume-limit guards.
   */
  async uploadAttachment(filePath: string, contentType: string): Promise<string> {
    const buf = fs.readFileSync(filePath);
    const res = (await this.client.attachments.create({
      filename: path.basename(filePath),
      content_type: contentType as any,
      size_bytes: buf.length,
    })) as {
      attachment_id: string;
      upload_url: string;
      required_headers?: Record<string, string>;
    };

    const uploadRes = await fetch(res.upload_url, {
      method: 'PUT',
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(buf.length),
        ...(res.required_headers ?? {}),
      },
      body: buf,
    });

    if (!uploadRes.ok) {
      throw new Error(`Attachment upload failed: ${uploadRes.status} ${uploadRes.statusText}`);
    }
    return res.attachment_id;
  }

  async sendMessage(to: string, text: string, parts?: any[]): Promise<SendMessageResult> {
    if (!to || !text || !text.trim()) {
      return { ok: false, status: 400, error: 'Both "to" and "text" are required.' };
    }

    const normalizedTo = normalizeE164(to);

    if (this.optedOutPeers.has(normalizedTo)) {
      return { ok: false, status: 403, error: 'Recipient has opted out. Outbound messaging is blocked.' };
    }

    const existingChatId = this.peerChatIds.get(normalizedTo);
    if (existingChatId) {
      try {
        const chat = (await this.client.chats.retrieve(existingChatId)) as Record<string, any>;
        if (chat?.health_status === 'OPTED_OUT') {
          this.optedOutPeers.add(normalizedTo);
          this.saveState();
          return { ok: false, status: 403, error: 'Chat health_status is OPTED_OUT.' };
        }
      } catch {
        // Proceed if chat lookup fails transiently; 2024 is still enforced on send
      }

      const state = this.chatState.get(existingChatId);
      if (state && state.unansweredOutbound >= 3) {
        return {
          ok: false,
          status: 429,
          error: 'Recipient has not replied to recent messages. Pausing outbound until they reply.',
        };
      }
    }

    try {
      const phonesRes = (await this.client.phoneNumbers.list()) as {
        phone_numbers?: Array<{ id?: string; phone_number?: string; reputation?: { state?: string } }>;
      };
      const phones = phonesRes?.phone_numbers ?? [];
      for (const p of phones) {
        const key = p.phone_number ?? p.id;
        if (key && p.reputation?.state) {
          this.lineReputations.set(key, p.reputation.state);
        }
      }
      const states = Array.from(this.lineReputations.values());
      if (states.length > 0 && states.every((s) => s === 'DELIVERY_LIMITED')) {
        return { ok: false, status: 503, error: 'All phone lines are DELIVERY_LIMITED. Sending paused.' };
      }
      const hasHealthyOrWatch = states.some((s) => s === 'HEALTHY' || s === 'WATCH');
      if (!hasHealthyOrWatch && states.includes('NEEDS_ATTENTION') && existingChatId) {
        const lastSendAt = this.chatState.get(existingChatId)?.lastSendAt ?? 0;
        if (Date.now() - lastSendAt < NEEDS_ATTENTION_COOLDOWN_MS) {
          return { ok: false, status: 429, error: 'Line is NEEDS_ATTENTION; throttling outbound cadence.' };
        }
      }
    } catch {
      // If phoneNumbers.list() fails, allow send to proceed with Linq automatic selection
    }

    const volumeCheck = this.recordLineVolume('pool', !existingChatId);
    if (!volumeCheck.allowed) {
      return { ok: false, status: 429, error: volumeCheck.reason };
    }

    try {
      const messageText = text.trim();
      const sent = await this.client.messages.create({
        to: [normalizedTo],
        message: { parts: parts ?? [{ type: 'text', value: messageText }] },
      });

      this.peerChatIds.set(normalizedTo, sent.chat_id);
      const state = this.chatState.get(sent.chat_id) ?? { outboundCount: 0, unansweredOutbound: 0 };
      state.outboundCount += 1;
      state.unansweredOutbound += 1;
      state.lastSendAt = Date.now();

      if (
        state.outboundCount >= 1 &&
        (!state.lastContactCardSharedAt || Date.now() - state.lastContactCardSharedAt >= ONE_DAY_MS)
      ) {
        this.client.chats
          .shareContactCard(sent.chat_id)
          .then(() => {
            state.lastContactCardSharedAt = Date.now();
            this.saveState();
          })
          .catch(() => {
            // Best-effort contact card share
          });
      }
      this.chatState.set(sent.chat_id, state);
      this.saveState();

      const outbound: ChatMessage = {
        id: sent.message.id,
        direction: 'outbound',
        peer: normalizedTo,
        text: messageText,
        chatId: sent.chat_id,
        timestamp: new Date().toISOString(),
      };

      return { ok: true, status: 200, message: outbound };
    } catch (err: unknown) {
      if (isError2024(err)) {
        this.optedOutPeers.add(normalizedTo);
        this.saveState();
        return { ok: false, status: 403, error: 'Recipient opted out (Linq 2024). Outbound blocked.' };
      }
      const message = err instanceof Error ? err.message : 'Failed to send message';
      return { ok: false, status: 500, error: message };
    }
  }
}
