/**
 * Hardware-accelerated, frame-exact video encoding.
 *
 * This is the route that differs between environments. The Electron runtime that hosts DSH
 * ships Chromium with WebCodecs `VideoEncoder` (H.264 and VP9), so frames can be encoded one at
 * a time with explicit timestamps — no clock sampling, nothing dropped. The same plugin opened
 * in a plain browser window has no `VideoEncoder`, where the panel falls back to a preview
 * recorder and a PNG sequence.
 *
 * `encodable()` is the single place that decides which route is available, so the UI can label
 * itself honestly instead of promising output the current runtime cannot produce.
 */

/** True when this runtime can encode video frame-by-frame. */
export function encodable() {
  return typeof globalThis.VideoEncoder === 'function' && typeof globalThis.VideoFrame === 'function';
}

/**
 * Candidate codec strings, most desirable first.
 *
 * H.264 High profile at level 4.0 covers 1080p; the baseline variants keep older hardware
 * happy. VP9 is the fallback where an AVC encoder is unavailable.
 */
const CODECS = [
  { avc: true, codec: 'avc1.4d0028', label: 'H.264' },
  { avc: true, codec: 'avc1.42001f', label: 'H.264' },
  { avc: false, codec: 'vp09.00.10.08', label: 'VP9' },
  { avc: false, codec: 'vp8', label: 'VP8' },
];

/** Pick the first codec this runtime will actually accept at the requested size. */
export async function pickEncoder({ width, height, fps, bitrate }) {
  for (const candidate of CODECS) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const support = await globalThis.VideoEncoder.isConfigSupported({
        codec: candidate.codec,
        width,
        height,
        bitrate,
        framerate: fps,
      });
      if (support && support.supported) {
        return { ...candidate, config: { codec: candidate.codec, width, height, bitrate, framerate: fps } };
      }
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

/**
 * Encode frames into an MP4.
 *
 * `frames` yields `{ canvas, time }`; `time` is the exact timeline position in seconds. Because
 * every frame is timestamped explicitly from the frame index, the result is deterministic:
 * re-rendering the same scene produces the same file, and the duration is exactly the timeline.
 */
export async function encodeMp4({ muxerCtor, targetCtor, config, fps, frames, bitrate, onProgress }) {
  /*
   * `avc` is the caller's marker for which family was chosen; it must not reach configure(),
   * because VideoEncoderConfig validates every key it is given and rejects unknown ones.
   */
  const { avc, ...encoderConfig } = config;
  const muxer = new muxerCtor({
    target: new targetCtor(),
    video: { codec: avc ? 'avc' : 'vp9', width: config.width, height: config.height, frameRate: fps },
    // Both parts are needed for a fast-start file that plays while it downloads.
    fastStart: 'in-memory',
  });

  let failure = null;
  const encoder = new globalThis.VideoEncoder({
    output: (chunk, meta) => {
      /*
       * The decoder configuration (SPS/PPS for AVC) arrives as chunk metadata, not inside the
       * bitstream. Forwarding it is what lets a player decode the file at all.
       */
      muxer.addVideoChunk(chunk, meta);
    },
    error: (error) => {
      failure = error;
    },
  });
  encoder.configure({ ...encoderConfig, bitrate, latencyMode: 'quality' });
  const frameDuration = 1 / fps;
  let index = 0;
  for (const frame of frames) {
    if (failure) break;
    /* eslint-disable no-await-in-loop, no-undef */
    const videoFrame = new globalThis.VideoFrame(frame.canvas, {
      /*
       * Timestamps must be integer microseconds. Deriving them from the frame index rather than
       * accumulating floating point avoids the drift that makes long clips end early.
       */
      timestamp: Math.round(index * (1_000_000 / fps)),
      duration: Math.round(1_000_000 / fps),
    });
    // A keyframe every second keeps the file seekable without wasting bitrate.
    encoder.encode(videoFrame, { keyFrame: index % fps === 0 });
    videoFrame.close();
    index += 1;

    /*
     * Backpressure: the encoder queue is finite. Waiting when it grows keeps memory flat on long
     * renders instead of buffering every frame at once.
     */
    if (encoder.encodeQueueSize > 8) {
      await new Promise((resolve) => {
        const check = () => {
          if (encoder.encodeQueueSize <= 2) resolve();
          else setTimeout(check, 4);
        };
        check();
      });
    }
    onProgress?.(index, frameDuration);
  }

  // Flushing is mandatory: it drains the queue and finalises the bitstream.
  await encoder.flush();
  encoder.close();
  if (failure) throw failure;

  muxer.finalize();
  return muxer.target.buffer;
}
