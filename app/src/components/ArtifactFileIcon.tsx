import {
  FileArchiveIcon,
  FileCode2Icon,
  FileDiffIcon,
  FileIcon,
  FileImageIcon,
  FileJsonIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  type LucideIcon,
} from "lucide-react";
import { artifactIconKind, type ArtifactIconKind } from "../lib/artifactIcon";
import type { ConversationArtifact } from "../protocol";

const artifactIcons: Record<ArtifactIconKind, LucideIcon> = {
  image: FileImageIcon,
  json: FileJsonIcon,
  spreadsheet: FileSpreadsheetIcon,
  archive: FileArchiveIcon,
  diff: FileDiffIcon,
  code: FileCode2Icon,
  document: FileTextIcon,
  file: FileIcon,
};

export function ArtifactFileIcon({
  artifact,
  size = 15,
  className,
}: {
  artifact: Pick<ConversationArtifact, "format" | "path">;
  size?: number;
  className?: string;
}) {
  const kind = artifactIconKind(artifact);
  const Icon = artifactIcons[kind];
  return (
    <Icon
      size={size}
      strokeWidth={1.65}
      aria-hidden="true"
      data-artifact-icon={kind}
      className={className}
    />
  );
}
