export type CopyDirection = "up" | "down";
export type CopyLayout = "discord" | "cozy" | "compact";

export interface Settings {
    defaultMessageCount: number;
    includeTimestamps: boolean;
    includeReplies: boolean;
    includeAttachments: boolean;
    layout: CopyLayout;
}

interface User {
    id: string;
    username?: string;
    globalName?: string | null;
    global_name?: string | null;
}

interface MessageReference {
    message_id?: string;
    messageId?: string;
    channel_id?: string;
    channelId?: string;
}

interface ReferencedMessage {
    state: number;
    message?: Message;
}

export interface Message {
    id: string;
    channel_id?: string;
    channelId?: string;
    guild_id?: string;
    guildId?: string;
    type?: number;
    content?: string;
    timestamp?: Date | string | number;
    author?: User;
    mentions?: Array<User | string>;
    mention_channels?: Array<{ id: string; name: string }>;
    attachments?: Array<{ url?: string; proxy_url?: string; proxyURL?: string }>;
    message_reference?: MessageReference | null;
    messageReference?: MessageReference | null;
    referenced_message?: Message | null;
    referencedMessage?: Message | ReferencedMessage | null;
}

export interface ConversationContext {
    getUser(id: string): User | undefined;
    getChannel(id: string): { name?: string; guild_id?: string; guildId?: string } | undefined;
    getNickname(guildId: string, userId: string): string | undefined;
    getRoleName(guildId: string, id: string): string | undefined;
    getReferencedMessage(channelId: string, id: string): ReferencedMessage | undefined;
    getMessage(channelId: string, id: string): Message | undefined;
}

export const DEFAULT_MESSAGE_COUNT = 100;
export const MAX_MESSAGES = 2000;
const FETCH_BATCH_SIZE = 100;
const REPLY_MESSAGE_TYPE = 19;
const DELETED_REFERENCE = 2;

export function clampCount(value: unknown, fallback = DEFAULT_MESSAGE_COUNT): number {
    if (typeof value !== "number" && typeof value !== "string") return fallback;
    if (typeof value === "string" && !value.trim()) return fallback;

    const count = Number(value);
    return Number.isFinite(count) ? Math.max(1, Math.min(MAX_MESSAGES, Math.round(count))) : fallback;
}

export function normalizeSettings(raw: Partial<Settings> = {}): Settings {
    return {
        defaultMessageCount: clampCount(raw.defaultMessageCount),
        includeTimestamps: raw.includeTimestamps !== false,
        includeReplies: raw.includeReplies !== false,
        includeAttachments: raw.includeAttachments !== false,
        layout: raw.layout === "cozy" || raw.layout === "compact" ? raw.layout : "discord",
    };
}

export function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^\d{1,20}$/.test(value);
}

function compareSnowflakes(a: string, b: string): number {
    if (a.length !== b.length) return a.length - b.length;
    return a < b ? -1 : a > b ? 1 : 0;
}

function messageTimestamp(message: Message): number {
    const timestamp = message.timestamp;
    const parsed = typeof timestamp === "string" ? Date.parse(timestamp) : Number(timestamp ?? NaN);
    if (Number.isFinite(parsed)) return parsed;
    return Math.floor(Number(message.id) / 4194304) + 1420070400000;
}

function formatTime(timestamp: number): string {
    return new Date(timestamp).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function getName(user?: User): string | undefined {
    return user?.globalName ?? user?.global_name ?? user?.username;
}

function getGuildId(message: Message, channelId: string, context: ConversationContext) {
    const channel = context.getChannel(channelId);
    return channel?.guild_id ?? channel?.guildId ?? message.guild_id ?? message.guildId;
}

function authorName(message: Message, channelId: string, context: ConversationContext) {
    const author = message.author;
    if (!author) return "Unknown";

    const guildId = getGuildId(message, channelId, context);
    const nickname = guildId ? context.getNickname(guildId, author.id) : undefined;
    const cached = context.getUser(author.id);
    return nickname ?? cached?.globalName ?? cached?.global_name
        ?? getName(author) ?? cached?.username ?? "Unknown";
}

function formatBody(message: Message, channelId: string, settings: Settings, context: ConversationContext) {
    const guildId = getGuildId(message, channelId, context);
    const content = (message.content ?? "")
        .replace(/<@!?(\d+)>/g, (_, id) => {
            const mention = message.mentions?.find((user): user is User => typeof user === "object" && user?.id === id);
            const user = context.getUser(id);
            return `@${user?.globalName ?? user?.global_name ?? getName(mention) ?? user?.username ?? id}`;
        })
        .replace(/<#(\d+)>/g, (_, id) => {
            const mention = message.mention_channels?.find(channel => channel.id === id);
            return `#${context.getChannel(id)?.name ?? mention?.name ?? id}`;
        })
        .replace(/<@&(\d+)>/g, (_, id) => `@${(guildId && context.getRoleName(guildId, id)) || id}`)
        .replace(/<a?:([^:]+):\d+>/g, ":$1:")
        .trim();

    const parts = content ? [content] : [];
    if (settings.includeAttachments) {
        for (const attachment of message.attachments ?? []) {
            const url = attachment.url || attachment.proxy_url || attachment.proxyURL;
            if (url) parts.push(`[Attachment: ${url}]`);
        }
    }

    return parts.join("\n");
}

function formatReply(
    message: Message,
    channelId: string,
    messagesById: Map<string, Message>,
    settings: Settings,
    context: ConversationContext,
) {
    if (!settings.includeReplies || message.type !== REPLY_MESSAGE_TYPE) return "";

    const reference = message.message_reference ?? message.messageReference;
    const id = reference?.message_id ?? reference?.messageId;
    const referenceChannel = reference?.channel_id ?? reference?.channelId ?? channelId;
    const mobileReference = message.referencedMessage;
    const embedded = message.referenced_message
        ?? (mobileReference && ("id" in mobileReference ? mobileReference : mobileReference.message));

    // A null in the REST payload explicitly indicates deletion. Mobile records can omit the embedded reply.
    if (!embedded && message.referenced_message === null) return "↳ Replying to [deleted message]";

    const cached = id ? context.getReferencedMessage(referenceChannel, id) : undefined;
    const target = embedded
        ?? (id && referenceChannel === channelId ? messagesById.get(id) : undefined)
        ?? cached?.message
        ?? (id ? context.getMessage(referenceChannel, id) : undefined);

    if (!target) {
        const mobileState = mobileReference && "state" in mobileReference ? mobileReference.state : undefined;
        const status = cached?.state === DELETED_REFERENCE || mobileState === DELETED_REFERENCE
            ? "deleted message"
            : "message unavailable";
        return `↳ Replying to [${status}${id ? `: ${id}` : ""}]`;
    }

    const timestamp = settings.includeTimestamps ? ` — ${formatTime(messageTimestamp(target))}` : "";
    const body = formatBody(target, referenceChannel, settings, context) || "[No text content]";
    const quote = body.split(/\r\n?|\n/).map(line => `> ${line}`).join("\n");
    // Together with the transcript's line separator, this blank line ends the Markdown quote.
    return `↳ Replying to ${authorName(target, referenceChannel, context)}${timestamp}:\n${quote}\n`;
}

export function formatConversation(
    messages: Message[],
    channelId: string,
    settings: Settings,
    compact: boolean,
    context: ConversationContext,
): string {
    const messagesById = new Map(messages.map(message => [message.id, message]));
    const lines: string[] = [];
    let previousAuthorId: string | undefined;
    let previousMinute = -1;
    let previousWasReply = false;

    for (const message of messages) {
        const timestamp = messageTimestamp(message);
        const minute = Math.floor(timestamp / 60000);
        const time = settings.includeTimestamps ? formatTime(timestamp) : "";
        const body = formatBody(message, channelId, settings, context);
        const reply = formatReply(message, channelId, messagesById, settings, context);
        const authorId = message.author?.id;

        if (compact) {
            const author = authorName(message, channelId, context);
            const header = `${time ? `[${time}]` : ""}${author}:`;
            if (reply || !body) lines.push(header);
            else lines.push(`${header} ${body}`);
        } else if (!authorId || previousAuthorId !== authorId || previousMinute !== minute || reply || previousWasReply) {
            const author = authorName(message, channelId, context);
            lines.push(time ? `${author} — ${time}` : author);
        }

        if (reply) lines.push(reply);
        if (body && (!compact || reply)) lines.push(body);
        previousAuthorId = authorId;
        previousMinute = minute;
        previousWasReply = Boolean(reply);
    }

    return lines.join("\n").trimEnd();
}

type MessageQuery = { limit: number; before?: string; after?: string };

export async function collectMessages(
    fetchPage: (query: MessageQuery) => Promise<Message[]>,
    count: number,
    anchor?: { message: Message; direction: CopyDirection },
): Promise<Message[]> {
    const messages = new Map<string, Message>();
    const newer = anchor?.direction === "down";
    let cursor = anchor?.message.id;
    if (anchor) messages.set(anchor.message.id, anchor.message);

    while (messages.size < count) {
        const limit = Math.min(FETCH_BATCH_SIZE, count - messages.size);
        const query: MessageQuery = { limit };
        if (cursor) query[newer ? "after" : "before"] = cursor;

        const page = await fetchPage(query);
        const batch = page.filter(message => {
            if (!isSnowflake(message?.id) || messages.has(message.id)) return false;
            if (!cursor) return true;
            const order = compareSnowflakes(message.id, cursor);
            return newer ? order > 0 : order < 0;
        });
        batch.sort((a, b) => newer ? compareSnowflakes(a.id, b.id) : compareSnowflakes(b.id, a.id));

        for (const message of batch) {
            messages.set(message.id, message);
            cursor = message.id;
            if (messages.size === count) break;
        }

        if (!batch.length || page.length < limit) break;
    }

    return [...messages.values()].sort((a, b) => compareSnowflakes(a.id, b.id));
}
