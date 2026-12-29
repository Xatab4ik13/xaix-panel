import { mkdir, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { resolve, join } from "node:path";

const directory = resolve(process.argv[2] || "../.local/playback-media");
const renditions = [
  { id: "360p", width: 640, height: 360, fps: 30, targetBitrateMbps: 0.8 },
  { id: "720p", width: 1280, height: 720, fps: 30, targetBitrateMbps: 3 },
];
for (const rendition of renditions) {
const target = join(directory, rendition.id);
await mkdir(target, { recursive: true });
const rate = `${rendition.targetBitrateMbps * 1000}k`;
const args = ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=${rendition.width}x${rendition.height}:rate=30`,
  "-t", "60", "-an", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-profile:v", "main", "-level", "3.1",
  "-b:v", rate, "-minrate", rate, "-maxrate", rate, "-bufsize", `${rendition.targetBitrateMbps * 2000}k`, "-x264-params", "nal-hrd=cbr:force-cfr=1",
  "-g", "60", "-keyint_min", "60", "-sc_threshold", "0", "-f", "hls", "-hls_time", "2", "-hls_list_size", "0",
  "-hls_segment_filename", join(target, "segment-%03d.ts"), join(target, "source.m3u8")];
const child = spawn(process.env.FFMPEG_PATH || "ffmpeg", args, { stdio: "inherit" });
const code = await new Promise<number>((done, reject) => { child.once("error", reject); child.once("exit", code => done(code ?? 1)); });
if (code !== 0) throw new Error(`FFmpeg завершился с кодом ${code}`);
console.log(`Подготовлен собственный немой HLS-профиль ${rendition.id}30: ${target}`);
}
await writeFile(join(directory, "profiles.json"), JSON.stringify({ renditions }, null, 2) + "\n");
