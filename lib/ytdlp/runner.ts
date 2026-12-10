import { spawn } from "node:child_process";
import { buildArgs, formatCookiesFromBrowser } from "./buildArgs";
import { mediaFromJson, seedMetaFromJson } from "./mediaFromJson";
import {
  formatPartsSize,
  labelDownloadPart,
  overallPartProgress,
  parseYtDlpLine,
} from "./parseProgress";
import { resolveOutputTemplate } from "./filename";
import {
  defaultJsRuntimes,
  getDownloadsDir,
  resolveFfmpegLocation,
  resolveYtDlpBin,
  spawnEnv,
} from "./paths";
import {
  addTask,
  appendLog,
  formatLabelFromOptions,
  getStoredTask,
  setTaskProcess,
  toPublicTask,
  updateTask,
} from "./taskStore";
import type {
  AnalyzeRequest,
  DownloadOptions,
  DownloadPart,
  DownloadPhase,
  DownloadTask,
  MediaInfo,
} from "./types";

function cookieArgsFromAnalyze(req: AnalyzeRequest): string[] {
  const args: string[] = [];
  if (req.cookieMode === "browser" && req.cookiesFromBrowser) {
    args.push(
      "--cookies-from-browser",
      formatCookiesFromBrowser(req.cookiesFromBrowser),
    );
  } else if (req.cookieMode === "file" && req.cookieFile) {
    args.push("--cookies", req.cookieFile);
  } else if (req.cookiesFromBrowser) {
    args.push(
      "--cookies-from-browser",
      formatCookiesFromBrowser(req.cookiesFromBrowser),
    );
  } else if (req.cookieFile) {
    args.push("--cookies", req.cookieFile);
  }
  return args;
}

function withBinaryExtras(args: string[]): string[] {
  const extras: string[] = [];
  const ffmpeg = resolveFfmpegLocation();
  if (ffmpeg) extras.push("--ffmpeg-location", ffmpeg);
  return [...extras, ...args];
}

/** Ensure Deno / safe filenames / etc. for YouTube hardening */
function withStudioDefaults(options: DownloadOptions): DownloadOptions {
  const resolved = resolveOutputTemplate(options);
  return {
    ...options,
    noUpdate: options.noUpdate !== false,
    jsRuntimes: options.jsRuntimes?.trim() || defaultJsRuntimes(),
    filenameMode: resolved.filenameMode,
    output: resolved.output,
    trimFilenames: resolved.trimFilenames,
  };
}

export async function getYtDlpVersion(): Promise<string> {
  const bin = resolveYtDlpBin();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["--version"], { env: spawnEnv() });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d.toString();
    });
    child.stderr.on("data", (d) => {
      err += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(out.trim() || "unknown");
      else reject(new Error(err.trim() || `yt-dlp --version exited ${code}`));
    });
  });
}

export async function analyzeWithYtDlp(
  req: AnalyzeRequest,
): Promise<MediaInfo> {
  const bin = resolveYtDlpBin();
  const args = withBinaryExtras([
    "--no-update",
    "--js-runtimes",
    defaultJsRuntimes(),
    "-J",
    "--no-playlist",
    ...cookieArgsFromAnalyze(req),
    "--",
    req.url.trim(),
  ]);

  // Allow playlists: if URL looks like playlist, don't force --no-playlist
  const url = req.url.trim();
  if (
    url.includes("list=") ||
    url.includes("/playlist") ||
    url.includes("/sets/")
  ) {
    const idx = args.indexOf("--no-playlist");
    if (idx !== -1) args.splice(idx, 1);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env: spawnEnv() });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (e) => {
      reject(
        new Error(
          `Failed to start yt-dlp (${bin}): ${e.message}. Is yt-dlp on PATH?`,
        ),
      );
    });
    child.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            stderr.trim().split("\n").slice(-8).join("\n") ||
              `yt-dlp exited with code ${code}`,
          ),
        );
        return;
      }
      try {
        const json = JSON.parse(stdout);
        resolve(mediaFromJson(json));
      } catch {
        reject(
          new Error(
            "Failed to parse yt-dlp JSON output. " +
              (stderr.trim().slice(-500) || stdout.slice(0, 200)),
          ),
        );
      }
    });
  });
}

function buildDownloadArgv(options: DownloadOptions): string[] {
  const downloads = getDownloadsDir();
  const opts = withStudioDefaults({
    ...options,
    dumpSingleJson: false,
    simulate: false,
    newline: true,
    paths: options.paths || downloads,
  });
  return withBinaryExtras(buildArgs(opts));
}

export async function startDownloadTask(
  options: DownloadOptions,
  seed?: { title?: string; uploader?: string; thumbnail?: string },
): Promise<DownloadTask> {
  const url = options.urls[0]?.trim();
  if (!url) throw new Error("urls[0] is required");

  const bin = resolveYtDlpBin();
  const args = buildDownloadArgv(options);

  const task = addTask({
    title: seed?.title || url,
    uploader: seed?.uploader || "—",
    thumbnail: seed?.thumbnail || "",
    progress: 0,
    speed: "—",
    eta: "—",
    size: "—",
    status: "downloading",
    phase: "downloading",
    phaseLabel: "Starting…",
    parts: [],
    formatLabel: formatLabelFromOptions(options),
    logs: [`[studio] spawn ${bin} ${args.join(" ")}`],
    options,
  });

  const child = spawn(bin, args, { env: spawnEnv() });
  setTaskProcess(task.id, child);

  let buffer = "";
  let parts: DownloadPart[] = [];
  let phase: DownloadPhase = "downloading";
  let phaseLabel = "Starting…";

  const publishParts = (extra: Partial<DownloadTask> = {}) => {
    updateTask(task.id, {
      parts: parts.map((p) => ({ ...p })),
      size: formatPartsSize(parts),
      phase,
      phaseLabel,
      ...extra,
    });
  };

  const onChunk = (chunk: Buffer, stream: "stdout" | "stderr") => {
    const text = chunk.toString();
    buffer += text;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      appendLog(task.id, trimmed);

      const parsed = parseYtDlpLine(trimmed);
      if (!parsed) continue;

      if (parsed.kind === "destination" || parsed.kind === "already") {
        const path = parsed.path;
        const idx = parts.length;
        const label = labelDownloadPart(path, idx, parts);
        parts = [
          ...parts.map((p) =>
            p.done ? p : { ...p, progress: 100, done: true },
          ),
          { index: idx, label, progress: 0, done: false },
        ];
        phase = "downloading";
        phaseLabel =
          parts.length > 1
            ? `Downloading ${label} (${idx + 1}/${parts.length})…`
            : `Downloading ${label}…`;
        publishParts({
          outputPath: path,
          progress: overallPartProgress(parts),
          speed: "—",
          eta: "—",
        });
        appendLog(task.id, `[studio] writing ${path}`);
        continue;
      }

      if (parsed.kind === "merged") {
        phase = "merging";
        phaseLabel = "Merging formats…";
        parts = parts.map((p) => ({ ...p, progress: 100, done: true }));
        publishParts({
          outputPath: parsed.path,
          progress: 100,
          speed: "—",
          eta: "—",
        });
        continue;
      }

      if (parsed.kind === "phase") {
        phase = parsed.phase;
        phaseLabel = parsed.phaseLabel;
        parts = parts.map((p) =>
          p.done ? p : { ...p, progress: 100, done: true },
        );
        publishParts({
          progress: 100,
          speed: "—",
          eta: "—",
        });
        continue;
      }

      if (parsed.kind === "progress") {
        if (!parts.length) {
          parts = [
            {
              index: 0,
              label: "Download",
              progress: parsed.progress ?? 0,
              done: false,
              ...(parsed.size ? { size: parsed.size } : {}),
            },
          ];
          phase = "downloading";
          phaseLabel = "Downloading…";
        } else {
          const last = parts[parts.length - 1];
          parts = [
            ...parts.slice(0, -1),
            {
              ...last,
              ...(parsed.progress != null
                ? { progress: parsed.progress }
                : {}),
              ...(parsed.size ? { size: parsed.size } : {}),
              done: Boolean(parsed.finishedPart) || last.done,
            },
          ];
          const cur = parts[parts.length - 1];
          phase = "downloading";
          phaseLabel =
            parts.length > 1
              ? `Downloading ${cur.label} (${cur.index + 1}/${parts.length})…`
              : `Downloading ${cur.label}…`;
        }

        publishParts({
          progress: overallPartProgress(parts),
          ...(parsed.speed ? { speed: parsed.speed } : {}),
          ...(parsed.eta
            ? { eta: parsed.eta }
            : parsed.finishedPart
              ? { eta: "—" }
              : {}),
        });
      }
    }
    void stream;
  };

  child.stdout.on("data", (d) => onChunk(d, "stdout"));
  child.stderr.on("data", (d) => onChunk(d, "stderr"));

  child.on("error", (e) => {
    updateTask(task.id, {
      status: "error",
      eta: "Error",
      speed: "0 B/s",
    });
    appendLog(task.id, `[studio] process error: ${e.message}`);
    setTaskProcess(task.id, null);
  });

  child.on("close", (code, signal) => {
    setTaskProcess(task.id, null);
    if (signal === "SIGTERM" || signal === "SIGKILL") {
      updateTask(task.id, {
        status: "error",
        eta: "Cancelled",
        speed: "0 B/s",
      });
      appendLog(task.id, `[studio] killed (${signal})`);
      return;
    }
    if (code === 0) {
      parts = parts.map((p) => ({ ...p, progress: 100, done: true }));
      const sizeSummary = formatPartsSize(parts);
      updateTask(task.id, {
        status: "completed",
        progress: 100,
        speed: "0 B/s",
        eta: "Finished",
        phase: "finished",
        phaseLabel: "Finished",
        parts: parts.map((p) => ({ ...p })),
        ...(sizeSummary !== "—" ? { size: sizeSummary } : {}),
      });
      appendLog(task.id, "[studio] download finished");
    } else {
      updateTask(task.id, {
        status: "error",
        eta: "Error",
        speed: "0 B/s",
        phaseLabel: "Failed",
      });
      appendLog(task.id, `[studio] yt-dlp exited with code ${code}`);
    }
  });

  const stored = getStoredTask(task.id);
  return stored ? toPublicTask(stored) : task;
}

/** Best-effort metadata seed without blocking download start too long */
export async function quickSeedMeta(
  url: string,
  cookieOpts: Pick<
    DownloadOptions,
    "cookieMode" | "cookiesFromBrowser" | "cookieFile"
  >,
): Promise<{ title: string; uploader: string; thumbnail: string } | null> {
  try {
    const media = await analyzeWithYtDlp({
      url,
      cookieMode: cookieOpts.cookieMode,
      cookiesFromBrowser: cookieOpts.cookiesFromBrowser,
      cookieFile: cookieOpts.cookieFile,
    });
    return {
      title: media.title,
      uploader: media.uploader,
      thumbnail: media.thumbnail,
    };
  } catch {
    return null;
  }
}

export { seedMetaFromJson };
