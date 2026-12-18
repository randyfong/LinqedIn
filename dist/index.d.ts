import 'dotenv/config';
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
export declare function isOptOutMessage(text: string): boolean;
export declare function normalizeE164(raw: string): string;
/**
 * Headless Linq messaging agent with compliance, reputation, contact card,
 * volume-limit tracking, and webhook event handling.
 */
export declare class LinqAgent {
    private readonly client;
    private readonly apiKey?;
    private readonly webhookSecret?;
    private readonly stateFilePath;
    private readonly contactCardFirstName;
    private readonly contactCardLastName;
    private onMessageHandler?;
    private readonly optedOutPeers;
    private readonly peerChatIds;
    private readonly lineReputations;
    private readonly chatState;
    private readonly dailyLineCounts;
    private readonly rollingNewChats;
    constructor(options?: LinqAgentOptions);
    /** Register or replace the inbound message handler. */
    setOnMessage(handler: InboundMessageHandler): void;
    private loadState;
    private saveState;
    private recordLineVolume;
    /** Best-effort one-time contact card setup for all configured phone numbers. */
    ensureContactCards(): Promise<void>;
    /**
     * Process an incoming Linq webhook payload (verifying signature if `webhookSecret` is set).
     * Returns the parsed inbound `ChatMessage` if a text message was received.
     */
    handleWebhook(rawBody: string, headers?: Record<string, string>): Promise<ChatMessage | null>;
    /**
     * Send an outbound message to `to` (normalized to E.164), enforcing opt-out,
     * unanswered-outbound, line-reputation, and volume-limit guards.
     */
    uploadAttachment(filePath: string, contentType: string): Promise<string>;
    sendMessage(to: string, text: string, parts?: any[]): Promise<SendMessageResult>;
}
