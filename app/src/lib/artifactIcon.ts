import type { ConversationArtifact } from "../protocol";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { detectCodeLanguage } from "./codeLanguage.ts";

export type ArtifactIconKind =
  | "image"
  | "json"
  | "spreadsheet"
  | "archive"
  | "diff"
  | "code"
  | "document"
  | "file";

const imageExtensions = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif"]);
const jsonExtensions = new Set(["json", "jsonc", "jsonl"]);
const spreadsheetExtensions = new Set(["csv", "tsv", "xls", "xlsx"]);
const archiveExtensions = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar"]);
const diffExtensions = new Set(["diff", "patch"]);
const documentExtensions = new Set(["md", "mdx", "txt", "log", "pdf", "rst"]);

function artifactFilename(path: string): string {
  const cleaned = path.trim().replace(/:\d+(?::\d+)?$/, "").replace(/\\/g, "/");
  return cleaned.slice(cleaned.lastIndexOf("/") + 1).toLowerCase();
}

function artifactExtension(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot > 0 && dot < filename.length - 1 ? filename.slice(dot + 1) : "";
}

export function artifactIconKind(
  artifact: Pick<ConversationArtifact, "format" | "path">,
): ArtifactIconKind {
  const filename = artifactFilename(artifact.path);
  const extension = artifactExtension(filename);
  if (artifact.format === "image" || imageExtensions.has(extension)) return "image";
  if (jsonExtensions.has(extension)) return "json";
  if (spreadsheetExtensions.has(extension)) return "spreadsheet";
  if (archiveExtensions.has(extension)) return "archive";
  if (diffExtensions.has(extension)) return "diff";
  if (artifact.format === "markdown" || documentExtensions.has(extension)) return "document";
  if (detectCodeLanguage(filename)) return "code";
  if (artifact.format === "text") return "document";
  return "file";
}
