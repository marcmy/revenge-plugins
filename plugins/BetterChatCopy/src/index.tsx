import { findByProps, findByStoreName } from "@vendetta/metro";
import { clipboard, React, ReactNative, stylesheet } from "@vendetta/metro/common";
import { before } from "@vendetta/patcher";
import { storage } from "@vendetta/plugin";
import { semanticColors } from "@vendetta/ui";
import { showConfirmationAlert } from "@vendetta/ui/alerts";
import { getAssetIDByName } from "@vendetta/ui/assets";
import { ErrorBoundary, Forms } from "@vendetta/ui/components";
import { showToast } from "@vendetta/ui/toasts";

import {
    clampCount,
    collectMessages,
    DEFAULT_MESSAGE_COUNT,
    formatConversation,
    isSnowflake,
    MAX_MESSAGES,
    normalizeSettings,
    type ConversationContext,
    type CopyDirection,
    type CopyLayout,
    type Message,
    type Settings,
} from "./conversation";

const SHEET_NAME = "MessageLongPressActionSheet";
const ActionSheet = findByProps("openLazy", "hideActionSheet");
const ChannelStore = findByStoreName("ChannelStore") ?? findByProps("getChannel", "getDMFromUserId");
const UserStore = findByStoreName("UserStore") ?? findByProps("getUser", "getCurrentUser");
const GuildMemberStore = findByStoreName("GuildMemberStore") ?? findByProps("getMember", "getNick");
const GuildRoleStore = findByStoreName("GuildRoleStore") ?? findByProps("getRole", "getRoles");
const MessageStore = findByStoreName("MessageStore") ?? findByProps("getMessage", "getMessages");
const ReferencedMessageStore = findByStoreName("ReferencedMessageStore");
const { ActionSheetRow } = findByProps("ActionSheetRow") ?? {};

const context: ConversationContext = {
    getUser: id => UserStore?.getUser?.(id),
    getChannel: id => ChannelStore?.getChannel?.(id),
    getNickname: (guildId, id) => GuildMemberStore?.getMember?.(guildId, id)?.nick,
    getRoleName: (guildId, id) => GuildRoleStore?.getRole?.(guildId, id)?.name
        ?? GuildRoleStore?.getRoles?.(guildId)?.[id]?.name,
    getReferencedMessage: (channelId, id) => ReferencedMessageStore?.getMessage?.(channelId, id)
        ?? ReferencedMessageStore?.getMessageByReference?.({ channel_id: channelId, message_id: id }),
    getMessage: (channelId, id) => MessageStore?.getMessage?.(channelId, id),
};

const colors = semanticColors ?? {};
const styles = stylesheet.createThemedStyleSheet({
    body: { width: "100%", gap: 10 },
    fields: { gap: 10 },
    choices: { flexDirection: "row", gap: 8 },
    choice: { flex: 1, justifyContent: "center", padding: 10, minHeight: 44, borderWidth: 1, borderRadius: 8, borderColor: colors.BORDER_SUBTLE ?? "#777" },
    selected: { borderColor: colors.TEXT_LINK ?? "#5865f2", backgroundColor: colors.BACKGROUND_MODIFIER_SELECTED ?? "#5865f233" },
    label: { color: colors.TEXT_NORMAL ?? "#dbdee1", fontWeight: "600" },
    optionText: { color: colors.TEXT_NORMAL ?? "#dbdee1", textAlign: "center" },
    muted: { color: colors.TEXT_MUTED ?? colors.TEXT_LOW_CONTRAST ?? "#949ba4" },
    error: { color: colors.TEXT_DANGER ?? "#f23f42" },
    input: {
        color: colors.TEXT_NORMAL ?? "#dbdee1",
        backgroundColor: colors.INPUT_BACKGROUND ?? colors.BACKGROUND_SECONDARY ?? "#24262a",
        borderRadius: 8,
        minHeight: 44,
        paddingHorizontal: 12,
        paddingVertical: 8,
    },
    transcript: { textAlignVertical: "top", fontFamily: ReactNative.Platform.OS === "ios" ? "Menlo" : "monospace" },
    settingsFields: { marginHorizontal: 16, marginTop: 8, marginBottom: 12 },
});

let stopPatch: (() => void) | undefined;
let pluginSession = 0;
let quickRequest = 0;

function readSettings() {
    return normalizeSettings(storage.settings ?? {});
}

function updateSettings(patch: Partial<Settings>) {
    const next = normalizeSettings({ ...readSettings(), ...patch });
    storage.settings = next;
    return next;
}

function usesCompactLayout(layout: CopyLayout) {
    if (layout !== "discord") return layout === "compact";

    const userSettings = findByProps("MessageDisplayCompact");
    return userSettings?.MessageDisplayCompact?.getSetting?.() === true;
}

async function loadTranscript(
    channelId: string,
    count: number,
    settings: Settings,
    isCurrent: () => boolean,
    anchor?: { message: Message; direction: CopyDirection },
) {
    let rest: ReturnType<typeof findByProps>;
    const messages = await collectMessages(async query => {
        if (!isCurrent()) return [];
        rest ??= findByProps("getAPIBaseURL", "get") ?? findByProps("get", "post", "del", "patch");
        if (typeof rest?.get !== "function") throw new Error("Discord message history is unavailable");

        const response = await rest.get({ url: `/channels/${channelId}/messages`, query, retries: 2 });
        if (response?.ok === false || !Array.isArray(response?.body)) {
            throw new Error("Discord returned an invalid message history response");
        }
        return response.body;
    }, count, anchor);

    return {
        count: messages.length,
        text: isCurrent() ? formatConversation(messages, channelId, settings, usesCompactLayout(settings.layout), context) : "",
    };
}

async function copyText(text: string) {
    try {
        if (typeof clipboard?.setString !== "function") throw new Error("Clipboard is unavailable");
        await clipboard.setString(text);
        showToast("Copied conversation text");
    } catch (error) {
        console.error("[BetterChatCopy] clipboard failed", error);
        showToast("BetterChatCopy: couldn't copy to clipboard");
    }
}

function Choices<T extends string>({
    options, value, onChange, disabled,
}: {
    options: ReadonlyArray<{ value: T; label: string }>;
    value: T;
    onChange: (value: T) => void;
    disabled?: boolean;
}) {
    return (
        <ReactNative.View style={styles.choices}>
            {options.map(option => (
                <ReactNative.Pressable
                    key={option.value}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: value === option.value, disabled: Boolean(disabled) }}
                    disabled={disabled}
                    onPress={() => onChange(option.value)}
                    style={[styles.choice, value === option.value && styles.selected]}
                >
                    <ReactNative.Text style={styles.optionText}>{option.label}</ReactNative.Text>
                </ReactNative.Pressable>
            ))}
        </ReactNative.View>
    );
}

const directions = [
    { value: "up", label: "Up" },
    { value: "down", label: "Down" },
] as const;

const layouts = [
    { value: "discord", label: "Discord" },
    { value: "cozy", label: "Cozy" },
    { value: "compact", label: "Compact" },
] as const;

function CopyWindow({ message, channelId }: { message: Message; channelId: string }) {
    const [count, setCount] = React.useState(() => String(readSettings().defaultMessageCount));
    const [direction, setDirection] = React.useState<CopyDirection>("up");
    const [text, setText] = React.useState("");
    const [loading, setLoading] = React.useState(false);
    const [status, setStatus] = React.useState("");
    const [failed, setFailed] = React.useState(false);
    const pending = React.useRef(false);
    const mounted = React.useRef(true);
    const session = React.useRef(pluginSession).current;
    const { height } = ReactNative.useWindowDimensions();

    React.useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);

    async function load() {
        if (pending.current) return;
        const settings = readSettings();
        const wanted = clampCount(count, settings.defaultMessageCount);
        const isCurrent = () => mounted.current && session === pluginSession;
        if (!isCurrent()) return;

        pending.current = true;
        ReactNative.Keyboard.dismiss();
        setCount(String(wanted));
        setLoading(true);
        setStatus("");
        setFailed(false);
        try {
            const result = await loadTranscript(channelId, wanted, settings, isCurrent, { message, direction });
            if (!isCurrent()) return;
            setText(result.text);
            const label = result.count === 1 ? "message" : "messages";
            setStatus(`${result.count} ${label} loaded`);
        } catch (error) {
            if (!isCurrent()) return;
            console.error("[BetterChatCopy] fetch failed", error);
            setStatus("Couldn't load messages. Try again.");
            setFailed(true);
        } finally {
            pending.current = false;
            if (isCurrent()) setLoading(false);
        }
    }

    return (
        <ReactNative.View style={styles.body}>
            <ReactNative.ScrollView
                contentContainerStyle={styles.fields}
                style={{ maxHeight: Math.floor(height * 0.55) }}
                keyboardShouldPersistTaps="handled"
            >
                <ReactNative.Text style={styles.label}>Message count (1–{MAX_MESSAGES})</ReactNative.Text>
                <ReactNative.TextInput
                    accessibilityLabel="Message count"
                    value={count}
                    onChangeText={setCount}
                    keyboardType="number-pad"
                    editable={!loading}
                    style={styles.input}
                />
                <ReactNative.Text style={styles.label}>Direction from selected message</ReactNative.Text>
                <Choices<CopyDirection> options={directions} value={direction} onChange={setDirection} disabled={loading} />
                <ReactNative.Button title={loading ? "Loading…" : "Load messages"} onPress={load} disabled={loading} />
                {status ? (
                    <ReactNative.Text accessibilityLiveRegion="polite" style={failed ? styles.error : styles.muted}>
                        {status}
                    </ReactNative.Text>
                ) : null}
                <ReactNative.Text style={styles.label}>Transcript</ReactNative.Text>
                <ReactNative.TextInput
                    accessibilityLabel="Transcript"
                    value={text}
                    onChangeText={setText}
                    multiline
                    editable={!loading}
                    placeholder="Load messages to preview and edit."
                    placeholderTextColor={styles.muted.color}
                    style={[styles.input, styles.transcript, { height: Math.max(120, Math.floor(height * 0.3)) }]}
                />
            </ReactNative.ScrollView>
            <ReactNative.Button
                title="Copy All"
                onPress={() => void copyText(text)}
                disabled={loading || !text.trim()}
            />
        </ReactNative.View>
    );
}

function openCopyWindow(message: Message, channelId: string) {
    showConfirmationAlert({
        title: "Copy Nearby Messages",
        content: React.createElement(ErrorBoundary, { children: React.createElement(CopyWindow, { message, channelId }) }),
        confirmText: "Close",
        onConfirm: () => {},
    });
}

async function quickCopy(channelId: string, anchor?: { message: Message; direction: CopyDirection }) {
    const settings = readSettings();
    const session = pluginSession;
    const request = ++quickRequest;
    const isCurrent = () => session === pluginSession && request === quickRequest;
    showToast("Loading messages…");

    try {
        const result = await loadTranscript(channelId, settings.defaultMessageCount, settings, isCurrent, anchor);
        if (!isCurrent()) return;
        if (result.text) await copyText(result.text);
        else showToast("No messages available to copy");
    } catch (error) {
        if (!isCurrent()) return;
        console.error("[BetterChatCopy] quick copy failed", error);
        showToast("BetterChatCopy: couldn't load messages");
    }
}

function createRows(message: Message, channelId: string) {
    const count = readSettings().defaultMessageCount;
    const entries = [
        { id: "preview", label: "Copy Nearby Messages…", action: () => openCopyWindow(message, channelId) },
        { id: "up", label: `Copy Up ${count}`, action: () => void quickCopy(channelId, { message, direction: "up" }) },
        { id: "down", label: `Copy Down ${count}`, action: () => void quickCopy(channelId, { message, direction: "down" }) },
        { id: "latest", label: `Copy Latest ${count} in Channel`, action: () => void quickCopy(channelId) },
    ];
    const CopyIcon = findByProps("CopyIcon")?.CopyIcon;
    const asset = getAssetIDByName("ic_copy_24px") || getAssetIDByName("Copy");

    return entries.map(({ id, label, action }) => {
        const key = `better-chat-copy-${id}`;
        const onPress = () => {
            ActionSheet.hideActionSheet?.(SHEET_NAME);
            action();
        };

        if (ActionSheetRow) {
            const Icon = ActionSheetRow.Icon;
            const icon = Icon && (CopyIcon ? <Icon IconComponent={CopyIcon} /> : asset ? <Icon source={asset} /> : undefined);
            return <ActionSheetRow key={key} label={label} icon={icon} onPress={onPress} />;
        }

        const leading = asset ? <Forms.FormRow.Icon source={asset} /> : undefined;
        return <Forms.FormRow key={key} label={label} leading={leading} onPress={onPress} />;
    });
}

type ReactNode = Parameters<typeof React.Children.toArray>[0];
type ReactElement<Props = any> = ReturnType<typeof React.cloneElement<Props>>;
type SheetProps = { children?: ReactNode; label?: unknown; onPress?: unknown };

function isElement(node: ReactNode): node is ReactElement<SheetProps> {
    return React.isValidElement(node);
}

function appendRows(tree: ReactNode, rows: ReactElement[]): ReactNode {
    let inserted = false;
    const Group = ActionSheetRow?.Group;

    function visit(node: ReactNode): ReactNode {
        if (inserted) return node;
        if (Array.isArray(node)) {
            if (Group && node.some(child => isElement(child) && child.type === Group)) {
                inserted = true;
                return [...node, <Group key="better-chat-copy" hasIcons>{rows}</Group>];
            }
            if (node.some(child => isElement(child) && (
                (ActionSheetRow && child.type === ActionSheetRow) ||
                (typeof child.props.label === "string" && typeof child.props.onPress === "function")
            ))) {
                inserted = true;
                return [...node, ...rows];
            }
            const children = node.map(visit);
            return inserted ? children : node;
        }
        if (!isElement(node)) return node;

        const children = visit(node.props.children);
        return inserted ? React.cloneElement(node, { children }) : node;
    }

    return visit(tree);
}

function patchMessageActionSheet(session: number) {
    if (typeof ActionSheet?.openLazy !== "function") return;

    return before("openLazy", ActionSheet, args => {
        const [sheet, name, props] = args;
        const message: Message | undefined = props?.message;
        const channelId = message?.channel_id ?? message?.channelId ?? props?.channel?.id;
        if (name !== SHEET_NAME || typeof sheet?.then !== "function" || !message || !isSnowflake(message.id) || !isSnowflake(channelId)) return;

        // Wrap this particular sheet instead of patching the shared component export for every message.
        args[0] = sheet.then((module: { default: (props: unknown) => ReactNode }) => {
            const Original = module?.default;
            if (session !== pluginSession || typeof Original !== "function") return module;
            return {
                ...module,
                default: function BetterChatCopySheet(sheetProps: unknown) {
                    const tree = Original(sheetProps);
                    if (session !== pluginSession) return tree;
                    try {
                        return appendRows(tree, createRows(message, channelId));
                    } catch (error) {
                        console.error("[BetterChatCopy] action sheet render failed", error);
                        return tree;
                    }
                },
            };
        });
    });
}

function SettingsScreen() {
    const [settings, setSettings] = React.useState(readSettings);
    const [count, setCount] = React.useState(String(settings.defaultMessageCount));

    const update = (patch: Partial<Settings>) => setSettings(updateSettings(patch));

    return (
        <ReactNative.ScrollView keyboardShouldPersistTaps="handled">
            <Forms.FormSection title="BetterChatCopy">
                <ReactNative.View style={[styles.fields, styles.settingsFields]}>
                    <ReactNative.Text style={styles.label}>Default message count (1–{MAX_MESSAGES})</ReactNative.Text>
                    <ReactNative.TextInput
                        accessibilityLabel="Default message count"
                        value={count}
                        onChangeText={value => {
                            setCount(value);
                            if (value.trim()) {
                                update({ defaultMessageCount: clampCount(value, readSettings().defaultMessageCount) });
                            }
                        }}
                        onEndEditing={() => setCount(String(readSettings().defaultMessageCount))}
                        placeholder={String(DEFAULT_MESSAGE_COUNT)}
                        placeholderTextColor={styles.muted.color}
                        keyboardType="number-pad"
                        style={styles.input}
                    />
                    <ReactNative.Text style={styles.label}>Transcript layout</ReactNative.Text>
                    <Choices options={layouts} value={settings.layout} onChange={layout => update({ layout })} />
                </ReactNative.View>
                <Forms.FormSwitchRow
                    label="Include timestamps"
                    value={settings.includeTimestamps}
                    onValueChange={includeTimestamps => update({ includeTimestamps })}
                />
                <Forms.FormSwitchRow
                    label="Include reply quotes"
                    value={settings.includeReplies}
                    onValueChange={includeReplies => update({ includeReplies })}
                />
                <Forms.FormSwitchRow
                    label="Include attachment links"
                    value={settings.includeAttachments}
                    onValueChange={includeAttachments => update({ includeAttachments })}
                />
            </Forms.FormSection>
        </ReactNative.ScrollView>
    );
}

export default {
    onLoad() {
        stopPatch?.();
        stopPatch = patchMessageActionSheet(++pluginSession);
    },

    onUnload() {
        pluginSession++;
        stopPatch?.();
        stopPatch = undefined;
    },

    settings: SettingsScreen,
};
