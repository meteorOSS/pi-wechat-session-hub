/**
 * iLink 回复所需的临时上下文, 仅随待处理消息持久化。
 */
export interface IlinkReplyContext {
  recipientId: string;
  contextToken: string;
}

/**
 * 由 channel adapter 统一后的 Gateway 入站消息。
 */
export interface GatewayInboundMessage {
  messageId: string;
  senderId: string;
  text: string;
  replyContext?: IlinkReplyContext;
  attachments?: IlinkAttachment[];
}

/** CDN 下载参数，不包含附件字节。 */
export interface IlinkMediaReference {
  url?: string;
  query?: string;
  key?: string;
}

export type IlinkAttachment =
  | { kind: "image" | "video"; media: IlinkMediaReference }
  | { kind: "voice"; media?: IlinkMediaReference; transcript?: string; encoding?: number }
  | { kind: "file"; media: IlinkMediaReference; name?: string };

interface IlinkCdnMedia {
  full_url?: string;
  encrypt_query_param?: string;
  aes_key?: string;
}

export interface IlinkMessageItem {
  type?: number;
  text_item?: { text?: string };
  image_item?: { aeskey?: string; media?: IlinkCdnMedia };
  voice_item?: { media?: IlinkCdnMedia; text?: string; encode_type?: number };
  file_item?: { media?: IlinkCdnMedia; file_name?: string };
  video_item?: { media?: IlinkCdnMedia };
}

/**
 * iLink getupdates 返回的单条用户消息。
 */
export interface IlinkTextMessage {
  message_id?: number | string;
  client_id?: string;
  from_user_id?: string;
  to_user_id?: string;
  message_type?: number;
  context_token?: string;
  item_list?: IlinkMessageItem[];
}

/**
 * iLink getupdates 的批次响应。
 */
export interface IlinkGetUpdatesResponse {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: IlinkTextMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}
