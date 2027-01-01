import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Hls from 'hls.js';
import { apiUrl } from '../../utils/api';
import xAnimeLogo from '../../assets/x-anime-logo.webp';
import {
  AlertCircle,
  Check,
  FastForward,
  Rewind,
  Settings,
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Pause,
  Play,
  RefreshCw,
  Subtitles,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { AnimeLibraryDetail, AnimeLibraryEpisode, AnimeLibrarySeason, AnimeLibraryKey } from '../../../server/animeLibraryService';

type QualityPreset = 'auto' | '720' | '320';

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '00:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function isSafeHttps(url?: string): boolean {
  if (!url) return false;
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

function resolveMappedKeyUri(uri: string, keyMap?: Record<string, string>): string {
  const mapped = keyMap?.[uri];
  if (mapped && isSafeHttps(mapped)) return mapped;
  return uri;
}

function keyIndexFromUri(uri: string): number | null {
  try {
    const parsed = new URL(uri, window.location.href);
    for (const name of ['index', 'keyIndex', 'key', 'kid']) {
      const value = parsed.searchParams.get(name);
      if (value !== null && /^\d+$/.test(value)) return Number(value);
    }
    const match = parsed.pathname.match(/(?:^|\/)keys?[-_/](\d+)(?:\.key|\.bin)?$/i);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function libraryKeyToBuffer(hex: string): ArrayBuffer | null {
  if (!/^[a-f0-9]{32}$/i.test(hex)) return null;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes.buffer;
}

function formatEpisodeLabel(epNumber: number, rawTitle?: string): string {
  const title = (rawTitle || '').trim();
  if (!title) return `قسمت ${epNumber}`;
  const normalized = title.replace(/\s+/g, ' ');
  if (
    normalized === `قسمت ${epNumber}` ||
    normalized === `Episode ${epNumber}` ||
    normalized.startsWith(`قسمت ${epNumber} `) ||
    normalized.startsWith(`قسمت ${epNumber}:`) ||
    normalized.startsWith(`قسمت ${epNumber}-`)
  ) {
    return title;
  }
  return `قسمت ${epNumber}: ${title}`;
}

export function AnimeVideoPlayer({
  anime,
  season,
  episode,
  isWatched,
  onClose,
  onMarkWatched,
  onSelectEpisode,
}: {
  anime: AnimeLibraryDetail;
  season: AnimeLibrarySeason;
  episode: AnimeLibraryEpisode;
  isWatched: boolean;
  onClose: () => void;
  onMarkWatched: (seasonSlug: string, epNum: number) => void;
  onSelectEpisode: (ep: AnimeLibraryEpisode) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const subtitleTrackRef = useRef<HTMLTrackElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);

  const [quality, setQuality] = useState<QualityPreset>('720');
  const [levels, setLevels] = useState<Array<{ index: number; height: number }>>([]);
  const [activeResolution, setActiveResolution] = useState<string>('');
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [showSub, setShowSub] = useState(true);
  const [showSubtitleSettings, setShowSubtitleSettings] = useState(false);
  const [subtitleBottom, setSubtitleBottom] = useState(12);
  const [subtitleUrl, setSubtitleUrl] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffering, setBuffering] = useState(true);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [streamRetryKey, setStreamRetryKey] = useState(0);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [controlActivity, setControlActivity] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [volume, setVolume] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const syncFullscreen = () => setIsFullscreen(document.fullscreenElement === containerRef.current);
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, []);

  useEffect(() => {
    if (!controlsVisible || settingsOpen || streamError) return;
    const timer = window.setTimeout(() => setControlsVisible(false), 10000);
    return () => window.clearTimeout(timer);
  }, [controlsVisible, controlActivity, settingsOpen, streamError]);

  const revealControls = () => { setControlsVisible(true); setControlActivity((n) => n + 1); };

  const progressKey = `eitaaos_anime_pos_${anime.id}_${season.slug}_${episode.number}`;
  const epIndex = season.episodes.findIndex((e) => e.number === episode.number);
  const prevEp = epIndex > 0 ? season.episodes[epIndex - 1] : null;
  const nextEp = epIndex >= 0 && epIndex < season.episodes.length - 1 ? season.episodes[epIndex + 1] : null;

  const hasExplicitQualityUrls = Boolean(isSafeHttps(episode.streamUrl320) || isSafeHttps(episode.streamUrl720));
  const resolvedStreamUrl = (() => {
    const s320 = isSafeHttps(episode.streamUrl320) ? episode.streamUrl320! : '';
    const s720 = isSafeHttps(episode.streamUrl720) ? episode.streamUrl720! : '';
    const auto = isSafeHttps(episode.streamUrl) ? episode.streamUrl : '';
    if (quality === '320' && s320) return s320;
    if (quality === '720' && s720) return s720;
    return auto || s720 || s320;
  })();

  const pendingSeekRef = useRef<number | null>(null);
  const lastEpisodeKeyRef = useRef<string>('');

  const applyQuality = (hls: Hls | null, avail: Array<{ index: number; height: number }>, preset: QualityPreset) => {
    if (!hls || avail.length === 0) return;
    if (preset === 'auto') {
      hls.currentLevel = -1;
      setActiveResolution('خودکار');
      return;
    }
    const sorted = [...avail].sort((a, b) => a.height - b.height);
    if (preset === '320') {
      const target = sorted.find((l) => l.height <= 400) || sorted[0];
      hls.currentLevel = target.index;
      setActiveResolution(`${target.height}p`);
    } else {
      const target = sorted.find((l) => l.height >= 600 && l.height <= 800) || sorted[sorted.length - 1];
      hls.currentLevel = target.index;
      setActiveResolution(`${target.height}p`);
    }
  };

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const epIdentity = `${anime.id}:${season.slug}:${episode.number}`;
    if (lastEpisodeKeyRef.current === epIdentity && video.currentTime > 1) {
      pendingSeekRef.current = video.currentTime;
    } else {
      pendingSeekRef.current = null;
      lastEpisodeKeyRef.current = epIdentity;
    }

    setStreamError(null);
    setBuffering(true);
    setPlaying(false);
    if (pendingSeekRef.current === null) {
      setCurrentTime(0);
      setDuration(0);
    }
    setLevels([]);
    if (hasExplicitQualityUrls) {
      setActiveResolution(quality === '320' && episode.streamUrl320 ? '320p' : quality === '720' && episode.streamUrl720 ? '720p' : 'خودکار');
    } else {
      setActiveResolution('');
    }

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const url = resolvedStreamUrl;
    if (!isSafeHttps(url)) {
      setBuffering(false);
      setStreamError('لینک استریم مستقیم برای این قسمت ثبت نشده است. می‌توانید از پنل مدیریت → مدیریت SP لینک HTTPS (320p / 720p / HLS) خود را اضافه کنید.');
      return;
    }

    const restorePos = () => {
      try {
        const resumeAt = pendingSeekRef.current ?? Number(localStorage.getItem(progressKey) || 0);
        if (resumeAt > 2 && Number.isFinite(video.duration) && resumeAt < video.duration - 10) {
          video.currentTime = resumeAt;
        }
        pendingSeekRef.current = null;
      } catch {
        // ignore storage errors
      }
    };

    const isM3u8 = url.includes('.m3u8');
    if (isM3u8 && Hls.isSupported()) {
      let abortedForCustomKey = false;
      const failWithCustomKeyMessage = () => {
        if (abortedForCustomKey) return;
        abortedForCustomKey = true;
        setBuffering(false);
        setStreamError(
          'این قسمت روی سرور منبع با رمزنگاری اختصاصی منتشر شده و بدون کلید/پخش‌کننده اصلی مستقیماً در مرورگر قابل پخش نیست. می‌توانید زیرنویس فارسی را دریافت کنید یا از صفحه اصلی منبع مشاهده نمایید.'
        );
        if (hlsRef.current) {
          hlsRef.current.destroy();
          hlsRef.current = null;
        }
      };

      // Retry transient network/server overloads with bounded exponential backoff.
      // This avoids failing the player on a single slow response while keeping retries finite.
      const resilientLoadPolicy = {
        default: {
          maxTimeToFirstByteMs: 12000,
          maxLoadTimeMs: 30000,
          timeoutRetry: { maxNumRetry: 3, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
          errorRetry: { maxNumRetry: 4, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
        },
      };

      const libraryKeys = Array.isArray(episode.keys)
        ? [...episode.keys].filter((key): key is AnimeLibraryKey => Boolean(key && Number.isInteger(key.index) && /^[a-f0-9]{32}$/i.test(key.hex))).sort((a, b) => a.index - b.index)
        : [];
      const keyUriIndexes = new Map<string, number>();
      const usedKeyIndexes = new Set<number>();
      const LibraryKeyLoader = class extends Hls.DefaultConfig.loader {
        load(context: any, config: any, callbacks: any) {
          const decryptData = context.type === 'key' ? context.frag?.decryptdata : null;
          if (!decryptData || decryptData.method !== 'AES-128' || (decryptData.keyFormat && decryptData.keyFormat !== 'identity') || libraryKeys.length === 0) {
            super.load(context, config, callbacks);
            return;
          }

          const uri = String(context.url || '');
          let index = keyUriIndexes.get(uri) ?? keyIndexFromUri(uri);
          if (index === null || !libraryKeys.some((key) => key.index === index)) {
            const nextKey = libraryKeys.find((key) => !usedKeyIndexes.has(key.index)) || libraryKeys[0];
            index = nextKey.index;
          }
          keyUriIndexes.set(uri, index);
          usedKeyIndexes.add(index);
          const record = libraryKeys.find((key) => key.index === index);
          const data = record ? libraryKeyToBuffer(record.hex) : null;
          if (!data) {
            callbacks.onError({ code: 404, text: `Library AES-128 key ${index} is missing or invalid` }, context, null, this.stats);
            return;
          }

          const stats = this.stats;
          const now = performance.now();
          stats.aborted = false;
          stats.loaded = data.byteLength;
          stats.total = data.byteLength;
          stats.chunkCount = 1;
          stats.loading.start = now;
          stats.loading.first = now;
          stats.loading.end = now;
          stats.parsing.start = now;
          stats.parsing.end = now;
          stats.buffering.start = now;
          stats.buffering.first = now;
          stats.buffering.end = now;
          callbacks.onSuccess({ url: uri, data, code: 200, text: 'OK' }, stats, context, null);
        }
      };

      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        maxBufferLength: 45,
        maxMaxBufferLength: 90,
        backBufferLength: 30,
        startFragPrefetch: true,
        ...(libraryKeys.length ? { loader: LibraryKeyLoader } : {}),
        keyLoadPolicy: resilientLoadPolicy,
        manifestLoadPolicy: resilientLoadPolicy,
        playlistLoadPolicy: resilientLoadPolicy,
        fragLoadPolicy: resilientLoadPolicy,
        xhrSetup: (xhr, reqUrl) => {
          if (!reqUrl) return;
          const mappedUrl = resolveMappedKeyUri(reqUrl, Array.isArray(episode.keys) ? undefined : episode.keys);
          if (mappedUrl !== reqUrl) {
            // hls.js has already opened the original URI; reopen it against the site's HTTPS key endpoint.
            xhr.open('GET', mappedUrl, true);
            return;
          }
          if (!mappedUrl.startsWith('https://') && !mappedUrl.startsWith('http://')) {
            failWithCustomKeyMessage();
            throw new Error('unsupported-key-uri');
          }
        },
      });
      hlsRef.current = hls;

      hls.loadSource(url);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
        if (abortedForCustomKey) return;
        const avail = data.levels
          .map((lvl, index) => ({ index, height: lvl.height || 0 }))
          .filter((l) => l.height > 0);
        setLevels(avail);
        applyQuality(hls, avail, quality);
        setBuffering(false);
        restorePos();
        video.play().catch(() => {
          setPlaying(false);
        });
      });

      hls.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
        if (abortedForCustomKey) return;
        const hasUnsupportedKey = data.details.fragments?.some((f) => {
          const keyUri = f.decryptdata?.uri;
          const isLibraryAesKey = Boolean(
            libraryKeys.length && f.decryptdata?.method === 'AES-128' &&
            (!f.decryptdata?.keyFormat || f.decryptdata.keyFormat === 'identity')
          );
          return Boolean(keyUri && !isSafeHttps(resolveMappedKeyUri(keyUri, Array.isArray(episode.keys) ? undefined : episode.keys)) && !isLibraryAesKey);
        });
        if (hasUnsupportedKey) {
          failWithCustomKeyMessage();
        }
      });

      hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
        if (abortedForCustomKey) return;
        const lvl = hls.levels[data.level];
        if (lvl?.height) setActiveResolution(`${lvl.height}p`);
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (abortedForCustomKey || !data.fatal) return;
        setBuffering(false);
        if (data.details === Hls.ErrorDetails.KEY_LOAD_ERROR) {
          setStreamError('دریافت اطلاعات پخش از سرور ناموفق بود. ممکن است ترافیک سرور زیاد باشد؛ لطفاً کمی بعد دوباره تلاش کنید.');
          hls.destroy();
          hlsRef.current = null;
          return;
        }
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          setStreamError(
            'ترافیک سرور منبع زیاد است یا اتصال موقتاً در دسترس نیست. لطفاً چند لحظه صبر کنید و دوباره تلاش کنید.'
          );
        } else {
          setStreamError('پخش مستقیم این قسمت در مرورگر با خطا مواجه شد.');
        }
        hls.destroy();
        hlsRef.current = null;
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl') || !isM3u8) {
      video.src = url;
      video.addEventListener('loadedmetadata', () => {
        setBuffering(false);
        restorePos();
        video.play().catch(() => setPlaying(false));
      }, { once: true });
      video.addEventListener('error', () => {
        setBuffering(false);
        setStreamError('پخش مستقیم این قسمت در مرورگر امکان‌پذیر نشد.');
      }, { once: true });
    } else {
      setBuffering(false);
      setStreamError('مرورگر شما از پخش فرمت HLS پشتیبانی نمی‌کند.');
    }

    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      video.removeAttribute('src');
    };
  }, [resolvedStreamUrl, progressKey, anime.id, season.slug, episode.number, episode.keys, streamRetryKey]);

  useEffect(() => {
    if (!hasExplicitQualityUrls) {
      applyQuality(hlsRef.current, levels, quality);
    }
  }, [quality, levels, hasExplicitQualityUrls]);

  // Rewrite the visible source credit while preserving subtitle cue timing and format.
  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setSubtitleUrl(null);
    if (!isSafeHttps(episode.subtitleFa)) return;
    fetch(apiUrl(`/api/anime/subtitle?url=${encodeURIComponent(episode.subtitleFa)}`))
      .then((response) => {
        if (!response.ok) throw new Error('subtitle-fetch-failed');
        return response.text();
      })
      .then((body) => {
        if (cancelled) return;
        const progressiveCredits: Record<string, string> = {
          'ا': 'X', 'ان': 'X ', 'انی': 'X A', 'انیم': 'X An',
          'انیمه': 'X Ani', 'انیمه ': 'X Anim', 'انیمه ن': 'X Anime',
          'انیمه نی': 'X Anime', 'انیمه نین': 'X Anime',
          'انیمه نینج': 'X Anime', 'انیمه نینجا': 'X Anime',
        };
        const rewritten = body
          .replace(/<c\.anime-ninja-credit>([\s\S]*?)<\/c>/gi, (_match, raw: string) => {
            const key = raw.replace(/<[^>]*>/g, '');
            return `<c.anime-ninja-credit>${progressiveCredits[key] ?? (key ? 'X Anime' : '')}</c>`;
          })
          .replace(/anime[\s._-]*ninja/gi, 'X Anime');
        const blob = new Blob([rewritten], { type: 'text/vtt;charset=utf-8' });
        objectUrl = URL.createObjectURL(blob);
        setSubtitleUrl(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setSubtitleUrl(episode.subtitleFa || null);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [episode.subtitleFa]);

  useEffect(() => {
    const trackElement = subtitleTrackRef.current;
    const track = trackElement?.track;
    if (!track || !trackElement) return;
    track.mode = showSub ? 'showing' : 'hidden';
    const applyPosition = () => {
      const cues = track.cues;
      if (!cues) return;
      for (let i = 0; i < cues.length; i += 1) {
        const cue = cues[i] as VTTCue;
        cue.snapToLines = false;
        cue.line = Math.max(55, Math.min(96, 100 - subtitleBottom));
        cue.position = 50;
        cue.align = 'center';
      }
    };
    applyPosition();
    track.addEventListener('cuechange', applyPosition);
    trackElement.addEventListener('load', applyPosition);
    return () => {
      track.removeEventListener('cuechange', applyPosition);
      trackElement.removeEventListener('load', applyPosition);
    };
  }, [showSub, subtitleBottom, subtitleUrl, episode.subtitleFa]);

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v || streamError) return;
    if (v.paused) {
      v.play().catch(() => {});
    } else {
      v.pause();
    }
  };

  const skipBy = (seconds: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = Math.max(0, Math.min(v.duration || Number.MAX_SAFE_INTEGER, v.currentTime + seconds));
    setCurrentTime(v.currentTime);
    revealControls();
  };

  const changePlaybackRate = (rate: number) => {
    if (videoRef.current) videoRef.current.playbackRate = rate;
    setPlaybackRate(rate);
    setSettingsOpen(false);
    revealControls();
  };

  const changeVolume = (nextVolume: number) => {
    const v = videoRef.current;
    if (v) { v.volume = nextVolume; v.muted = nextVolume === 0; }
    setVolume(nextVolume);
    setMuted(nextVolume === 0);
  };

  const toggleMute = () => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setMuted(v.muted);
    if (!v.muted && v.volume === 0) { v.volume = 1; setVolume(1); }
  };

  const toggleFullscreen = () => {
    const el = containerRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      el.requestFullscreen?.().catch(() => {});
    }
  };

  const handleTimeUpdate = () => {
    const v = videoRef.current;
    if (!v) return;
    setCurrentTime(v.currentTime);
    if (Number.isFinite(v.duration) && v.duration > 0) setDuration(v.duration);
    if (v.currentTime > 5 && Math.floor(v.currentTime) % 5 === 0) {
      try {
        localStorage.setItem(progressKey, String(Math.floor(v.currentTime)));
      } catch {
        // ignore
      }
    }
  };

  return createPortal(
    <div
      className={`fixed inset-0 z-[130] bg-black/90 backdrop-blur-md flex items-center justify-center ${isFullscreen ? "p-0" : "p-2 sm:p-5"}`}
      onClick={onClose}
    >
      <div
        ref={containerRef}
        onClick={(e) => e.stopPropagation()}
        className={`w-full bg-[#070b14] border border-white/15 overflow-hidden shadow-[0_30px_90px_rgba(0,0,0,0.8)] animate-os-window flex flex-col ${isFullscreen ? "h-full max-w-none max-h-none rounded-none" : "max-w-4xl rounded-[28px] max-h-[94vh]"}`}
      >
        {/* Video Viewport */}
        <div className={`relative bg-black overflow-hidden shrink-0 ${isFullscreen ? "flex-1 min-h-0" : "aspect-video"}`} onMouseMove={revealControls} onTouchStart={revealControls}>
          <video
            ref={videoRef}
            poster={episode.poster || anime.poster || undefined}
            playsInline
            crossOrigin="anonymous"
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onWaiting={() => setBuffering(true)}
            onCanPlay={() => setBuffering(false)}
            onTimeUpdate={handleTimeUpdate}
            onClick={() => { revealControls(); togglePlay(); }}
            className="w-full h-full object-contain bg-black cursor-pointer"
          >
            {isSafeHttps(episode.subtitleFa) && (
              <track
                ref={subtitleTrackRef}
                kind="subtitles"
                src={subtitleUrl || episode.subtitleFa}
                srcLang="fa"
                label="فارسی"
                default={showSub}
              />
            )}
          </video>

          {/* X Anime supplied logo watermark */}
          <img
            src={xAnimeLogo}
            alt="X Anime"
            draggable={false}
            className="absolute bottom-3 right-3 sm:bottom-4 sm:right-4 z-20 w-[76px] sm:w-[96px] md:w-[108px] h-auto object-contain pointer-events-none select-none opacity-95 drop-shadow-[0_3px_10px_rgba(0,0,0,0.85)]"
          />

          {/* Top Bar Overlay */}
          <div className={`absolute top-0 inset-x-0 z-20 p-3.5 sm:p-4 bg-gradient-to-b from-black/85 via-black/40 to-transparent flex items-start justify-between gap-3 transition-opacity duration-300 ${controlsVisible || !playing ? "opacity-100" : "opacity-0 pointer-events-none"}`}>
            <div className="min-w-0">
              <div className="text-[11px] text-amber-300 font-medium truncate">
                {anime.title} · فصل {season.seasonNumber} ({season.title})
              </div>
              <h3 className="text-sm sm:text-base font-bold text-white truncate mt-0.5">
                {formatEpisodeLabel(episode.number, episode.title)}
              </h3>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {activeResolution && !streamError && (
                <span className="px-2.5 py-1 rounded-full bg-white/15 text-[10px] font-mono-num text-white/90">
                  {activeResolution}
                </span>
              )}
              <button
                type="button"
                onClick={onClose}
                aria-label="بستن پخش‌کننده"
                className="w-9 h-9 rounded-full bg-black/55 hover:bg-black/80 text-white flex items-center justify-center transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Buffering Spinner */}
          {buffering && !streamError && (
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <div className="w-11 h-11 rounded-full border-2 border-amber-400/30 border-t-amber-400 animate-spin" />
            </div>
          )}

          {/* Friendly Fallback / Stream Error */}
          {streamError && (
            <div className="absolute inset-0 z-10 bg-black/80 backdrop-blur-sm flex items-center justify-center p-5">
              <div className="max-w-md text-center space-y-3">
                <div className="w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-400/30 text-amber-300 flex items-center justify-center mx-auto">
                  <AlertCircle className="w-6 h-6" />
                </div>
                <p className="text-xs sm:text-sm text-white/90 leading-relaxed">{streamError}</p>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setStreamError(null);
                      setBuffering(true);
                      setStreamRetryKey((key) => key + 1);
                    }}
                    className="px-3.5 py-2 rounded-xl bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/25 text-sky-100 text-xs font-bold inline-flex items-center gap-1.5"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>تلاش دوباره</span>
                  </button>
                  {isSafeHttps(episode.subtitleFa) && (
                    <a
                      href={episode.subtitleFa}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-3.5 py-2 rounded-xl bg-white/12 hover:bg-white/20 text-xs font-semibold inline-flex items-center gap-1.5"
                    >
                      <Subtitles className="w-3.5 h-3.5 text-sky-300" />
                      <span>دانلود زیرنویس فارسی</span>
                    </a>
                  )}
                </div>
              </div>
            </div>
          )}


          {/* Bottom Controls */}
          <div className={`absolute bottom-0 inset-x-0 z-20 px-3.5 sm:px-4 pb-3 pt-6 bg-gradient-to-t from-black/90 via-black/55 to-transparent space-y-2 transition-opacity duration-300 ${controlsVisible || !playing ? "opacity-100" : "opacity-0 pointer-events-none"}`}>
            <input
              type="range"
              min={0}
              max={duration || 100}
              value={Math.min(currentTime, duration || 100)}
              onChange={(e) => {
                const v = videoRef.current;
                if (!v || !duration) return;
                v.currentTime = Number(e.target.value);
                setCurrentTime(v.currentTime);
              }}
              aria-label="پیشرفت پخش قسمت"
              className="w-full accent-amber-400 h-1.5 cursor-pointer"
            />
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-white/90">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={togglePlay}
                  aria-label={playing ? 'توقف' : 'پخش'}
                  className="w-8 h-8 rounded-full bg-white text-slate-950 flex items-center justify-center shrink-0"
                >
                  {playing ? <Pause className="w-3.5 h-3.5 fill-current" /> : <Play className="w-3.5 h-3.5 fill-current ml-0.5" />}
                </button>
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-label={muted ? 'وصل صدا' : 'بی‌صدا'}
                  className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center shrink-0"
                >
                  {muted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
                </button>
                <span className="font-mono-num text-[11px] text-white/75 tabular-nums">
                  {formatTime(currentTime)} / {formatTime(duration)}
                </span>
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                <button type="button" onClick={() => skipBy(-5)} aria-label="۵ ثانیه عقب" className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 flex items-center justify-center"><Rewind className="w-4 h-4" /></button>
                <button type="button" onClick={() => skipBy(5)} aria-label="۵ ثانیه جلو" className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 flex items-center justify-center"><FastForward className="w-4 h-4" /></button>
                <div className="relative">
                  <button type="button" onClick={() => setSettingsOpen(v => !v)} aria-label="تنظیمات پخش" className={`w-8 h-8 rounded-lg flex items-center justify-center ${settingsOpen ? "bg-amber-400 text-slate-950" : "bg-white/10 hover:bg-white/20 text-white"}`}><Settings className="w-4 h-4" /></button>
                  {settingsOpen && <div onClick={e => e.stopPropagation()} className="absolute bottom-10 right-0 z-40 w-52 rounded-xl border border-white/15 bg-slate-950/95 p-3 shadow-2xl backdrop-blur-md space-y-3">
                    <div><div className="text-[11px] font-bold text-white mb-2">کیفیت تصویر</div><div className="grid grid-cols-3 gap-1">
                      {([{id:'320',label:'320p'},{id:'720',label:'720p'},{id:'auto',label:'خودکار'}] as const).map(q => <button key={q.id} type="button" onClick={() => {setQuality(q.id);setSettingsOpen(false);}} className={`py-1.5 rounded-md text-[10px] ${quality===q.id?'bg-amber-400 text-slate-950 font-bold':'bg-white/10 text-white/75'}`}>{q.label}</button>)}
                    </div></div>
                    <div><div className="text-[11px] font-bold text-white mb-2">سرعت پخش</div><div className="grid grid-cols-3 gap-1">
                      {[0.5,0.75,1,1.25,1.5,2].map(rate => <button key={rate} type="button" onClick={() => changePlaybackRate(rate)} className={`py-1.5 rounded-md text-[10px] ${playbackRate===rate?'bg-amber-400 text-slate-950 font-bold':'bg-white/10 text-white/75'}`}>{rate}x</button>)}
                    </div></div>
                    {isSafeHttps(episode.subtitleFa) && <div>
                      <div className="text-[11px] font-bold text-white mb-2">جایگاه زیرنویس</div>
                      <div className="text-[10px] text-amber-300 tabular-nums mb-1">{subtitleBottom}% از پایین</div>
                      <input
                        type="range"
                        min={4}
                        max={40}
                        step={1}
                        value={subtitleBottom}
                        onChange={(e) => setSubtitleBottom(Number(e.target.value))}
                        aria-label="ارتفاع زیرنویس از پایین تصویر"
                        className="w-full accent-amber-400"
                      />
                      <div className="flex justify-between text-[10px] text-white/50 mt-1"><span>پایین‌تر</span><span>بالاتر</span></div>
                      <button type="button" onClick={() => setSubtitleBottom(12)} className="mt-1 text-[10px] text-sky-300 hover:text-sky-200">بازنشانی جایگاه</button>
                    </div>}
                  </div>}
                </div>
                <div className="flex items-center gap-1.5 px-1">
                  <button type="button" onClick={toggleMute} aria-label={muted?'وصل صدا':'بی‌صدا'} className="text-white/80">{muted||volume===0?<VolumeX className="w-4 h-4"/>:<Volume2 className="w-4 h-4"/>}</button>
                  <input type="range" min={0} max={1} step={0.05} value={muted?0:volume} onChange={e=>changeVolume(Number(e.target.value))} aria-label="میزان صدا" className="hidden sm:block w-16 accent-amber-400"/>
                </div>
                {isSafeHttps(episode.subtitleFa) && <>
                  <button type="button" onClick={() => setShowSub(s=>!s)} title="روشن/خاموش کردن زیرنویس فارسی" className={`px-2.5 py-1.5 rounded-lg text-[11px] inline-flex items-center gap-1 ${showSub?'bg-sky-500/25 text-sky-200 border border-sky-400/40':'bg-white/10 text-white/65'}`}><Subtitles className="w-3.5 h-3.5"/><span className="hidden sm:inline">زیرنویس</span></button>
                </>}
                <button type="button" onClick={() => onMarkWatched(season.slug,episode.number)} className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 ${isWatched?'bg-emerald-500 text-white':'bg-white/10 hover:bg-emerald-500/30 text-white'}`}><Check className="w-3.5 h-3.5"/><span>{isWatched?'دیده‌شده':'ثبت'}</span></button>
                <button type="button" onClick={toggleFullscreen} aria-label="تمام‌صفحه" className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 flex items-center justify-center"><Maximize2 className="w-3.5 h-3.5"/></button>
              </div>
            </div>
          </div>
        </div>

        {/* Description + Prev/Next Episode Footer */}
        <div className={`p-4 space-y-3 border-t border-white/10 overflow-y-auto os-scroll ${isFullscreen ? "hidden" : ""}`}>
          {episode.description && (
            <p className="text-xs text-white/70 leading-relaxed">{episode.description}</p>
          )}
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              disabled={!prevEp}
              onClick={() => prevEp && onSelectEpisode(prevEp)}
              className="px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/18 disabled:opacity-35 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
            >
              <ChevronRight className="w-4 h-4" />
              <span>قسمت قبلی</span>
            </button>
            <div className="text-[11px] text-white/45 font-num">
              {epIndex + 1} از {season.episodes.length} قسمت فصل {season.seasonNumber}
            </div>
            <button
              type="button"
              disabled={!nextEp}
              onClick={() => nextEp && onSelectEpisode(nextEp)}
              className="px-3.5 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 disabled:opacity-35 text-slate-950 text-xs font-bold inline-flex items-center gap-1.5 transition-colors"
            >
              <span>قسمت بعدی</span>
              <ChevronLeft className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
