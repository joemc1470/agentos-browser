/**
 * VoxtralTTS — Text-to-speech powered by Mistral's Voxtral TTS model.
 *
 * Works with both Mistral's cloud API and self-hosted vLLM instances.
 * Zero external dependencies — uses native fetch + Buffer.
 */

import { readFileSync } from 'node:fs';
import type {
  TTSConfig,
  SpeakOptions,
  TTSResult,
  Voice,
  VoiceCreateOptions,
  AudioFormat,
} from './types.js';
import { TTSError } from './types.js';

const DEFAULT_BASE_URL = 'https://api.mistral.ai';
const DEFAULT_MODEL = 'voxtral-mini-tts-latest';
const DEFAULT_FORMAT: AudioFormat = 'mp3';
const DEFAULT_LANGUAGE = 'en';
const DEFAULT_TIMEOUT = 30_000;

export class VoxtralTTS {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly defaultVoice: string;
  private readonly defaultFormat: AudioFormat;
  private readonly defaultLanguage: string;
  private readonly timeout: number;

  constructor(config: TTSConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.MISTRAL_API_KEY ?? '';
    this.baseUrl = (config.baseUrl ?? process.env.VOXTRAL_BASE_URL ?? DEFAULT_BASE_URL)
      .replace(/\/+$/, '');
    this.defaultVoice = config.defaultVoice ?? 'vivian';
    this.defaultFormat = config.defaultFormat ?? DEFAULT_FORMAT;
    this.defaultLanguage = config.defaultLanguage ?? DEFAULT_LANGUAGE;
    this.timeout = config.timeout ?? DEFAULT_TIMEOUT;

    if (!this.apiKey && this.baseUrl === DEFAULT_BASE_URL) {
      throw new TTSError(
        'MISTRAL_API_KEY is required for Mistral cloud API. ' +
        'Set it in config, environment, or use baseUrl for self-hosted vLLM.'
      );
    }
  }

  // ── Speech Generation ────────────────────────────────────────────────────

  /**
   * Generate speech from text.
   *
   * @param text    - Text to synthesize
   * @param options - Voice, format, language overrides
   * @returns Audio buffer + metadata
   */
  async speak(text: string, options: SpeakOptions = {}): Promise<TTSResult> {
    if (!text?.trim()) {
      throw new TTSError('Text cannot be empty');
    }

    const voice = options.voice ?? this.defaultVoice;
    const format = options.format ?? this.defaultFormat;
    const language = options.language ?? this.defaultLanguage;
    const model = options.model ?? DEFAULT_MODEL;

    const body: Record<string, unknown> = {
      input: text,
      voice: voice,
      model: model,
      response_format: format,
    };
    // Only include language for non-Mistral endpoints (vLLM etc.)
    // Mistral cloud API rejects unknown fields.
    if (language && !this.baseUrl.includes('mistral.ai')) {
      body.language = language;
    }
    if (options.speed !== undefined) {
      body.speed = options.speed;
    }

    const response = await this._fetch('/v1/audio/speech', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    const contentType = response.headers.get('content-type') ?? '';

    let audioBuffer: Buffer;

    if (contentType.includes('application/json')) {
      // Mistral cloud API returns JSON with base64 audio_data
      const json = await response.json() as { audio_data?: string };
      if (!json.audio_data) {
        throw new TTSError('No audio_data in response', response.status, json);
      }
      audioBuffer = Buffer.from(json.audio_data, 'base64');
    } else {
      // vLLM / direct binary response
      const arrayBuf = await response.arrayBuffer();
      audioBuffer = Buffer.from(arrayBuf);
    }

    return {
      audio: audioBuffer,
      format,
      durationEstimate: this._estimateDuration(audioBuffer, format),
      voice,
      charCount: text.length,
    };
  }

  /**
   * Stream speech generation. Yields audio chunks as they arrive.
   *
   * @param text    - Text to synthesize
   * @param options - Voice, format, language overrides
   */
  async *speakStream(text: string, options: SpeakOptions = {}): AsyncGenerator<Buffer> {
    if (!text?.trim()) {
      throw new TTSError('Text cannot be empty');
    }

    const voice = options.voice ?? this.defaultVoice;
    const format = options.format ?? this.defaultFormat;
    const language = options.language ?? this.defaultLanguage;
    const model = options.model ?? DEFAULT_MODEL;

    const body: Record<string, unknown> = {
      input: text,
      voice: voice,
      model: model,
      response_format: format === 'pcm' ? 'pcm' : format,
      stream: true,
    };
    // Only include language for non-Mistral endpoints (vLLM etc.)
    if (language && !this.baseUrl.includes('mistral.ai')) {
      body.language = language;
    }
    if (options.speed !== undefined) {
      body.speed = options.speed;
    }

    const response = await this._fetch('/v1/audio/speech', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    const contentType = response.headers.get('content-type') ?? '';

    if (contentType.includes('text/event-stream')) {
      // SSE streaming
      const reader = response.body?.getReader();
      if (!reader) throw new TTSError('No response body for streaming');

      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const data = line.slice(6).trim();
            if (data === '[DONE]') return;

            try {
              const parsed = JSON.parse(data) as { audio_data?: string; delta?: string };
              const b64 = parsed.audio_data ?? parsed.delta;
              if (b64) {
                yield Buffer.from(b64, 'base64');
              }
            } catch {
              // Skip unparseable SSE chunks
            }
          }
        }
      }
    } else {
      // Non-streaming fallback: yield the whole buffer
      const arrayBuf = await response.arrayBuffer();
      yield Buffer.from(arrayBuf);
    }
  }

  // ── Voice Management ─────────────────────────────────────────────────────

  /**
   * Create a custom voice from an audio sample.
   *
   * @param name        - Display name
   * @param audioSample - Audio buffer or path to audio file
   * @param options     - Additional voice metadata
   */
  async createVoice(
    name: string,
    audioSample: Buffer | string,
    options: VoiceCreateOptions = {}
  ): Promise<Voice> {
    let sampleB64: string;
    let sampleFilename: string | undefined;

    if (typeof audioSample === 'string') {
      // Path to file
      const buf = readFileSync(audioSample);
      sampleB64 = buf.toString('base64');
      sampleFilename = audioSample.split('/').pop();
    } else {
      sampleB64 = audioSample.toString('base64');
    }

    const body: Record<string, unknown> = {
      name,
      sample_audio: sampleB64,
    };
    if (sampleFilename) body.sample_filename = sampleFilename;
    if (options.slug) body.slug = options.slug;
    if (options.languages) body.languages = options.languages;
    if (options.gender) body.gender = options.gender;
    if (options.age !== undefined) body.age = options.age;
    if (options.tags) body.tags = options.tags;

    const response = await this._fetch('/v1/audio/voices', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    const json = await response.json() as Record<string, unknown>;
    return this._parseVoice(json);
  }

  /**
   * List all available voices.
   */
  async listVoices(): Promise<Voice[]> {
    const response = await this._fetch('/v1/audio/voices', { method: 'GET' });
    const json = await response.json() as { data?: Record<string, unknown>[] } | Record<string, unknown>[];

    const items = Array.isArray(json) ? json : (json.data ?? []);
    return items.map((v) => this._parseVoice(v as Record<string, unknown>));
  }

  /**
   * Get a specific voice by ID.
   */
  async getVoice(voiceId: string): Promise<Voice> {
    const response = await this._fetch(`/v1/audio/voices/${voiceId}`, { method: 'GET' });
    const json = await response.json() as Record<string, unknown>;
    return this._parseVoice(json);
  }

  /**
   * Delete a custom voice.
   */
  async deleteVoice(voiceId: string): Promise<void> {
    await this._fetch(`/v1/audio/voices/${voiceId}`, { method: 'DELETE' });
  }

  // ── Internal ─────────────────────────────────────────────────────────────

  private async _fetch(path: string, init: RequestInit): Promise<Response> {
    const url = `${this.baseUrl}${path}`;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.apiKey ? { 'Authorization': `Bearer ${this.apiKey}` } : {}),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetch(url, {
        ...init,
        headers: { ...headers, ...(init.headers as Record<string, string> ?? {}) },
        signal: controller.signal,
      });

      if (!response.ok) {
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          body = await response.text().catch(() => undefined);
        }
        throw new TTSError(
          `Voxtral API error: ${response.status} ${response.statusText}`,
          response.status,
          body
        );
      }

      return response;
    } catch (err) {
      if (err instanceof TTSError) throw err;
      if ((err as Error).name === 'AbortError') {
        throw new TTSError(`Request timed out after ${this.timeout}ms`);
      }
      throw new TTSError(`Network error: ${(err as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private _parseVoice(raw: Record<string, unknown>): Voice {
    return {
      id: String(raw.id ?? raw.voice_id ?? ''),
      name: String(raw.name ?? ''),
      slug: raw.slug as string | undefined,
      languages: raw.languages as string[] | undefined,
      gender: raw.gender as string | undefined,
      age: raw.age as number | undefined,
      tags: raw.tags as string[] | undefined,
      createdAt: raw.created_at as string | undefined,
    };
  }

  /**
   * Rough duration estimate from buffer size and format.
   * Not exact — just for metadata/logging.
   */
  private _estimateDuration(buf: Buffer, format: AudioFormat): number | undefined {
    const bytes = buf.byteLength;
    switch (format) {
      case 'wav':
        // 16-bit 24kHz mono = 48000 bytes/sec
        return bytes / 48_000;
      case 'pcm':
        // float32 24kHz = 96000 bytes/sec
        return bytes / 96_000;
      case 'mp3':
        // ~128kbps = 16000 bytes/sec
        return bytes / 16_000;
      case 'opus':
        // ~64kbps = 8000 bytes/sec
        return bytes / 8_000;
      case 'flac':
        // ~700kbps for speech = 87500 bytes/sec
        return bytes / 87_500;
      default:
        return undefined;
    }
  }
}
