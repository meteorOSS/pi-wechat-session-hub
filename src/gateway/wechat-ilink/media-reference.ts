import type { IlinkAttachment, IlinkMediaReference, IlinkMessageItem } from "../channel-types.ts";
import { MAX_INBOUND_IMAGES } from "../inbound-images.ts";

export const MAX_INBOUND_ATTACHMENTS = 4;
export const DEFAULT_ATTACHMENT_PROMPT = "请查看这条微信消息附带的内容。";

const isBoundedString = (value: unknown, limit: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= limit;

export function isIlinkMediaReference(value: unknown): value is IlinkMediaReference {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { url, query, key } = value as Record<string, unknown>;
  return ((isBoundedString(url, 4096) && query === undefined) ||
      (isBoundedString(query, 4096) && url === undefined)) &&
    (key === undefined || isBoundedString(key, 64));
}

/** Only needed when replaying an image-only queue written by the previous Gateway. */
export function isLegacyImageReferences(value: unknown): value is IlinkMediaReference[] {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_INBOUND_IMAGES &&
    value.every(isIlinkMediaReference);
}

export function isIlinkAttachments(value: unknown): value is IlinkAttachment[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_INBOUND_ATTACHMENTS) return false;
  if (!value.every((item: unknown): item is IlinkAttachment => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const { kind, media, name, transcript, encoding } = item as Record<string, unknown>;
    switch (kind) {
      case "image": return isIlinkMediaReference(media);
      case "video": return isIlinkMediaReference(media) && !!media.key;
      case "file": return isIlinkMediaReference(media) && !!media.key && (name === undefined || isBoundedString(name, 160));
      case "voice":
        return (media === undefined || (isIlinkMediaReference(media) && !!media.key)) &&
          (transcript === undefined || isBoundedString(transcript, 4000)) &&
          (encoding === undefined || isVoiceEncoding(encoding)) && (media !== undefined || transcript !== undefined);
      default: return false;
    }
  })) return false;
  return value.filter((item) => item.kind === "image").length <= MAX_INBOUND_IMAGES;
}

function isVoiceEncoding(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 8;
}

function readMedia(
  media: { full_url?: string; encrypt_query_param?: string; aes_key?: string } | undefined,
  imageKey?: string,
  allowPlaintext = false,
): IlinkMediaReference | undefined {
  if (!media) return undefined;
  const key = imageKey ?? media.aes_key;
  const reference = {
    ...(media.full_url ? { url: media.full_url } : { query: media.encrypt_query_param }),
    ...(key === undefined || key === "" ? {} : { key }),
  };
  return isIlinkMediaReference(reference) && (allowPlaintext || reference.key) ? reference : undefined;
}

/** Map only the documented iLink attachment fields; do not persist raw message objects. */
export function readIlinkAttachment(item: IlinkMessageItem): IlinkAttachment | undefined {
  switch (item.type) {
    case 2: {
      const media = readMedia(item.image_item?.media, item.image_item?.aeskey || undefined, true);
      return media ? { kind: "image", media } : undefined;
    }
    case 3: {
      const voice = item.voice_item;
      const media = readMedia(voice?.media);
      const transcript = typeof voice?.text === "string" ? voice.text.trim().slice(0, 4000) : "";
      return media || transcript ? {
        kind: "voice",
        ...(media ? { media } : {}),
        ...(transcript ? { transcript } : {}),
        ...(isVoiceEncoding(voice?.encode_type) ? { encoding: voice.encode_type } : {}),
      } : undefined;
    }
    case 4: {
      const media = readMedia(item.file_item?.media);
      const rawName = item.file_item?.file_name;
      const name = typeof rawName === "string" ? rawName.split(/[\\/]/).at(-1)?.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 160) : undefined;
      return media ? { kind: "file", media, ...(name ? { name } : {}) } : undefined;
    }
    case 5: {
      const media = readMedia(item.video_item?.media);
      return media ? { kind: "video", media } : undefined;
    }
    default: return undefined;
  }
}
