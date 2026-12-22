import { createDecipheriv } from "node:crypto";
import { detectImageMime } from "../inbound-images.ts";
import type { IlinkAttachment } from "../channel-types.ts";
import { isIlinkMediaReference } from "./media-reference.ts";

const CDN_ORIGIN = "https://novac2c.cdn.weixin.qq.com";
const CDN_DOWNLOAD = `${CDN_ORIGIN}/c2c/download`;
const DOWNLOAD_TIMEOUT_MS = 15_000;

/** Only the documented WeChat CDN is allowed; never forward credentials or follow redirects. */
export class IlinkMediaDownloader {
  constructor(private readonly fetcher: typeof fetch = fetch) {}

  async download(attachment: IlinkAttachment, maxBytes: number): Promise<Buffer> {
    try {
      const reference = attachment.media;
      if (!isIlinkMediaReference(reference) || (!reference.key && attachment.kind !== "image")) {
        throw new Error("invalid CDN reference");
      }
      const url = new URL(reference.url ?? CDN_DOWNLOAD);
      if (url.origin !== CDN_ORIGIN || url.username || url.password || url.hash) {
        throw new Error("invalid CDN URL");
      }
      if (!reference.url && reference.query) {
        url.searchParams.set("encrypted_query_param", reference.query);
      }
      const key = reference.key ? decodeMediaKey(reference.key) : undefined;
      const wireLimit = maxBytes + (key ? 16 : 0);
      const response = await this.fetcher(url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!response.ok || !response.body || Number(response.headers.get("content-length")) > wireLimit) {
        await response.body?.cancel();
        throw new Error("invalid CDN response");
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > wireLimit) throw new Error("attachment too large");
          chunks.push(Buffer.from(value));
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        throw error;
      } finally {
        reader.releaseLock();
      }
      let data = Buffer.concat(chunks, bytes);
      if (key) {
        const decipher = createDecipheriv("aes-128-ecb", key, null);
        data = Buffer.concat([decipher.update(data), decipher.final()]);
      }
      if (data.length > maxBytes || (attachment.kind === "image" && !detectImageMime(data))) {
        throw new Error("attachment exceeds limit or has unsupported image bytes");
      }
      return data;
    } catch {
      // Do not expose CDN URLs, keys, or raw transport exceptions.
      throw new Error("微信附件无法读取（下载失败、附件超限或格式不支持）。");
    }
  }
}

function decodeMediaKey(value: string): Buffer {
  if (/^[a-f\d]{32}$/i.test(value)) return Buffer.from(value, "hex");
  if (!/^[A-Za-z\d+/]+={0,2}$/.test(value)) throw new Error("invalid media key");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length === 16) return bytes;
  const hex = bytes.toString("latin1");
  if (/^[a-f\d]{32}$/i.test(hex)) return Buffer.from(hex, "hex");
  throw new Error("invalid media key");
}
