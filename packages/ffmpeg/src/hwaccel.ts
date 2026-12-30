import { execFile } from "node:child_process";
import { access, readdir } from "node:fs/promises";
import path from "node:path";

/**
 * Hardware acceleration — Immich-style: zero-config by default.
 *
 * `HOKAGO_HWACCEL` (default "auto") picks the acceleration method:
 *   auto    — detect what this box has and use the best available (nvenc >
 *             qsv > vaapi); nothing found → CPU, playback always works
 *   none    — software encoding only
 *   vaapi   — Intel/AMD iGPU or dGPU via /dev/dri (renderD*)
 *   qsv     — Intel Quick Sync (also via /dev/dri, libvpl dispatch)
 *   nvenc   — NVIDIA GPU (needs the nvidia-container-toolkit at runtime)
 *
 * `HOKAGO_HWACCEL_DEVICE` overrides the detected device: a render-node path
 * for vaapi/qsv (e.g. "/dev/dri/renderD129" when the iGPU isn't renderD128)
 * or a CUDA index like "1" for the second nvidia card.
 *
 * Detection is process-lifetime-cached: one `ffmpeg -encoders` exec plus a
 * filesystem probe of /dev/dri and /dev/nvidia0. Both the API and the worker
 * run their own copy (separate processes, same mount, same verdict).
 *
 * Runtime policy (Immich-style "fail soft"): when a job or live transcode
 * dies with hardware acceleration active, the caller calls `reportHwFailure()`
 * — hardware is disabled for the rest of this process (a broken driver or
 * device can't take every play session down) and the failed work is retried
 * with the software path.
 */
export type HwaccelMethod = "vaapi" | "qsv" | "nvenc";

export type HwaccelRequest = "auto" | "none" | HwaccelMethod;

export interface HwaccelCapability {
  method: HwaccelMethod;
  device: string | null;
}

export interface HwaccelState {
  /** what was asked for ("auto" = detect at boot) */
  requested: HwaccelRequest;
  /** active method — "none" when nothing usable or hw got disabled */
  method: HwaccelMethod | "none";
  /** device the active method uses (null when method is "none") */
  device: string | null;
  /** everything detection found usable on this box */
  available: HwaccelCapability[];
  /** encoder names this ffmpeg build offers (from `ffmpeg -encoders`) */
  encoders: Set<string>;
  /** filter names this ffmpeg build offers (from `ffmpeg -filters`), minus the CUDA ones that failed cudaFiltersWork */
  filters: Set<string>;
  /** decoder names this ffmpeg build offers (from `ffmpeg -decoders`) — hevc_cuvid gates 10-bit HEVC decode on nvenc (see hwDecodeArgs) */
  decoders: Set<string>;
  /** true when a runtime failure flipped this process to CPU */
  disabledAfterFailure: boolean;
  /** why the resolved method was chosen (surfaced in the admin console) */
  note: string | null;
}

// Method → (profile codec → ffmpeg encoder). Detection gates the whole method
// on its h264 encoder; the others are offered when present in the build.
const HW_ENCODERS: Record<HwaccelMethod, Record<string, string>> = {
  vaapi: { h264: "h264_vaapi", hevc: "hevc_vaapi", vp9: "vp9_vaapi", av1: "av1_vaapi" },
  qsv: { h264: "h264_qsv", hevc: "hevc_qsv", vp9: "vp9_qsv", av1: "av1_qsv" },
  nvenc: { h264: "h264_nvenc", hevc: "hevc_nvenc", av1: "av1_nvenc" },
};

// Priority for "auto": nvenc is the most capable, qsv slightly ahead of vaapi
// on Intel (libvpl dispatch on top of vaapi), vaapi the cross-vendor floor.
// On an AMD-only box vaapi is the only survivor anyway.
const AUTO_PRIORITY: HwaccelMethod[] = ["nvenc", "qsv", "vaapi"];

const GATE_ENCODER: Record<HwaccelMethod, string> = {
  vaapi: "h264_vaapi",
  qsv: "h264_qsv",
  nvenc: "h264_nvenc",
};

let cached: HwaccelState | null = null;
let disabledAt: number | null = null;
// A runtime hwaccel failure is often transient (e.g. losing a race for the
// GPU's own limited concurrent-encode-session cap against another process's
// background work, not a genuinely broken driver/device) — permanently
// disabling for the rest of this process's uptime turns one contention blip
// into every later session silently running slow CPU-only encoding until
// restart. Retry detection after a cooldown instead; a still-broken device
// just gets disabled again for another window.
const HW_RETRY_COOLDOWN_MS = 5 * 60 * 1000;

function envRequest(): HwaccelRequest {
  const value = process.env.HOKAGO_HWACCEL ?? "auto";
  if (value === "none" || value === "vaapi" || value === "qsv" || value === "nvenc") return value;
  return "auto";
}

function envDeviceOverride(): string | null {
  return process.env.HOKAGO_HWACCEL_DEVICE?.trim() ? process.env.HOKAGO_HWACCEL_DEVICE : null;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** First usable render node (renderD128 by default — the iGPU/best decoder). */
async function renderNode(): Promise<string | null> {
  const dir = "/dev/dri";
  if (!(await exists(dir))) return null;
  try {
    const nodes = (await readdir(dir)).filter((n) => /^renderD\d+$/.test(n)).sort();
    return nodes.length > 0 ? path.join(dir, nodes[0]!) : null;
  } catch {
    return null;
  }
}

/** Encoder names offered by this ffmpeg build — folded into the cached state. */
function readEncoders(): Promise<Set<string>> {
  return new Promise((resolve, reject) => {
    execFile("ffmpeg", ["-hide_banner", "-encoders"], { maxBuffer: 4 * 1024 * 1024, timeout: 15_000 }, (err, stdout) => {
      if (err) return reject(err);
      const encoders = new Set<string>();
      for (const line of stdout.split("\n")) {
        const match = /^.{7}\s+(\S+)/.exec(line);
        if (match && !match[1]!.startsWith("=")) encoders.add(match[1]!);
      }
      resolve(encoders);
    });
  });
}

/** Filter names offered by this ffmpeg build — e.g. scale_cuda, which gates the full-GPU nvenc path (filters.ts). */
function readFilters(): Promise<Set<string>> {
  return new Promise((resolve, reject) => {
    execFile("ffmpeg", ["-hide_banner", "-filters"], { maxBuffer: 4 * 1024 * 1024, timeout: 15_000 }, (err, stdout) => {
      if (err) return reject(err);
      const filters = new Set<string>();
      for (const line of stdout.split("\n")) {
        const match = /^.{7}\s+(\S+)/.exec(line);
        if (match && !match[1]!.startsWith("=")) filters.add(match[1]!);
      }
      resolve(filters);
    });
  });
}

/**
 * Decoder names offered by this ffmpeg build — e.g. hevc_cuvid, the explicit
 * NVIDIA decoder 10-bit HEVC needs (see hwDecodeArgs). `--enable-cuvid` (decoders) and `--enable-nvenc`
 * (encoders) are independent ffmpeg configure flags — a build can have nvenc
 * without cuvid, so this can't be inferred from `encoders` the way the
 * residual path already correctly doesn't infer scale_npp from nvenc either.
 */
function readDecoders(): Promise<Set<string>> {
  return new Promise((resolve, reject) => {
    execFile("ffmpeg", ["-hide_banner", "-decoders"], { maxBuffer: 4 * 1024 * 1024, timeout: 15_000 }, (err, stdout) => {
      if (err) return reject(err);
      const decoders = new Set<string>();
      for (const line of stdout.split("\n")) {
        const match = /^.{7}\s+(\S+)/.exec(line);
        if (match && !match[1]!.startsWith("=")) decoders.add(match[1]!);
      }
      resolve(decoders);
    });
  });
}

/** Creates the CUDA device "cu", so that decoder, uploads and filters share one: overlay_cuda needs both inputs on it. */
export function cudaDeviceArgs(state: Pick<HwaccelState, "device">): string[] {
  return ["-init_hw_device", `cuda=cu:${state.device ?? 0}`, "-filter_hw_device", "cu"];
}

/**
 * Runs one 10-bit frame and a subtitle through the CUDA filters. A build can
 * list them on a driver that can't run them, and finding that out during
 * playback would turn the GPU off for everyone (reportHwFailure). No encode
 * here, so a busy GPU encoder can't fail the check.
 */
function cudaFiltersWork(device: string | null): Promise<boolean> {
  const args = [
    "-hide_banner", "-loglevel", "error",
    ...cudaDeviceArgs({ device }),
    "-f", "lavfi", "-i", "color=gray:s=320x180",
    "-f", "lavfi", "-i", "color=white:s=320x180",
    "-filter_complex",
    "[0:v]format=p010,hwupload,scale_cuda=w=160:h=-2:format=yuv420p[v];" +
      "[1:v]format=yuva420p,scale=160:-2,hwupload[s];" +
      "[v][s]overlay_cuda,hwdownload,format=yuv420p[out]",
    "-map", "[out]", "-frames:v", "1", "-f", "null", "-",
  ];
  return new Promise((resolve) => {
    execFile("ffmpeg", args, { timeout: 15_000 }, (err) => {
      if (err) console.warn(`hwaccel: CUDA filters failed their check, using CPU filters instead (${err.message.slice(-300)})`);
      resolve(!err);
    });
  });
}

/**
 * Picks the device for a capability: the env override when set (validated to
 * exist for vaapi/qsv), else the detected node. For nvenc an override is a
 * CUDA index; with no override the driver's default device 0 is used — a
 * nvenc capability was already gated on /dev/nvidia0 existing, so "no
 * device" must never reject it (that silently demoted auto to qsv/vaapi).
 */
async function deviceFor(cap: HwaccelCapability, override: string | null): Promise<string | null> {
  if (cap.method === "nvenc") return override ?? "0";
  const device = override ?? cap.device;
  if (device === null) return null;
  return (await exists(device)) ? device : null;
}

async function detect(): Promise<HwaccelState> {
  const [encoders, filters, decoders, node, nvidia0] = await Promise.all([
    readEncoders(),
    readFilters(),
    readDecoders(),
    renderNode(),
    exists("/dev/nvidia0"),
  ]);

  const capabilities: HwaccelCapability[] = [];
  if (node && encoders.has(GATE_ENCODER.vaapi)) capabilities.push({ method: "vaapi", device: node });
  if (node && encoders.has(GATE_ENCODER.qsv)) capabilities.push({ method: "qsv", device: node });
  if (nvidia0 && encoders.has(GATE_ENCODER.nvenc)) capabilities.push({ method: "nvenc", device: null });

  const requested = envRequest();
  const override = envDeviceOverride();
  const reasons: string[] = [];

  let method: HwaccelMethod | "none" = "none";
  let device: string | null = null;
  let note: string | null = null;

  const pickFrom = async (candidate: HwaccelMethod, label: string): Promise<boolean> => {
    const cap = capabilities.find((c) => c.method === candidate);
    if (!cap) return false;
    const dev = await deviceFor(cap, override);
    if (dev === null) {
      reasons.push(`${candidate}: device (${override ?? cap.device}) not accessible`);
      return false;
    }
    method = candidate;
    device = dev;
    note = label;
    return true;
  };

  if (requested === "none") {
    note = "hardware acceleration disabled by config";
  } else if (capabilities.length === 0) {
    // Nothing usable in this container. For an NVIDIA host this is almost
    // always a grant problem (the host GPU exists, the container never got
    // it): nvidia-container-toolkit not installed, or the `gpus: all` line
    // in docker-compose.yml still commented out — /dev/nvidia0 then doesn't
    // exist inside the container and every title transcodes on CPU.
    note =
      "no hardware acceleration detected — using CPU (NVIDIA: install nvidia-container-toolkit and uncomment `gpus: all` in docker-compose.yml; Intel/AMD: mount /dev/dri)";
  } else if (requested === "auto") {
    for (const candidate of AUTO_PRIORITY) {
      if (await pickFrom(candidate, `auto-detected ${candidate}`)) break;
    }
    if (method === "none") note = reasons.join("; ") || "nothing usable found — using CPU";
  } else {
    if (!(await pickFrom(requested, `${requested} (configured)`))) {
      note = reasons.length > 0 ? reasons.join("; ") : `${requested} requested but not usable on this host — using CPU`;
    }
  }

  // The cast undoes narrowing: TypeScript doesn't see pickFrom assign `method`.
  if ((method as HwaccelRequest) === "nvenc" && filters.has("scale_cuda") && !(await cudaFiltersWork(device))) {
    filters.delete("scale_cuda");
    filters.delete("overlay_cuda");
  }

  return { requested, method, device, available: capabilities, encoders, filters, decoders, disabledAfterFailure: false, note };
}

/**
 * The current acceleration state, detected on first call and again once a
 * failure's cooldown is over. Call it per job instead of keeping the result:
 * a kept state stays disabled forever after a failure.
 */
export async function getHwaccel(): Promise<HwaccelState> {
  if (cached === null) {
    cached = await detect();
  } else if (cached.disabledAfterFailure && disabledAt !== null && Date.now() - disabledAt > HW_RETRY_COOLDOWN_MS) {
    // Restart the cooldown first: if detection fails too, stay on the CPU and
    // try again later.
    disabledAt = Date.now();
    cached = await detect().catch(() => cached!);
  }
  return cached;
}

/**
 * Disables hardware acceleration for this process for a cooldown window after
 * a runtime failure — a broken driver/device must not take every play session
 * down. The caller retries the failed work with the software path; the next
 * getHwaccel() call past the cooldown re-runs detection instead of staying
 * disabled for the rest of the process's uptime (see HW_RETRY_COOLDOWN_MS).
 */
export function reportHwFailure(method: HwaccelMethod, reason: string): void {
  if (cached !== null) {
    cached.method = "none";
    cached.device = null;
    cached.disabledAfterFailure = true;
    cached.note = `${method} failed at runtime (${reason}) — CPU fallback active`;
  }
  disabledAt = Date.now();
  console.warn(`hwaccel: ${method} failed at runtime (${reason}) — falling back to CPU for this process`);
}

/** True when the state resolves to active hardware acceleration. */
export function hwActive(state: HwaccelState): boolean {
  return state.method !== "none";
}

/** The source video stream, as far as picking a decoder goes. */
export interface VideoSource {
  /** ffprobe name, e.g. "hevc". */
  codec: string | null;
  bitDepth: number | null;
}

export function isHighBitDepth(source: VideoSource): boolean {
  return (source.bitDepth ?? 8) > 8;
}

/**
 * Decode-side flags placed before `-i`: hardware decode with the frames
 * downloaded to system memory, so the CPU filter chains the rest of the
 * pipeline uses (scale, tone-map, subtitles, tile) keep working unchanged.
 * Decoding is the expensive part; encode-side upload is appended separately by
 * hwEncodeFilterTail when there is one.
 *
 * High-bit-depth sources on nvenc never use `-hwaccel cuda` here (filters.ts
 * does for HEVC, but only when the frames stay on the GPU). Downloading those
 * frames as nv12 garbles the picture (seen on a P620, 2026-09): ffmpeg copies the raw P010 bytes into the
 * nv12 buffer without converting them (n7.1 hwcontext_cuda.c,
 * cuda_transfer_data). hevc_cuvid outputs honest P010 in system memory instead.
 * Without it, and for other codecs, no flags: software decode.
 *
 * AV1 is always decoded in software (dav1d). `-hwaccel` makes ffmpeg pick its
 * hardware-only AV1 decoder, which fails outright on GPUs without AV1 support,
 * the P620 included.
 */
export function hwDecodeArgs(state: HwaccelState, source: VideoSource): string[] {
  if (source.codec === "av1") return [];
  switch (state.method) {
    case "nvenc":
      if (!isHighBitDepth(source)) return ["-hwaccel", "cuda", "-hwaccel_output_format", "nv12"];
      return source.codec === "hevc" && state.decoders.has("hevc_cuvid") ? ["-c:v", "hevc_cuvid"] : [];
    case "vaapi":
    case "qsv":
      return ["-hwaccel", state.method, "-hwaccel_device", state.device!, "-hwaccel_output_format", "nv12"];
    default:
      return [];
  }
}

/** Encoder-init flags placed before `-i` when the output is hardware-encoded. */
export function hwEncodeInitArgs(state: HwaccelState): string[] {
  if (!hwActive(state)) return [];
  switch (state.method) {
    case "vaapi":
      return ["-init_hw_device", `vaapi=va:${state.device}`, "-filter_hw_device", "va"];
    case "qsv":
      return [
        "-init_hw_device", `vaapi=va:${state.device}`,
        "-init_hw_device", "qsv=hw@va",
        "-filter_hw_device", "hw",
      ];
    default:
      return [];
  }
}

/** Filter-chain tail that uploads frames to the hw encoder (nvenc takes system frames — none). */
export function hwEncodeFilterTail(state: HwaccelState): string[] {
  if (!hwActive(state)) return [];
  switch (state.method) {
    case "vaapi":
      return ["format=nv12", "hwupload"];
    case "qsv":
      return ["format=nv12", "hwupload=extra_hw_frames=64", "format=qsv"];
    default:
      return [];
  }
}

/**
 * Quality/speed options for the hw encoders — replaces the software
 * `-preset veryfast -crf 23`, which hardware encoders reject outright (vaapi
 * has no `-preset`, nvenc's preset names differ). Per-method equivalent:
 * vaapi CQP via `-qp`, qsv via `-global_quality`, nvenc via `-cq`. nvenc has
 * no `-crf` (ffmpeg only warns), and without `-b:v 0` its default 2 Mbps
 * average bitrate overrides the quality target. With a bitrate cap the caller
 * still pushes -maxrate/-bufsize; here only the rate-control base is set.
 */
export function hwEncodeQualityArgs(state: HwaccelState, capKbps?: number): string[] | null {
  if (!hwActive(state)) return null;
  switch (state.method) {
    case "vaapi":
      return capKbps !== undefined ? ["-b:v", `${capKbps}k`] : ["-qp", "23"];
    case "qsv":
      return capKbps !== undefined ? ["-b:v", `${capKbps}k`] : ["-global_quality", "23"];
    default:
      return ["-preset", "p5", "-rc", "vbr", "-cq", "23", "-b:v", "0"];
  }
}

/** Hardware encoder for a profile codec when one is available and compiled in, else null. */
export function hwEncoderFor(state: HwaccelState, codec: string): string | null {
  if (state.method === "none") return null;
  const encoder = HW_ENCODERS[state.method]?.[codec];
  if (!encoder || !state.encoders.has(encoder)) return null;
  return encoder;
}

/**
 * True when `encoder` is this state's own hardware encoder name. The h264
 * encoder gates whether a method is usable at all (GATE_ENCODER), but the
 * other per-codec hw encoders (hevc/vp9/av1) are compiled-in-or-not
 * independently — a box can have h264_vaapi with no hevc_vaapi. pickVideoEncoder
 * silently falls back to a *software* encoder for such a codec while
 * `HwaccelState.method` stays e.g. "vaapi" the whole time. Callers building
 * ffmpeg args must gate the encode-side hw device init / hwupload filter tail
 * on this — not on `state.method !== "none"` alone — or they feed hw-uploaded
 * frames into a software encoder that only accepts system memory, which
 * aborts the encode outright and (via the fail-soft path) disables hardware
 * acceleration for every other, otherwise-fine session on the process.
 */
export function isHwEncoder(state: HwaccelState, encoder: string): boolean {
  if (state.method === "none") return false;
  return Object.values(HW_ENCODERS[state.method]).includes(encoder);
}

/** Plain-object snapshot for the admin console / contract schemas. */
export function hwaccelStatus(state: HwaccelState): {
  requested: HwaccelRequest;
  method: HwaccelMethod | "none";
  device: string | null;
  available: HwaccelCapability[];
  disabledAfterFailure: boolean;
  note: string | null;
} {
  return {
    requested: state.requested,
    method: state.method,
    device: state.device,
    available: state.available,
    disabledAfterFailure: state.disabledAfterFailure,
    note: state.note,
  };
}