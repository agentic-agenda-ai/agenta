import type { UploadAttachment } from "../protocol";

export const MAX_ATTACHMENT_FILES = 12;
export const MAX_ATTACHMENT_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024;

const previewableImageTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export function isPreviewableImageFile(file: File): boolean {
  return previewableImageTypes.has(file.type);
}

export function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

export function readUploadAttachment(file: File, readError?: string): Promise<UploadAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const fail = () => reject(new Error(readError ?? `无法读取附件「${file.name}」。`));
    reader.onerror = fail;
    reader.onabort = fail;
    reader.onload = () => {
      const url = reader.result;
      const comma = typeof url === "string" ? url.indexOf(",") : -1;
      if (typeof url !== "string" || comma < 0 || !url.slice(0, comma).endsWith(";base64")) {
        fail();
        return;
      }
      resolve({ name: file.name, mimeType: file.type || "application/octet-stream", data: url.slice(comma + 1) });
    };
    try {
      reader.readAsDataURL(file);
    } catch {
      fail();
    }
  });
}

export type AttachmentLimitMessages = {
  tooMany: string;
  fileTooLarge: (name: string) => string;
  totalTooLarge: string;
};

const defaultLimitMessages: AttachmentLimitMessages = {
  tooMany: "最多可添加 12 个附件。",
  fileTooLarge: (name) => `附件「${name}」超过 8 MiB。`,
  totalTooLarge: "附件总计不能超过 20 MiB。",
};

export function mergeAttachmentFiles(
  existingCount: number,
  existingBytes: number,
  currentAdded: readonly File[],
  incoming: readonly File[],
  messages: AttachmentLimitMessages = defaultLimitMessages,
): { files: File[]; error?: string } {
  const next = [...currentAdded];
  let total = existingBytes + next.reduce((bytes, file) => bytes + file.size, 0);
  const errors = new Set<string>();
  for (const file of incoming) {
    if (existingCount + next.length >= MAX_ATTACHMENT_FILES) {
      errors.add(messages.tooMany);
      break;
    }
    if (file.size > MAX_ATTACHMENT_FILE_BYTES) {
      errors.add(messages.fileTooLarge(file.name));
    } else if (total + file.size > MAX_ATTACHMENT_TOTAL_BYTES) {
      errors.add(messages.totalTooLarge);
    } else {
      total += file.size;
      next.push(file);
    }
  }
  return {
    files: next,
    ...(errors.size ? { error: [...errors].join(" ") } : {}),
  };
}
