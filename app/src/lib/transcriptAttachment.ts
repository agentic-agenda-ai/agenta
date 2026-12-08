const maxAttachmentBytes = 8 * 1024 * 1024;
const maxPreviewBytes = 8 * 1024 * 1024;

const imageSignatures = {
  "image/png": [[137, 80, 78, 71, 13, 10, 26, 10]],
  "image/jpeg": [[255, 216, 255]],
  "image/gif": [
    [71, 73, 70, 56, 55, 97], // GIF87a
    [71, 73, 70, 56, 57, 97], // GIF89a
  ],
  "image/webp": [[82, 73, 70, 70]],
} as const;

type PreviewMimeType = keyof typeof imageSignatures;

function isPreviewMimeType(mimeType: string): mimeType is PreviewMimeType {
  return Object.hasOwn(imageSignatures, mimeType);
}

export function canPreviewAttachment(name: string, mimeType?: string) {
  const type = mimeType?.trim().toLowerCase();
  return type && type !== "application/octet-stream"
    ? isPreviewMimeType(type)
    : /\.(png|jpe?g|gif|webp)$/i.test(name);
}

export function decodeTranscriptAttachment(value: unknown) {
  const { name, mimeType, dataBase64 } = (value ?? {}) as Record<string, unknown>;
  if (
    typeof name !== "string" || !name.trim() || typeof mimeType !== "string" || !mimeType.trim() ||
    typeof dataBase64 !== "string" || dataBase64.length % 4 !== 0 ||
    dataBase64.length > Math.ceil(maxAttachmentBytes / 3) * 4
  ) {
    throw new Error("Invalid attachment response");
  }

  const binary = atob(dataBase64);
  if (binary.length > maxAttachmentBytes || btoa(binary) !== dataBase64) {
    throw new Error("Invalid attachment data");
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);

  const safeName = name.replace(/[/\\\u0000-\u001f\u007f]/g, "_").trim();
  return {
    name: safeName === "." || safeName === ".." ? "attachment" : safeName,
    mimeType: mimeType.trim().toLowerCase(),
    bytes,
  };
}

export function attachmentPreviewType(mimeType: string, bytes: Uint8Array): PreviewMimeType | undefined {
  if (!isPreviewMimeType(mimeType) || bytes.byteLength > maxPreviewBytes) return;
  const signatures = imageSignatures[mimeType];
  if (!signatures.some((signature) => signature.every((byte, index) => bytes[index] === byte))) return;
  // RIFF also wraps non-image formats.
  if (mimeType === "image/webp" && ![87, 69, 66, 80].every((byte, index) => bytes[index + 8] === byte)) return;
  return mimeType;
}
