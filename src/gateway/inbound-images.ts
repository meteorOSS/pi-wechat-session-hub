import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";

export const MAX_INBOUND_IMAGES = 3;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
// Reserve room under Pi RPC's 16 MiB JSONL limit after Base64 encoding and adding the caption.
export const MAX_PROMPT_IMAGE_BYTES = 10 * 1024 * 1024;
export const TEXT_ONLY_MODEL_NOTICE = "当前 Pi 模型不支持图片输入。请切换到支持视觉的模型后重新发送图片。";
export const IMAGES_SKIPPED_NOTICE = "当前 Pi 模型不支持图片输入，本轮仅处理了文字和其他可用附件。";

export type ImageMime = "image/jpeg" | "image/png" | "image/gif" | "image/webp";
export interface InboundImage {
  data: Buffer;
  mimeType: ImageMime;
}

export interface PromptMedia {
  images: readonly InboundImage[];
  allowTextFallback?: boolean;
}

export function detectsTextOnlyModel(model: unknown): boolean {
  if (!model || typeof model !== "object" || !("input" in model)) return false;
  return Array.isArray(model.input) && !model.input.includes("image");
}

export function toPiImageContent(image: InboundImage) {
  return { type: "image" as const, data: image.data.toString("base64"), mimeType: image.mimeType };
}

/** 使用实际文件头而不是 CDN Content-Type。SVG 和其他主动内容不作为图片转发。 */
export function detectImageMime(data: Buffer): ImageMime | undefined {
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  const header = data.toString("latin1", 0, 12);
  if (data.length >= 13 && (header.startsWith("GIF87a") || header.startsWith("GIF89a"))) return "image/gif";
  if (data.length >= 16 && header.startsWith("RIFF") && header.endsWith("WEBP")) return "image/webp";
  return undefined;
}

const IMAGE_ID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;

function isImageId(value: unknown): value is string {
  return typeof value === "string" && IMAGE_ID.test(value);
}

async function imageDirectory(managerDirectory: string, create = false): Promise<string> {
  const directory = join(managerDirectory, "ui-inbound-images");
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
    throw new Error("UI 图片暂存目录不安全。");
  }
  return directory;
}

/** 只在前台投递期间暂存字节；IPC 只传 ID，不传文件路径或 Base64。 */
export async function withStagedUiImages<T>(
  managerDirectory: string,
  images: readonly InboundImage[],
  run: (ids: string[]) => Promise<T>,
): Promise<T> {
  const directory = await imageDirectory(managerDirectory, true);
  const paths: string[] = [];
  const ids: string[] = [];
  try {
    if (images.length > MAX_INBOUND_IMAGES || images.reduce((total, image) => total + image.data.length, 0) > MAX_PROMPT_IMAGE_BYTES) {
      throw new Error("UI 图片数量或总大小超限。");
    }
    for (const image of images) {
      const id = randomUUID();
      const path = join(directory, id);
      const handle = await open(path, "wx", 0o600);
      ids.push(id);
      paths.push(path);
      try {
        await handle.writeFile(image.data);
      } finally {
        await handle.close();
      }
    }
    return await run(ids);
  } finally {
    await Promise.allSettled(paths.map((path) => unlink(path)));
  }
}

export async function readStagedUiImages(managerDirectory: string, ids: unknown): Promise<InboundImage[]> {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_INBOUND_IMAGES || !ids.every(isImageId)) {
    throw new Error("UI 图片引用无效。");
  }
  const directory = await imageDirectory(managerDirectory);
  const images: InboundImage[] = [];
  let totalBytes = 0;
  for (const id of ids) {
    const path = join(directory, id);
    const entry = await lstat(path);
    if (!entry.isFile()) throw new Error("UI 图片引用不指向常规文件。");
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.ino !== entry.ino || stat.dev !== entry.dev || stat.size > MAX_IMAGE_BYTES ||
          (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
        throw new Error("UI 图片引用不安全或文件超限。");
      }
      const data = await handle.readFile();
      const mimeType = detectImageMime(data);
      totalBytes += data.length;
      if (!mimeType || data.length > MAX_IMAGE_BYTES || totalBytes > MAX_PROMPT_IMAGE_BYTES) {
        throw new Error("UI 图片格式无效或文件超限。");
      }
      images.push({ data, mimeType });
    } finally {
      await handle.close();
    }
  }
  return images;
}

/** Gateway 取得独占 lease 后，清理由上次意外退出留下的自己的暂存文件。 */
export async function clearStagedUiImages(managerDirectory: string): Promise<void> {
  try {
    const directory = await imageDirectory(managerDirectory);
    const entries = await readdir(directory, { withFileTypes: true });
    await Promise.all(entries.filter((entry) => isImageId(entry.name) && !entry.isDirectory())
      .map((entry) => unlink(join(directory, entry.name))));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
}
