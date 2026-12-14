import {
  Input, Output, ALL_FORMATS, BlobSource, BufferTarget, CanvasSink, CanvasSource, AudioBufferSink, AudioBufferSource,
  Mp4OutputFormat, QUALITY_HIGH, getFirstEncodableVideoCodec, getFirstEncodableAudioCodec,
  type InputVideoTrack, type InputAudioTrack,
} from 'mediabunny';
import { GIFEncoder, quantize, applyPalette } from 'gifenc';
import { zipSync } from 'fflate';

export interface Clip {
  file: Blob;
  name: string;
  input: Input;
  video: InputVideoTrack;
  audio: InputAudioTrack | null;
  duration: number;
  width: number;
  height: number;
  nativeFps: number;
}

export async function openClip(file: File | Blob, name = (file as File).name || 'clip'): Promise<Clip> {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const video = await input.getPrimaryVideoTrack();
  if (!video) throw new Error('This file has no video track.');
  if (!(await video.canDecode())) throw new Error('This browser can’t decode this video codec. Try an MP4 (H.264) file, or Chrome.');
  let audio = await input.getPrimaryAudioTrack();
  if (audio && !(await audio.canDecode())) audio = null;
  // The video track's own duration: the container's can run past the last frame (audio padding).
  const duration = (await video.computeDurationOrNull()) ?? (await input.computeDuration());
  let nativeFps = 30;
  try {
    const stats = await video.computePacketStats(100);
    if (stats.averagePacketRate > 0) nativeFps = stats.averagePacketRate;
  } catch { /* keep default */ }
  return { file, name, input, video, audio, duration, width: video.displayWidth, height: video.displayHeight, nativeFps };
}

/** Frame timestamps between in and out at the given sampling fps. */
export function sampleTimes(inT: number, outT: number, fps: number, max = 2000): number[] {
  const out: number[] = [];
  const step = 1 / fps;
  for (let t = inT; t < outT - 1e-6 && out.length < max; t += step) out.push(+t.toFixed(6));
  return out;
}

export async function extractFrames(clip: Clip, times: number[], maxWidth: number, onFrame: (i: number, bmp: ImageBitmap) => void, signal?: AbortSignal) {
  const w = Math.min(maxWidth, clip.width);
  const sink = new CanvasSink(clip.video, { width: Math.round(w), poolSize: 2 });
  let i = 0;
  for await (const wc of sink.canvasesAtTimestamps(times.map((t) => t + 1e-4))) {
    if (signal?.aborted) return;
    if (wc) onFrame(i, await createImageBitmap(wc.canvas));
    i++;
  }
}

// ---- Export ----

export type RenderFn = (ctx: CanvasRenderingContext2D, w: number, h: number, frame: number) => void;

export async function exportMp4(opts: {
  width: number; height: number; fps: number; frames: number; render: RenderFn;
  audio?: { clip: Clip; start: number } | null;
  onProgress?: (p: number) => void;
}): Promise<Blob> {
  const { width, height, fps, frames } = opts;
  const w = width - (width % 2), h = height - (height % 2);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

  const codec = await getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9', 'av1'], { width: w, height: h });
  if (!codec) throw new Error('This browser can’t encode video. Try a recent Chrome, Edge or Safari.');
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const videoSource = new CanvasSource(canvas, { codec, bitrate: QUALITY_HIGH, keyFrameInterval: 2 });
  output.addVideoTrack(videoSource, { frameRate: fps });

  let audioSource: AudioBufferSource | null = null;
  let audioBuffer: AudioBuffer | null = null;
  if (opts.audio?.clip.audio) {
    audioBuffer = await readAudio(opts.audio.clip.audio, opts.audio.start, frames / fps);
    if (audioBuffer) {
      const ac = await getFirstEncodableAudioCodec(['aac', 'opus'], { numberOfChannels: audioBuffer.numberOfChannels, sampleRate: audioBuffer.sampleRate });
      if (ac) {
        audioSource = new AudioBufferSource({ codec: ac, bitrate: QUALITY_HIGH });
        output.addAudioTrack(audioSource);
      }
    }
  }

  await output.start();
  for (let i = 0; i < frames; i++) {
    opts.render(ctx, w, h, i);
    await videoSource.add(i / fps, 1 / fps);
    opts.onProgress?.((i + 1) / frames);
  }
  if (audioSource && audioBuffer) await audioSource.add(audioBuffer);
  await output.finalize();
  return new Blob([(output.target as BufferTarget).buffer!], { type: 'video/mp4' });
}

async function readAudio(track: InputAudioTrack, start: number, duration: number): Promise<AudioBuffer | null> {
  const sink = new AudioBufferSink(track);
  let target: AudioBuffer | null = null;
  for await (const wb of sink.buffers(Math.max(0, start - 0.5), start + duration)) {
    const b = wb.buffer;
    target ??= new AudioBuffer({ length: Math.max(1, Math.round(duration * b.sampleRate)), numberOfChannels: Math.min(2, b.numberOfChannels), sampleRate: b.sampleRate });
    const offset = Math.round((wb.timestamp - start) * b.sampleRate);
    for (let ch = 0; ch < target.numberOfChannels; ch++) {
      const srcData = b.getChannelData(Math.min(ch, b.numberOfChannels - 1));
      const dstData = target.getChannelData(ch);
      for (let i = 0; i < srcData.length; i++) {
        const j = offset + i;
        if (j >= 0 && j < dstData.length) dstData[j] = srcData[i];
      }
    }
  }
  return target;
}

export async function exportGif(opts: { width: number; height: number; fps: number; frames: number; render: RenderFn; onProgress?: (p: number) => void }): Promise<Blob> {
  const { width: w, height: h, fps, frames } = opts;
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const gif = GIFEncoder();
  const delay = Math.round(1000 / fps);
  for (let i = 0; i < frames; i++) {
    opts.render(ctx, w, h, i);
    const { data } = ctx.getImageData(0, 0, w, h);
    const palette = quantize(data, 256);
    gif.writeFrame(applyPalette(data, palette), w, h, { palette, delay, repeat: 0 });
    opts.onProgress?.((i + 1) / frames);
    if (i % 4 === 0) await new Promise((r) => setTimeout(r));
  }
  gif.finish();
  return new Blob([gif.bytes() as BlobPart], { type: 'image/gif' });
}

export async function exportPngZip(opts: { width: number; height: number; frames: number; render: RenderFn; onProgress?: (p: number) => void }): Promise<Blob> {
  const { width: w, height: h, frames } = opts;
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const files: Record<string, Uint8Array> = {};
  for (let i = 0; i < frames; i++) {
    opts.render(ctx, w, h, i);
    const blob: Blob = await new Promise((r) => canvas.toBlob((b) => r(b!), 'image/png'));
    files[`frame_${String(i + 1).padStart(4, '0')}.png`] = new Uint8Array(await blob.arrayBuffer());
    opts.onProgress?.((i + 1) / frames);
  }
  return new Blob([zipSync(files, { level: 0 }) as BlobPart], { type: 'application/zip' });
}
