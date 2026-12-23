import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, summarizeAttachments } from './files.js';
import { MattermostApi } from './session.js';

export const DEFAULT_MAX_MESSAGE_LINES = 15;
export const DEFAULT_MAX_MESSAGE_LINE_LENGTH = 100;

export interface MessageLimits {
  maxLines: number;
  maxLineLength: number;
}

function parseLimit(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^[1-9]\d*$/.test(raw.trim())) throw new Error(`${name} 必須是正整數。`);
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value)) throw new Error(`${name} 必須是正整數。`);
  return value;
}

/** 從 MCP 設定的 env 讀取訊息限制；未設定時使用預設值。 */
export function messageLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): MessageLimits {
  return {
    maxLines: parseLimit('MATTERMOST_MAX_MESSAGE_LINES', env.MATTERMOST_MAX_MESSAGE_LINES, DEFAULT_MAX_MESSAGE_LINES),
    maxLineLength: parseLimit('MATTERMOST_MAX_MESSAGE_LINE_LENGTH', env.MATTERMOST_MAX_MESSAGE_LINE_LENGTH, DEFAULT_MAX_MESSAGE_LINE_LENGTH),
  };
}

function messageSchema({ maxLines, maxLineLength }: MessageLimits) {
  const isHumanSized = (value: string) => {
    const lines = value.split(/\r\n|\r|\n/);
    return lines.length <= maxLines && lines.every((line) => Array.from(line).length <= maxLineLength);
  };
  return z.string()
    .refine((value) => value.trim().length > 0, '訊息不可為空白。')
    .refine(isHumanSized, `Mattermost 訊息限制為最多 ${maxLines} 行，且每行最多 ${maxLineLength} 字；請先用 TL;DR 整理重點。`)
    .describe(`請以 TL;DR 點出結論與重點。最多 ${maxLines} 行，每行最多 ${maxLineLength} 個 Unicode 字元；空白、標點、Markdown 與網址皆計數，空白行及結尾換行也計入行數。`);
}

const channelSchema = z.object({
  id, team_id: z.string(), name: z.string(), display_name: z.string(),
  type: z.enum(['O', 'P', 'D', 'G']), delete_at: z.number(),
});
const postSchema = z.object({
  id, channel_id: id, root_id: z.string(), user_id: id, message: z.string(),
  create_at: z.number(), update_at: z.number(), delete_at: z.number(), reply_count: z.number().optional(),
});
/** 有附件時才加上 files；附件欄位格式異常不影響訊息本身。 */
const postWithFilesSchema = postSchema.extend({
  file_ids: z.unknown().optional(), metadata: z.unknown().optional(),
}).transform(({ file_ids, metadata, ...post }) => {
  const files = summarizeAttachments(file_ids, metadata);
  return files.length > 0 ? { ...post, files } : post;
});
const threadSchema = z.object({
  order: z.array(id), posts: z.record(id, postWithFilesSchema),
  next_post_id: z.string().optional(), prev_post_id: z.string().optional(),
});

function assertHumanSizedMessage(message: z.ZodType<string>, value: string): void {
  const parsed = message.safeParse(value);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '訊息格式不符合 Mattermost 顯示限制。');
}

function parse<T>(schema: z.ZodType<T>, value: unknown, writing = false): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(writing
    ? '訊息回應格式錯誤，但訊息可能已送出。請先查詢確認，不要直接重送。'
    : 'Mattermost API 回應格式錯誤。');
  return parsed.data;
}

/** 所有寫入先確認頻道及討論串歸屬，不重試 POST。 */
export class MessageService {
  private message: z.ZodType<string>;

  constructor(private api: MattermostApi, limits: MessageLimits = messageLimitsFromEnv({})) {
    this.message = messageSchema(limits);
  }

  async getChannel(channelId: string) {
    return parse(channelSchema, await this.api.request(`/channels/${channelId}`));
  }

  async getPost(postId: string) {
    return parse(postWithFilesSchema, await this.api.request(`/posts/${postId}`));
  }

  async getThread(postId: string) {
    return parse(threadSchema, await this.api.request(`/posts/${postId}/thread`));
  }

  private async requireChannel(channelId: string) {
    const channel = await this.getChannel(channelId);
    if (channel.id !== channelId || channel.delete_at !== 0) throw new Error('頻道不符或已封存，未發送訊息。');
  }

  async createPost(channelId: string, text: string) {
    assertHumanSizedMessage(this.message, text);
    await this.requireChannel(channelId);
    return parse(postSchema, await this.api.request('/posts', undefined, {
      method: 'POST', body: { channel_id: channelId, message: text },
    }), true);
  }

  async replyToThread(channelId: string, postId: string, text: string) {
    assertHumanSizedMessage(this.message, text);
    await this.requireChannel(channelId);
    const target = await this.getPost(postId);
    if (target.id !== postId || target.channel_id !== channelId || target.delete_at !== 0) {
      throw new Error('目標訊息不屬於指定頻道或已刪除，未發送回覆。');
    }
    const root = target.root_id ? await this.getPost(target.root_id) : target;
    if (root.id !== (target.root_id || target.id) || root.root_id || root.channel_id !== channelId || root.delete_at !== 0) {
      throw new Error('討論串根訊息不符或已刪除，未發送回覆。');
    }
    return parse(postSchema, await this.api.request('/posts', undefined, {
      method: 'POST', body: { channel_id: channelId, root_id: root.id, message: text },
    }), true);
  }
}

export function registerMessageTools(server: McpServer, api: MattermostApi, limits: MessageLimits = messageLimitsFromEnv()) {
  const service = new MessageService(api, limits);
  const message = messageSchema(limits);
  const size = `最多 ${limits.maxLines} 行、每行最多 ${limits.maxLineLength} 字`;
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  const writing = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  const result = async (call: () => Promise<unknown>) => {
    try { return { content: [{ type: 'text' as const, text: JSON.stringify(await call(), null, 2) }] }; }
    catch (error) {
      return { isError: true, content: [{ type: 'text' as const, text: error instanceof Error ? error.message : '操作失敗。' }] };
    }
  };

  server.registerTool('mattermost_get_channel', {
    description: '以頻道 ID 查詢頻道名稱、類型及封存狀態。唯讀操作。',
    inputSchema: { channelId: id }, annotations: readOnly,
  }, ({ channelId }) => result(() => service.getChannel(channelId)));

  server.registerTool('mattermost_get_post', {
    description: '取得單則訊息，包含 channel_id 及討論串 root_id。有附件時會列在 files，請用 mattermost_get_file 讀取文字或圖片，其他類型用 mattermost_download_file 下載。唯讀操作。',
    inputSchema: { postId: id }, annotations: readOnly,
  }, ({ postId }) => result(() => service.getPost(postId)));

  server.registerTool('mattermost_get_thread', {
    description: '取得指定訊息所屬的討論串及回覆。有附件的訊息會列出 files，請用 mattermost_get_file 讀取文字或圖片，其他類型用 mattermost_download_file 下載。唯讀操作。',
    inputSchema: { postId: id }, annotations: readOnly,
  }, ({ postId }) => result(() => service.getThread(postId)));

  server.registerTool('mattermost_create_post', {
    description: `以目前登入者身分發送訊息。內容必須是 TL;DR：${size}；非唯讀，須有使用者授權；逾時不得直接重送。`,
    inputSchema: { channelId: id, message }, annotations: writing,
  }, ({ channelId, message: text }) => result(() => service.createPost(channelId, text)));

  server.registerTool('mattermost_reply_to_thread', {
    description: `以 TL;DR 回覆討論串：${size}。postId 可為根訊息或既有回覆，會自動找出 root_id 並檢查頻道歸屬；非唯讀，須有使用者授權。`,
    inputSchema: { channelId: id, postId: id, message }, annotations: writing,
  }, ({ channelId, postId, message: text }) => result(() => service.replyToThread(channelId, postId, text)));
}
