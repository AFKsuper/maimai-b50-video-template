export class ArrayBufferTarget {
  constructor();
  buffer: ArrayBuffer;
}
export interface MuxerOptions {
  target: unknown;
  video?: { codec: "avc" | "hevc" | "vp9" | "av1"; width: number; height: number; frameRate?: number };
  audio?: { codec: "aac" | "opus"; numberOfChannels: number; sampleRate: number };
  fastStart?: false | "in-memory" | "fragmented" | { expectedVideoChunks: number; expectedAudioChunks: number };
  firstTimestampBehavior?: "strict" | "offset" | "cross-track-offset";
}
export class Muxer {
  constructor(options: MuxerOptions);
  target: ArrayBufferTarget;
  addVideoChunk(chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata | null, timestamp?: number, compositionTimeOffset?: number): void;
  addAudioChunk(chunk: EncodedAudioChunk, meta?: EncodedAudioChunkMetadata | null, timestamp?: number): void;
  finalize(): void;
}
