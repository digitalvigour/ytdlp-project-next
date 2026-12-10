import type { DownloadPart, DownloadPhase } from "./types";

export type ProgressUpdate = {
  progress?: number;
  speed?: string;
  eta?: string;
  size?: string;
};

export type LineParseResult =
  | {
      kind: "progress";
      progress?: number;
      speed?: string;
      eta?: string;
      size?: string;
      finishedPart?: boolean;
    }
  | { kind: "destination"; path: string }
  | { kind: "already"; path: string }
  | { kind: "merged"; path: string }
  | { kind: "phase"; phase: DownloadPhase; phaseLabel: string };

const AUDIO_FORMAT_IDS = new Set([
  "139",
  "140",
  "249",
  "250",
  "251",
  "600",
  "233",
  "234",
]);

const PHASE_PATTERNS: Array<{
  re: RegExp;
  phase: DownloadPhase;
  label: string;
}> = [
  {
    re: /^\[Merger\]/i,
    phase: "merging",
    label: "Merging formats…",
  },
  {
    re: /^\[ExtractAudio\]/i,
    phase: "extracting",
    label: "Extracting audio…",
  },
  {
    re: /^\[ModifyChapters\]/i,
    phase: "chapters",
    label: "Adjusting chapters…",
  },
  {
    re: /^\[Metadata\]/i,
    phase: "metadata",
    label: "Adding metadata…",
  },
  {
    re: /^\[ThumbnailsConvertor\]/i,
    phase: "thumbnail",
    label: "Converting thumbnail…",
  },
  {
    re: /^\[EmbedThumbnail\]/i,
    phase: "embedding",
    label: "Embedding thumbnail…",
  },
  {
    re: /^\[EmbedSubtitle\]/i,
    phase: "embedding",
    label: "Embedding subtitles…",
  },
  {
    re: /^\[Fixup\w*\]/i,
    phase: "postprocess",
    label: "Fixing container…",
  },
  {
    re: /^\[PostProcess\]/i,
    phase: "postprocess",
    label: "Post-processing…",
  },
  {
    re: /^Deleting original file /i,
    phase: "postprocess",
    label: "Cleaning up…",
  },
];

/**
 * Parse yt-dlp --newline progress / info lines into UI fields.
 * Examples:
 *   [download]  12.3% of  100.00MiB at  5.00MiB/s ETA 00:17
 *   [download] 100% of 100.00MiB in 00:20 at 5.00MiB/s
 */
export function parseProgressLine(line: string): ProgressUpdate | null {
  const result = parseYtDlpLine(line);
  if (!result || result.kind !== "progress") return null;
  const update: ProgressUpdate = {};
  if (result.progress != null) update.progress = result.progress;
  if (result.speed) update.speed = result.speed;
  if (result.eta) update.eta = result.eta;
  if (result.size) update.size = result.size;
  return Object.keys(update).length ? update : null;
}

/** Richer line parser covering destinations, merge, and postprocess stages. */
export function parseYtDlpLine(line: string): LineParseResult | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  const dest = trimmed.match(/^\[download\] Destination:\s*(.+)$/i);
  if (dest) return { kind: "destination", path: dest[1].trim() };

  const merged = trimmed.match(
    /^\[Merger\] Merging formats into "(.+)"/i,
  );
  if (merged) {
    return { kind: "merged", path: merged[1] };
  }

  const already = trimmed.match(
    /^\[download\] (.+) has already been downloaded$/i,
  );
  if (already && !already[1].includes("%")) {
    return { kind: "already", path: already[1].trim() };
  }

  for (const { re, phase, label } of PHASE_PATTERNS) {
    if (re.test(trimmed)) {
      return { kind: "phase", phase, phaseLabel: label };
    }
  }

  if (!/^\[download\]/i.test(trimmed)) return null;

  const percentMatch = trimmed.match(/\[download\]\s+(\d+(?:\.\d+)?)%/i);
  const ofMatch = trimmed.match(/of\s+(~?\s*[\d.]+[KMG]?i?B)/i);
  const speedMatch = trimmed.match(/at\s+([\d.]+[KMG]?i?B\/s)/i);
  const etaMatch = trimmed.match(/ETA\s+(\d{1,2}:\d{2}(?::\d{2})?)/i);
  const finishedIn = /\]\s+100(?:\.0)?%\s+of\s+.+\s+in\s+/i.test(trimmed);

  if (!percentMatch && !speedMatch && !etaMatch && !ofMatch) {
    return null;
  }

  const progress = percentMatch
    ? Math.min(100, Math.round(parseFloat(percentMatch[1])))
    : undefined;

  return {
    kind: "progress",
    ...(progress != null ? { progress } : {}),
    ...(ofMatch ? { size: ofMatch[1].replace(/\s+/g, "") } : {}),
    ...(speedMatch ? { speed: speedMatch[1] } : {}),
    ...(etaMatch ? { eta: etaMatch[1] } : {}),
    finishedPart: finishedIn || progress === 100,
  };
}

export function labelDownloadPart(
  filePath: string,
  index: number,
  existing: DownloadPart[],
): string {
  const base = filePath.split(/[/\\]/).pop() ?? filePath;
  if (/\.(m4a|opus|ogg|aac)$/i.test(base)) return "Audio";

  const fmt = base.match(/\.f(\d+)\./i)?.[1];
  if (fmt && AUDIO_FORMAT_IDS.has(fmt)) return "Audio";

  if (/\.(mp4|mkv|mov|webm)$/i.test(base)) {
    const hasVideo = existing.some((p) => p.label === "Video");
    const hasAudio = existing.some((p) => p.label === "Audio");
    if (fmt && AUDIO_FORMAT_IDS.has(fmt)) return "Audio";
    if (!hasVideo) return "Video";
    if (!hasAudio) return "Audio";
  }

  return `Part ${index + 1}`;
}

export function parseSizeToBytes(size: string): number | null {
  const m = size.trim().match(/^~?([\d.]+)\s*([KMG]i?B|B)$/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = m[2].toUpperCase();
  const pow =
    unit === "B"
      ? 0
      : unit.startsWith("K")
        ? 1
        : unit.startsWith("M")
          ? 2
          : unit.startsWith("G")
            ? 3
            : 0;
  const base = unit.includes("I") || unit === "B" ? 1024 : 1000;
  return n * base ** pow;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)}GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)}MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)}KiB`;
  return `${Math.round(bytes)}B`;
}

/** Combined size across known parts (video + audio), or the single known size. */
export function formatPartsSize(parts: DownloadPart[]): string {
  if (!parts.length) return "—";
  const bytes = parts.map((p) =>
    p.size ? parseSizeToBytes(p.size) : null,
  );
  const known = bytes.filter((b): b is number => b != null && b > 0);
  if (known.length === parts.length && known.length > 0) {
    return formatBytes(known.reduce((a, b) => a + b, 0));
  }
  const lastWithSize = [...parts].reverse().find((p) => p.size);
  return lastWithSize?.size ?? "—";
}

/** Tooltip detail: per-part breakdown when useful. */
export function formatPartsSizeDetail(parts: DownloadPart[]): string | null {
  const labeled = parts.filter((p) => p.size).map((p) => `${p.label} ${p.size}`);
  if (labeled.length < 2) return null;
  const total = formatPartsSize(parts);
  return total !== "—" ? `${labeled.join(" · ")} · ${total} total` : labeled.join(" · ");
}

/** Weighted overall % when part sizes are known; otherwise average. */
export function overallPartProgress(parts: DownloadPart[]): number {
  if (!parts.length) return 0;
  const weights = parts.map((p) =>
    p.size ? parseSizeToBytes(p.size) : null,
  );
  if (weights.every((w) => w != null && w > 0)) {
    const total = weights.reduce<number>((a, w) => a + (w ?? 0), 0);
    const done = parts.reduce(
      (a, p, i) => a + ((weights[i] ?? 0) * p.progress) / 100,
      0,
    );
    return Math.min(100, Math.round((done / total) * 100));
  }
  return Math.min(
    100,
    Math.round(parts.reduce((a, p) => a + p.progress, 0) / parts.length),
  );
}
