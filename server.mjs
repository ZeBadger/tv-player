import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createReadStream, existsSync, statSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

// Prefix every log line with an ISO-8601 timestamp so logs are useful
// whether viewed via `docker logs`, `npm start`, or a log aggregator.
{
  const ts = () => new Date().toISOString();
  const wrap = (fn) => (...args) => fn(ts(), ...args);
  console.log = wrap(console.log.bind(console));
  console.warn = wrap(console.warn.bind(console));
  console.error = wrap(console.error.bind(console));
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const distDir = join(__dirname, 'dist');

const port = Number(process.env.PORT ?? 80);
const hdhomerunHost = process.env.HDHOMERUN_HOST ?? '192.168.0.49';
const apiBase = `http://${hdhomerunHost}`;
const streamBase = `http://${hdhomerunHost}:5004`;
const transcodePreset = process.env.TRANSCODE_PRESET ?? 'ultrafast';
const transcodeScale = process.env.TRANSCODE_SCALE ?? "'min(iw,960)':-2";
const transcodeFps = process.env.TRANSCODE_FPS ?? '25';
const transcodeVideoBitrate = process.env.TRANSCODE_VIDEO_BITRATE ?? '1800k';
const transcodeVideoMaxrate = process.env.TRANSCODE_VIDEO_MAXRATE ?? '2200k';
const transcodeVideoBufsize = process.env.TRANSCODE_VIDEO_BUFSIZE ?? '4400k';
const transcodeAudioBitrate = process.env.TRANSCODE_AUDIO_BITRATE ?? '96k';

const transcodeProfiles = {
  quality: {
    preset: process.env.TRANSCODE_QUALITY_PRESET ?? 'slow',
    scale: process.env.TRANSCODE_QUALITY_SCALE ?? "'min(iw,1280)':-2",
    fps: process.env.TRANSCODE_QUALITY_FPS ?? '25',
    videoBitrate: process.env.TRANSCODE_QUALITY_VIDEO_BITRATE ?? '2600k',
    videoMaxrate: process.env.TRANSCODE_QUALITY_VIDEO_MAXRATE ?? '3200k',
    videoBufsize: process.env.TRANSCODE_QUALITY_VIDEO_BUFSIZE ?? '6400k',
    audioBitrate: process.env.TRANSCODE_QUALITY_AUDIO_BITRATE ?? '128k',
  },
  balanced: {
    preset: transcodePreset,
    scale: transcodeScale,
    fps: transcodeFps,
    videoBitrate: transcodeVideoBitrate,
    videoMaxrate: transcodeVideoMaxrate,
    videoBufsize: transcodeVideoBufsize,
    audioBitrate: transcodeAudioBitrate,
  },
  low: {
    preset: process.env.TRANSCODE_LOW_PRESET ?? 'veryfast',
    scale: process.env.TRANSCODE_LOW_SCALE ?? "'min(iw,640)':-2",
    fps: process.env.TRANSCODE_LOW_FPS ?? '25',
    videoBitrate: process.env.TRANSCODE_LOW_VIDEO_BITRATE ?? '900k',
    videoMaxrate: process.env.TRANSCODE_LOW_VIDEO_MAXRATE ?? '1200k',
    videoBufsize: process.env.TRANSCODE_LOW_VIDEO_BUFSIZE ?? '2400k',
    audioBitrate: process.env.TRANSCODE_LOW_AUDIO_BITRATE ?? '64k',
  },
};
const ffprobeTimeoutMs = Number(process.env.FFPROBE_TIMEOUT_MS ?? 10000);
const ffmpegStartTimeoutMs = Number(process.env.FFMPEG_START_TIMEOUT_MS ?? 12000);
const ffmpegIdleTimeoutMs = Number(process.env.FFMPEG_IDLE_TIMEOUT_MS ?? 25000);
const maxConcurrentStreamsRaw = Number(process.env.MAX_CONCURRENT_STREAMS ?? 1);
const maxConcurrentStreams = Number.isFinite(maxConcurrentStreamsRaw) && maxConcurrentStreamsRaw >= 1
  ? Math.floor(maxConcurrentStreamsRaw)
  : 1;
// How long to wait after killing the previous ffmpeg before starting the next
// one, to give the HDHomeRun time to release the tuner slot.
const tunerReleaseDelayMs = Number(process.env.TUNER_RELEASE_DELAY_MS ?? 300);
const tunerSwitchCooldownMs = Math.max(0, Number(process.env.TUNER_SWITCH_COOLDOWN_MS ?? 350));
const tunerSwitchStateTtlMs = Math.max(1000, Number(process.env.TUNER_SWITCH_STATE_TTL_MS ?? 5 * 60 * 1000));

// EPG configuration (allow runtime updates)
const defaultSidecarEpgSourceUrl = 'http://iptv-epg:3000/guide.xml';
const epgChannelsFilePath = join(__dirname, 'epg', 'channels.xml');
const epgGuideFilePath = join(__dirname, 'epg', 'guide.xml');
const iptvOrgTreeUrl = 'https://api.github.com/repos/iptv-org/epg/git/trees/master?recursive=1';
const iptvOrgRawBaseUrl = 'https://raw.githubusercontent.com/iptv-org/epg/master/';
const iptvOrgChannelListCacheTtlMs = 6 * 3600 * 1000;
const dockerCliCommand = process.env.DOCKER_CLI_COMMAND ?? 'docker';
const epgSidecarServiceName = process.env.EPG_SIDECAR_SERVICE_NAME ?? 'iptv-epg';
let epgSourceUrl = process.env.EPG_SOURCE_URL ?? null;
const epgCacheDir = process.env.EPG_CACHE_DIR ?? '/tmp/epg';
const epgRefreshIntervalHours = Number(process.env.EPG_REFRESH_INTERVAL_HOURS ?? 12);
const epgRetryIntervalSeconds = Number(process.env.EPG_RETRY_INTERVAL_SECONDS ?? 60);
const epgCachePath = join(epgCacheDir, 'guide.json');

const authDataDir = join(__dirname, 'data');
const authDataPath = join(authDataDir, 'auth.json');
const authSessionCookieName = 'tvp_session';
const authInitialAdminUsername = process.env.AUTH_INITIAL_ADMIN_USERNAME ?? 'admin';
const authInitialAdminToken = process.env.AUTH_INITIAL_ADMIN_TOKEN?.trim() ?? '';
const authSessionTtlSeconds = Math.max(300, Number(process.env.AUTH_SESSION_TTL_SECONDS ?? 8 * 3600));
const authRememberTtlSeconds = Math.max(3600, Number(process.env.AUTH_REMEMBER_TTL_SECONDS ?? 30 * 24 * 3600));
const authDefaultTokenTtlHoursRaw = Number(process.env.AUTH_TOKEN_TTL_HOURS ?? 0);
const authDefaultTokenTtlHours = Number.isFinite(authDefaultTokenTtlHoursRaw) && authDefaultTokenTtlHoursRaw > 0
  ? Math.max(1, authDefaultTokenTtlHoursRaw)
  : null;

// Active playback sessions managed by a bounded pool. With a limit of 1 we
// preserve the original behavior (new stream request replaces previous one).
const activePlaybackSessions = new Map();
let playbackSessionId = 0;
let playbackGate = Promise.resolve();
const recentSwitchByIp = new Map();
const streamMetrics = {
  startedAt: new Date().toISOString(),
  requests: {
    passthrough: 0,
    remux: 0,
    radio: 0,
    transcode: 0,
  },
  session: {
    opened: 0,
    rejected: 0,
    ended: 0,
    forcedTakeover: 0,
    totalDurationMs: 0,
  },
  tunerProtection: {
    cooldownApplied: 0,
    cooldownWaitTotalMs: 0,
  },
  ffmpeg: {
    started: 0,
    startTimeouts: 0,
    idleTimeouts: 0,
    startErrors: 0,
    nonZeroExits: 0,
  },
  recentErrors: [],
};

const pushStreamErrorMetric = (source, message) => {
  streamMetrics.recentErrors.push({
    at: nowIso(),
    source,
    message,
  });

  if (streamMetrics.recentErrors.length > 30) {
    streamMetrics.recentErrors.splice(0, streamMetrics.recentErrors.length - 30);
  }
};

const noteSessionEnded = (session, reason) => {
  if (!session) return;
  const durationMs = Math.max(0, Date.now() - Number(session.startedAt ?? Date.now()));
  streamMetrics.session.ended += 1;
  streamMetrics.session.totalDurationMs += durationMs;
  if (reason === 'forced_takeover') {
    streamMetrics.session.forcedTakeover += 1;
  }
};

// EPG data cache
let epgData = null;
let epgLastFetchTime = null;
let epgLastFreshTime = null;
let epgLastAttemptTime = null;
let epgLastError = null;
let epgConsecutiveFailures = 0;
let epgLastHttpStatus = null;
let lineupCache = null;
let lineupCacheAt = null;
let iptvOrgChannelListCache = null;
let iptvOrgChannelListCacheAt = 0;
let epgSidecarRebuildInProgress = false;
let epgSidecarLastRequestedAt = null;
let epgSidecarLastRestartedAt = null;
let epgSidecarLastError = null;
let epgSidecarLastContainerName = null;

const lineupCacheTtlMs = Number(process.env.LINEUP_CACHE_TTL_MS ?? 60000);
const normalizedHdhrHost = new URL(`http://${hdhomerunHost}`).hostname;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const withPlaybackGate = async (task) => {
  const previousGate = playbackGate;
  let releaseGate;
  playbackGate = new Promise((resolve) => {
    releaseGate = resolve;
  });

  await previousGate;
  try {
    return await task();
  } finally {
    releaseGate();
  }
};

const releaseAllActivePlaybackLocked = async () => {
  if (activePlaybackSessions.size === 0) return false;

  const sessions = [...activePlaybackSessions.values()];
  activePlaybackSessions.clear();

  for (const session of sessions) {
    noteSessionEnded(session, 'forced_takeover');
    try {
      session.stop(true);
    } catch {
      // ignore cleanup errors during forced takeover
    }
  }

  await wait(tunerReleaseDelayMs);
  return true;
};

const acquirePlaybackSession = async (type, stop) => {
  return await withPlaybackGate(async () => {
    if (maxConcurrentStreams === 1) {
      await releaseAllActivePlaybackLocked();
    } else if (activePlaybackSessions.size >= maxConcurrentStreams) {
      streamMetrics.session.rejected += 1;
      return {
        ok: false,
        statusCode: 503,
        message: `All stream slots are in use (${activePlaybackSessions.size}/${maxConcurrentStreams})`,
        active: activePlaybackSessions.size,
        limit: maxConcurrentStreams,
      };
    }

    playbackSessionId += 1;
    const id = `session-${playbackSessionId}`;

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      void withPlaybackGate(async () => {
        const session = activePlaybackSessions.get(id);
        noteSessionEnded(session, 'completed');
        activePlaybackSessions.delete(id);
      });
    };

    activePlaybackSessions.set(id, {
      id,
      type,
      stop,
      startedAt: Date.now(),
    });
    streamMetrics.session.opened += 1;

    return {
      ok: true,
      id,
      release,
      active: activePlaybackSessions.size,
      limit: maxConcurrentStreams,
    };
  });
};

const applyTunerSwitchCooldown = async (req) => {
  if (tunerSwitchCooldownMs <= 0) return;

  const ip = getRequestIp(req);
  const now = Date.now();
  const previousAt = recentSwitchByIp.get(ip);

  if (typeof previousAt === 'number') {
    const elapsedMs = now - previousAt;
    if (elapsedMs >= 0 && elapsedMs < tunerSwitchCooldownMs) {
      const waitMs = tunerSwitchCooldownMs - elapsedMs;
      streamMetrics.tunerProtection.cooldownApplied += 1;
      streamMetrics.tunerProtection.cooldownWaitTotalMs += waitMs;
      await wait(waitMs);
    }
  }

  recentSwitchByIp.set(ip, Date.now());
  if (recentSwitchByIp.size > 512) {
    const cutoff = Date.now() - tunerSwitchStateTtlMs;
    for (const [key, stamp] of recentSwitchByIp.entries()) {
      if (stamp < cutoff) recentSwitchByIp.delete(key);
    }
  }
};

const parseProbeFps = (value) => {
  const raw = String(value ?? '').trim();
  if (!raw || raw === '0/0') return null;
  if (!raw.includes('/')) {
    const direct = Number(raw);
    return Number.isFinite(direct) && direct > 0 ? Number(direct.toFixed(2)) : null;
  }

  const [numRaw, denRaw] = raw.split('/');
  const num = Number(numRaw);
  const den = Number(denRaw);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return null;
  return Number((num / den).toFixed(2));
};

const validateProbeSourceUrl = (source) => {
  const url = new URL(String(source ?? ''));
  if (url.protocol !== 'http:') throw new Error('Only http stream URLs are supported');
  if (url.hostname !== normalizedHdhrHost) throw new Error('Probe source must target configured HDHomeRun host');
  return url.toString();
};

const probeStreamInfo = async (sourceUrl) => {
  return await new Promise((resolve, reject) => {
    const ffprobe = spawn('ffprobe', [
      '-v', 'error',
      '-print_format', 'json',
      '-show_streams',
      '-show_format',
      '-analyzeduration', '2M',
      '-probesize', '2M',
      '-i', sourceUrl,
    ]);

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timeout = setTimeout(() => {
      timedOut = true;
      if (!ffprobe.killed) ffprobe.kill('SIGKILL');
    }, ffprobeTimeoutMs);

    ffprobe.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    ffprobe.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    ffprobe.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    ffprobe.on('exit', (code) => {
      clearTimeout(timeout);

      if (timedOut) {
        reject(new Error('ffprobe timed out'));
        return;
      }

      if (code !== 0) {
        const message = stderr.trim() || `ffprobe exited with code ${code}`;
        reject(new Error(message));
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        reject(new Error('ffprobe returned invalid JSON'));
        return;
      }

      const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
      const videoStream = streams.find((s) => s?.codec_type === 'video') ?? null;
      const audioStream = streams.find((s) => s?.codec_type === 'audio') ?? null;
      const subtitleStreams = streams.filter((s) => s?.codec_type === 'subtitle');

      resolve({
        probedAt: new Date().toISOString(),
        video: videoStream
          ? {
              codec: videoStream.codec_name ?? null,
              width: Number(videoStream.width) || null,
              height: Number(videoStream.height) || null,
              fps: parseProbeFps(videoStream.avg_frame_rate ?? videoStream.r_frame_rate),
            }
          : null,
        audio: audioStream
          ? {
              codec: audioStream.codec_name ?? null,
              channels: Number(audioStream.channels) || null,
              sampleRate: Number(audioStream.sample_rate) || null,
            }
          : null,
        hasSubtitles: subtitleStreams.length > 0,
        subtitleTracks: subtitleStreams.length,
      });
    });
  });
};

const normalizeChannelName = (value) => {
  const raw = String(value ?? '').toUpperCase();
  return raw
    .replace(/\bHD\b/g, ' ')
    .replace(/\bSD\b/g, ' ')
    .replace(/\b\+1\b/g, ' PLUS1 ')
    .replace(/\s+/g, ' ')
    .trim();
};

const tokenizeChannelName = (value) => {
  return normalizeChannelName(value)
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
};

const nameMatchScore = (a, b) => {
  const na = normalizeChannelName(a);
  const nb = normalizeChannelName(b);
  if (!na || !nb) return 0;
  if (na === nb) return 100;
  if (na.includes(nb) || nb.includes(na)) return 90;

  const ta = tokenizeChannelName(a);
  const tb = tokenizeChannelName(b);
  if (ta.length === 0 || tb.length === 0) return 0;

  const setA = new Set(ta);
  const setB = new Set(tb);
  let overlap = 0;
  for (const token of setA) {
    if (setB.has(token)) overlap += 1;
  }

  const denom = Math.max(setA.size, setB.size);
  return Math.round((overlap / denom) * 70);
};

const getHdhrLineup = async () => {
  const now = Date.now();
  if (lineupCache && lineupCacheAt && now - lineupCacheAt < lineupCacheTtlMs) {
    return lineupCache;
  }

  const res = await fetch(`${apiBase}/lineup.json`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HDHomeRun lineup fetch failed: HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data)) throw new Error('HDHomeRun lineup response invalid');

  lineupCache = data;
  lineupCacheAt = now;
  return data;
};

const getIsoFromStatMs = (ms) => {
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
};

const getFileStatus = (filePath) => {
  if (!existsSync(filePath)) {
    return {
      exists: false,
      modifiedAt: null,
      sizeBytes: null,
      mtimeMs: null,
    };
  }

  const stats = statSync(filePath);
  return {
    exists: true,
    modifiedAt: getIsoFromStatMs(stats.mtimeMs),
    sizeBytes: stats.size,
    mtimeMs: stats.mtimeMs,
  };
};

const getSidecarGuideStatus = () => {
  const channelsFile = getFileStatus(epgChannelsFilePath);
  const guideFile = getFileStatus(epgGuideFilePath);
  const usingSidecar = epgSourceUrl === defaultSidecarEpgSourceUrl;

  let guideBuildState = 'manual';
  if (usingSidecar) {
    if (!channelsFile.exists) {
      guideBuildState = 'no-channels-file';
    } else if (epgSidecarRebuildInProgress) {
      guideBuildState = 'rebuilding';
    } else if (!guideFile.exists) {
      guideBuildState = 'guide-missing';
    } else if ((guideFile.mtimeMs ?? 0) < (channelsFile.mtimeMs ?? 0)) {
      guideBuildState = 'guide-stale';
    } else {
      guideBuildState = 'guide-ready';
    }
  }

  return {
    serviceName: epgSidecarServiceName,
    dockerSocketMounted: existsSync('/var/run/docker.sock'),
    rebuildInProgress: epgSidecarRebuildInProgress,
    lastRequestedAt: epgSidecarLastRequestedAt,
    lastRestartedAt: epgSidecarLastRestartedAt,
    lastError: epgSidecarLastError,
    lastContainerName: epgSidecarLastContainerName,
    guideBuildState,
    channelsFile,
    guideFile,
  };
};

const stripAnsi = (value) => String(value ?? '').replace(/\u001b\[[0-9;]*m/g, '');

const summarizeSidecarLogs = (logOutput) => {
  const lines = String(logOutput ?? '')
    .split(/\r?\n/)
    .map((line) => stripAnsi(line).trim())
    .filter(Boolean);

  const recentLines = lines.slice(-6);
  let progress = null;

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    const match = line.match(/\[(\d+)\/(\d+)\]/);
    if (!match) continue;

    const current = Number(match[1]);
    const total = Number(match[2]);
    progress = {
      current,
      total,
      percent: total > 0 ? Math.round((current / total) * 100) : null,
      line,
    };
    break;
  }

  return {
    recentLines,
    progress,
    lastLine: recentLines[recentLines.length - 1] ?? null,
  };
};

const getSidecarActivity = async () => {
  if (!existsSync('/var/run/docker.sock')) {
    return {
      available: false,
      reason: 'docker-unavailable',
      recentLines: [],
      progress: null,
      lastLine: null,
    };
  }

  try {
    const containerName = epgSidecarLastContainerName ?? await findComposeServiceContainer(epgSidecarServiceName);
    epgSidecarLastContainerName = containerName;
    const { stdout, stderr } = await runCommandCapture(dockerCliCommand, ['logs', '--tail', '80', containerName], 15000);
    const output = [stdout, stderr].filter(Boolean).join('\n');
    return {
      available: true,
      containerName,
      ...summarizeSidecarLogs(output),
    };
  } catch (err) {
    return {
      available: false,
      reason: err instanceof Error ? err.message : String(err),
      recentLines: [],
      progress: null,
      lastLine: null,
    };
  }
};

const runCommandCapture = async (command, args, timeoutMs = 30000) => {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timeout = setTimeout(() => {
      timedOut = true;
      if (!child.killed) child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    child.on('exit', (code) => {
      clearTimeout(timeout);

      if (timedOut) {
        reject(new Error(`${command} timed out`));
        return;
      }

      if (code !== 0) {
        reject(new Error(stderr.trim() || `${command} exited with code ${code}`));
        return;
      }

      resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
};

const findComposeServiceContainer = async (serviceName) => {
  const { stdout } = await runCommandCapture(dockerCliCommand, [
    'ps',
    '--filter', `label=com.docker.compose.service=${serviceName}`,
    '--format', '{{.Names}}',
  ]);

  const containerName = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? null;
  if (!containerName) {
    throw new Error(`No running container found for compose service ${serviceName}`);
  }

  return containerName;
};

const restartEpgSidecar = async () => {
  if (epgSourceUrl !== defaultSidecarEpgSourceUrl) {
    throw new Error('Sidecar rebuild is only available when the Docker sidecar source is active');
  }
  if (epgSidecarRebuildInProgress) {
    return {
      alreadyRunning: true,
      startedAt: epgSidecarLastRequestedAt,
      containerName: epgSidecarLastContainerName,
    };
  }
  if (!existsSync('/var/run/docker.sock')) {
    throw new Error('Docker control is not available in this container');
  }

  epgSidecarRebuildInProgress = true;
  epgSidecarLastRequestedAt = new Date().toISOString();
  epgSidecarLastError = null;

  try {
    const containerName = await findComposeServiceContainer(epgSidecarServiceName);
    epgSidecarLastContainerName = containerName;
    await runCommandCapture(dockerCliCommand, ['restart', containerName], 60000);
    epgSidecarLastRestartedAt = new Date().toISOString();
    return {
      alreadyRunning: false,
      startedAt: epgSidecarLastRequestedAt,
      restartedAt: epgSidecarLastRestartedAt,
      containerName,
    };
  } catch (err) {
    epgSidecarLastError = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    epgSidecarRebuildInProgress = false;
  }
};

const mimeByExt = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

const respond = (res, code, body, contentType = 'text/plain; charset=utf-8') => {
  res.writeHead(code, { 'content-type': contentType, 'cache-control': 'no-store' });
  res.end(body);
};

const fetchWithClientAbort = async (req, url) => {
  const controller = new AbortController();
  const abort = () => controller.abort();

  req.on('close', abort);

  try {
    return await fetch(url, {
      method: req.method ?? 'GET',
      signal: controller.signal,
    });
  } finally {
    req.off('close', abort);
  }
};

const proxyFetch = async (req, res, upstreamBase, prefix) => {
  const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const upstreamPath = reqUrl.pathname.slice(prefix.length) || '/';
  const upstreamUrl = new URL(upstreamPath + reqUrl.search, `${upstreamBase}/`);

  const upstreamRes = await fetchWithClientAbort(req, upstreamUrl);

  const headers = {};
  for (const [key, value] of upstreamRes.headers.entries()) {
    if (key.toLowerCase() === 'content-length') continue;
    headers[key] = value;
  }
  headers['access-control-allow-origin'] = '*';

  res.writeHead(upstreamRes.status, headers);

  if ((req.method ?? 'GET') === 'HEAD') {
    res.end();
    return;
  }

  if (!upstreamRes.body) {
    res.end();
    return;
  }

  for await (const chunk of upstreamRes.body) {
    res.write(chunk);
  }
  res.end();
};

const passthroughStream = async (req, res, prefix, requestType = 'passthrough') => {
  if (requestType === 'radio') {
    streamMetrics.requests.radio += 1;
  } else {
    streamMetrics.requests.passthrough += 1;
  }

  await applyTunerSwitchCooldown(req);

  const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const upstreamPath = reqUrl.pathname.slice(prefix.length) || '/';
  const sourceUrl = new URL(upstreamPath + reqUrl.search, `${streamBase}/`).toString();

  const controller = new AbortController();
  const slot = await acquirePlaybackSession('passthrough', () => controller.abort());
  if (!slot.ok) {
    respond(res, slot.statusCode, slot.message);
    return;
  }

  const cleanup = () => {
    controller.abort();
    slot.release();
  };
  req.on('close', cleanup);

  let upstreamRes;
  try {
    upstreamRes = await fetch(sourceUrl, { signal: controller.signal });
  } catch (err) {
    req.off('close', cleanup);
    slot.release();
    if (controller.signal.aborted) { res.end(); return; }
    pushStreamErrorMetric('passthrough_fetch', err instanceof Error ? err.message : String(err));
    respond(res, 503, 'Stream unavailable');
    return;
  }

  const headers = {};
  for (const [key, value] of upstreamRes.headers.entries()) {
    if (key.toLowerCase() === 'content-length') continue;
    headers[key] = value;
  }
  headers['access-control-allow-origin'] = '*';
  res.writeHead(upstreamRes.status, headers);

  if ((req.method ?? 'GET') === 'HEAD' || !upstreamRes.body) {
    req.off('close', cleanup);
    slot.release();
    res.end();
    return;
  }

  try {
    for await (const chunk of upstreamRes.body) {
      res.write(chunk);
    }
  } catch {
    // aborted — normal on channel switch
  } finally {
    req.off('close', cleanup);
    slot.release();
  }
  res.end();
};

const remuxStream = async (req, res) => {
  streamMetrics.requests.remux += 1;
  await applyTunerSwitchCooldown(req);

  const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const upstreamPath = reqUrl.pathname.slice('/hdhomerun-remux'.length) || '/';
  const sourceUrl = new URL(upstreamPath + reqUrl.search, `${streamBase}/`).toString();

  if ((req.method ?? 'GET') === 'HEAD') {
    res.writeHead(200, {
      'content-type': 'video/mp2t',
      'cache-control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
      'access-control-allow-origin': '*',
      connection: 'keep-alive',
    });
    res.end();
    return;
  }

  let ffmpeg = null;

  const stopFfmpeg = (force = false) => {
    if (ffmpeg && !ffmpeg.killed) {
      if (force) {
        ffmpeg.kill('SIGKILL');
      } else {
        ffmpeg.kill('SIGTERM');
        setTimeout(() => {
          if (ffmpeg && !ffmpeg.killed) ffmpeg.kill('SIGKILL');
        }, 500);
      }
    }
  };

  const slot = await acquirePlaybackSession('remux', (force) => stopFfmpeg(Boolean(force)));
  if (!slot.ok) {
    respond(res, slot.statusCode, slot.message);
    return;
  }

  streamMetrics.ffmpeg.started += 1;

  ffmpeg = spawn('ffmpeg', [
    '-hide_banner',
    '-loglevel', 'error',
    '-fflags', '+genpts+igndts+discardcorrupt',
    '-rw_timeout', '10000000',
    '-analyzeduration', '2M',
    '-probesize', '2M',
    '-i', sourceUrl,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-c:v', 'copy',
    // Keep video copy for low CPU, but normalize audio timing so overlapping
    // AAC PTS from the source does not stall browser playback.
    '-af', 'aresample=async=1000',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ac', '2',
    '-ar', '48000',
    '-f', 'mpegts',
    'pipe:1',
  ]);

  let started = false;
  let startTimer;
  let idleTimer;

  const clearWatchdogs = () => {
    if (startTimer) clearTimeout(startTimer);
    if (idleTimer) clearTimeout(idleTimer);
  };

  const armIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      console.error('[ffmpeg-remux] idle timeout, force-killing process');
      streamMetrics.ffmpeg.idleTimeouts += 1;
      pushStreamErrorMetric('ffmpeg_remux_idle_timeout', 'idle timeout');
      stopFfmpeg(true);
    }, ffmpegIdleTimeoutMs);
  };

  startTimer = setTimeout(() => {
    if (!started) {
      console.error('[ffmpeg-remux] start timeout, force-killing process');
      streamMetrics.ffmpeg.startTimeouts += 1;
      pushStreamErrorMetric('ffmpeg_remux_start_timeout', 'start timeout');
      stopFfmpeg(true);
    }
  }, ffmpegStartTimeoutMs);

  armIdleTimer();

  req.on('aborted', stopFfmpeg);
  req.on('close', stopFfmpeg);
  res.on('close', stopFfmpeg);

  ffmpeg.stderr.on('data', (chunk) => {
    console.error(`[ffmpeg-remux] ${chunk.toString().trim()}`);
  });

  ffmpeg.stdout.on('data', (chunk) => {
    if (!started) {
      started = true;
      res.writeHead(200, {
        'content-type': 'video/mp2t',
        'cache-control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
        'access-control-allow-origin': '*',
        connection: 'keep-alive',
      });
    }

    armIdleTimer();
    res.write(chunk);
  });

  ffmpeg.on('error', (err) => {
    clearWatchdogs();
    slot.release();
    streamMetrics.ffmpeg.startErrors += 1;
    pushStreamErrorMetric('ffmpeg_remux_start_error', err instanceof Error ? err.message : 'ffmpeg remux spawn error');
    if (!res.headersSent) {
      respond(res, 503, 'Remuxer failed to start');
      return;
    }
    res.end();
  });

  ffmpeg.on('exit', (code) => {
    clearWatchdogs();
    slot.release();
    if (typeof code === 'number' && code !== 0) {
      streamMetrics.ffmpeg.nonZeroExits += 1;
      pushStreamErrorMetric('ffmpeg_remux_exit', `exit code ${code}`);
    }
    if (res.writableEnded) return;

    if (!started) {
      if (!res.headersSent) {
        respond(res, 503, 'Remuxer could not open stream');
      } else {
        res.end();
      }
      return;
    }

    res.end();
  });
};

const transcodeStream = async (req, res) => {
  streamMetrics.requests.transcode += 1;
  await applyTunerSwitchCooldown(req);

  const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const upstreamPath = reqUrl.pathname.slice('/hdhomerun-transcode'.length) || '/';
  const upstreamSearchParams = new URLSearchParams(reqUrl.searchParams);
  const requestedProfile = reqUrl.searchParams.get('profile');
  const transcodeProfileName = requestedProfile === 'quality' || requestedProfile === 'low' || requestedProfile === 'balanced'
    ? requestedProfile
    : 'balanced';
  const profile = transcodeProfiles[transcodeProfileName];
  const burnCaptions = upstreamSearchParams.get('captions') === 'burn';
  upstreamSearchParams.delete('captions');
  upstreamSearchParams.delete('profile');
  const upstreamSearch = upstreamSearchParams.toString();
  const sourceUrl = new URL(upstreamPath + (upstreamSearch ? `?${upstreamSearch}` : ''), `${streamBase}/`).toString();
  // UK Freeview (DVB) carries subtitles as a separate stream, not as NTSC
  // EIA-608 embedded data. Burn-in overlays the DVB subtitle stream [0:s:0]
  // onto the scaled video. If the channel has no subtitle stream ffmpeg will
  // fail — the client then falls back to non-caption playback on retry.
  const videoMappingArgs = burnCaptions
    ? [
        '-filter_complex', `[0:v]yadif=mode=send_frame,scale=${profile.scale}[v];[0:s:0]scale=${profile.scale}[s];[v][s]overlay[out]`,
        '-map', '[out]',
        '-map', '0:a:0?',
      ]
    : [
        '-map', '0:v:0',
        '-map', '0:a:0?',
        '-vf', `yadif=mode=send_frame,scale=${profile.scale}`,
      ];

  if ((req.method ?? 'GET') === 'HEAD') {
    res.writeHead(200, {
      'content-type': 'video/mp2t',
      'cache-control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
      'access-control-allow-origin': '*',
      connection: 'keep-alive',
    });
    res.end();
    return;
  }

  let ffmpeg = null;

  const stopFfmpeg = (force = false) => {
    if (ffmpeg && !ffmpeg.killed) {
      if (force) {
        ffmpeg.kill('SIGKILL');
      } else {
        ffmpeg.kill('SIGTERM');
        setTimeout(() => {
          if (ffmpeg && !ffmpeg.killed) ffmpeg.kill('SIGKILL');
        }, 500);
      }
    }
  };

  const slot = await acquirePlaybackSession('transcode', (force) => stopFfmpeg(Boolean(force)));
  if (!slot.ok) {
    respond(res, slot.statusCode, slot.message);
    return;
  }

  streamMetrics.ffmpeg.started += 1;

  ffmpeg = spawn('ffmpeg', [
    '-hide_banner',
    '-loglevel', 'error',
    // Discard incoming DTS; genpts reconstructs PTS from frame rate.
    // Do NOT use -use_wallclock_as_timestamps: HDHomeRun delivers bursts
    // of TCP packets which would all receive the same wall-clock PTS,
    // causing the encoder to stall and produce periodic video freezes.
    '-fflags', '+genpts+igndts+discardcorrupt',
    // Fail fast on dead inputs so stale ffmpeg processes don't linger.
    '-rw_timeout', '10000000',
    '-analyzeduration', '2M',
    '-probesize', '2M',
    '-i', sourceUrl,
    ...videoMappingArgs,
    '-c:v', 'libx264',
    '-preset', profile.preset,
    '-tune', 'zerolatency',
    '-profile:v', 'main',
    '-level', '3.1',
    '-pix_fmt', 'yuv420p',
    '-r', profile.fps,
    // cfr: drop/duplicate frames as needed so output is always exactly
    // transcodeFps — keeps PTS monotonic regardless of input jitter.
    '-fps_mode', 'cfr',
    '-g', profile.fps,
    '-keyint_min', profile.fps,
    '-sc_threshold', '0',
    '-b:v', profile.videoBitrate,
    '-maxrate', profile.videoMaxrate,
    '-bufsize', profile.videoBufsize,
    // aresample async=1000: fill audio gaps by resampling rather than
    // inserting silence, preventing the occasional audio glitch.
    '-af', 'aresample=async=1000',
    '-c:a', 'aac',
    '-b:a', profile.audioBitrate,
    '-ac', '2',
    '-ar', '48000',
    '-f', 'mpegts',
    'pipe:1',
  ]);

  let started = false;
  let startTimer;
  let idleTimer;

  const clearWatchdogs = () => {
    if (startTimer) clearTimeout(startTimer);
    if (idleTimer) clearTimeout(idleTimer);
  };

  const armIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      console.error('[ffmpeg] idle timeout, force-killing process');
      streamMetrics.ffmpeg.idleTimeouts += 1;
      pushStreamErrorMetric('ffmpeg_idle_timeout', 'idle timeout');
      stopFfmpeg(true);
    }, ffmpegIdleTimeoutMs);
  };

  startTimer = setTimeout(() => {
    if (!started) {
      console.error('[ffmpeg] start timeout, force-killing process');
      streamMetrics.ffmpeg.startTimeouts += 1;
      pushStreamErrorMetric('ffmpeg_start_timeout', 'start timeout');
      stopFfmpeg(true);
    }
  }, ffmpegStartTimeoutMs);

  armIdleTimer();

  req.on('aborted', stopFfmpeg);
  req.on('close', stopFfmpeg);
  res.on('close', stopFfmpeg);

  ffmpeg.stderr.on('data', (chunk) => {
    console.error(`[ffmpeg] ${chunk.toString().trim()}`);
  });

  ffmpeg.stdout.on('data', (chunk) => {
    if (!started) {
      started = true;
      res.writeHead(200, {
        'content-type': 'video/mp2t',
        'cache-control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
        'access-control-allow-origin': '*',
        connection: 'keep-alive',
      });
    }

    armIdleTimer();
    res.write(chunk);
  });

  ffmpeg.on('error', (err) => {
    clearWatchdogs();
    slot.release();
    streamMetrics.ffmpeg.startErrors += 1;
    pushStreamErrorMetric('ffmpeg_start_error', err instanceof Error ? err.message : 'ffmpeg spawn error');
    if (!res.headersSent) {
      respond(res, 503, 'Transcoder failed to start');
      return;
    }
    res.end();
  });

  ffmpeg.on('exit', (code) => {
    clearWatchdogs();
    slot.release();
    if (typeof code === 'number' && code !== 0) {
      streamMetrics.ffmpeg.nonZeroExits += 1;
      pushStreamErrorMetric('ffmpeg_exit', `exit code ${code}`);
    }
    if (res.writableEnded) return;

    if (!started) {
      if (!res.headersSent) {
        respond(res, 503, 'Transcoder could not open stream');
      } else {
        res.end();
      }
      return;
    }

    if (code !== 0) {
      res.end();
      return;
    }

    res.end();
  });
};

const serveStatic = (req, res) => {
  const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  let pathName = reqUrl.pathname;

  if (pathName === '/') pathName = '/index.html';

  const requested = normalize(join(distDir, pathName));
  const safeRoot = normalize(distDir + '/');

  if (!requested.startsWith(safeRoot)) {
    respond(res, 403, 'Forbidden');
    return;
  }

  if (existsSync(requested) && statSync(requested).isFile()) {
    const ext = extname(requested);
    res.writeHead(200, {
      'content-type': mimeByExt[ext] ?? 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
    });
    createReadStream(requested).pipe(res);
    return;
  }

  const indexPath = join(distDir, 'index.html');
  if (existsSync(indexPath)) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    createReadStream(indexPath).pipe(res);
    return;
  }

  respond(res, 404, 'Not Found');
};

// EPG management functions
const loadEpgCache = () => {
  if (!existsSync(epgCachePath)) return null;
  try {
    const cached = JSON.parse(readFileSync(epgCachePath, 'utf-8'));
    epgLastFreshTime = cached.fetchedAt;
    return cached;
  } catch (err) {
    console.error('[epg] failed to load cache:', err.message);
    return null;
  }
};

const saveEpgCache = (data) => {
  try {
    mkdirSync(epgCacheDir, { recursive: true });
    writeFileSync(epgCachePath, JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('[epg] failed to save cache:', err.message);
  }
};

const readJsonBody = async (req) => {
  return await new Promise((resolve, reject) => {
    let body = '';

    req.on('data', (chunk) => {
      body += chunk.toString();
    });

    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });

    req.on('error', reject);
  });
};

const createId = (prefix) => `${prefix}_${randomBytes(12).toString('hex')}`;
const createOpaqueToken = () => randomBytes(24).toString('base64url');
const hashToken = (token) => createHash('sha256').update(token).digest('hex');
const nowIso = () => new Date().toISOString();

const sanitizeUsername = (value) => String(value ?? '').trim().replace(/\s+/g, ' ');

const defaultAuthStore = () => ({
  version: 1,
  users: [],
  tokens: [],
  sessions: [],
});

const loadAuthStore = () => {
  if (!existsSync(authDataPath)) return defaultAuthStore();
  try {
    const parsed = JSON.parse(readFileSync(authDataPath, 'utf-8'));
    if (!parsed || typeof parsed !== 'object') return defaultAuthStore();
    return {
      version: 1,
      users: Array.isArray(parsed.users) ? parsed.users : [],
      tokens: Array.isArray(parsed.tokens) ? parsed.tokens : [],
      sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
    };
  } catch (err) {
    console.error('[auth] failed to load auth store:', err instanceof Error ? err.message : String(err));
    return defaultAuthStore();
  }
};

let authStore = loadAuthStore();
const authUsageLog = [];
const authUsageLogMaxEntries = Math.max(100, Number(process.env.AUTH_USAGE_LOG_MAX_ENTRIES ?? 500));

const saveAuthStore = () => {
  mkdirSync(authDataDir, { recursive: true });
  writeFileSync(authDataPath, JSON.stringify(authStore, null, 2));
};

const createAuthTokenRecord = (userId, createdByUserId, ttlHours, label) => {
  const plainToken = createOpaqueToken();
  const createdAt = nowIso();
  const expiresAt = ttlHours && ttlHours > 0
    ? new Date(Date.now() + Math.max(1, ttlHours) * 3600 * 1000).toISOString()
    : null;
  const record = {
    id: createId('tok'),
    userId,
    createdByUserId,
    label: String(label ?? '').trim() || null,
    tokenHash: hashToken(plainToken),
    createdAt,
    expiresAt,
    usedAt: null,
    lastUsedAt: null,
    revokedAt: null,
  };
  authStore.tokens.push(record);
  return { record, plainToken };
};

const isTokenActive = (token, nowMs = Date.now()) => {
  if (token.revokedAt) return false;
  if (!token.expiresAt) return true;
  return Date.parse(token.expiresAt) > nowMs;
};

const bootstrapInitialAdmin = () => {
  if (authStore.users.length > 0) return;

  const adminUser = {
    id: createId('usr'),
    username: sanitizeUsername(authInitialAdminUsername) || 'admin',
    role: 'admin',
    createdAt: nowIso(),
    disabledAt: null,
  };
  authStore.users.push(adminUser);

  const token = authInitialAdminToken || createOpaqueToken();
  const bootstrapTokenRecord = {
    id: createId('tok'),
    userId: adminUser.id,
    createdByUserId: adminUser.id,
    label: 'Initial admin token',
    tokenHash: hashToken(token),
    createdAt: nowIso(),
    expiresAt: null,
    usedAt: null,
    lastUsedAt: null,
    revokedAt: null,
  };
  authStore.tokens.push(bootstrapTokenRecord);
  saveAuthStore();

  console.log('[auth] initialized admin user:', adminUser.username);
  console.log('[auth] initial admin token:', token);
  if (!authInitialAdminToken) {
    console.log('[auth] set AUTH_INITIAL_ADMIN_TOKEN to control this value explicitly.');
  }
};

const parseCookies = (cookieHeader) => {
  const cookies = {};
  const raw = String(cookieHeader ?? '');
  if (!raw) return cookies;
  for (const part of raw.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (!name) continue;
    cookies[name] = decodeURIComponent(value);
  }
  return cookies;
};

const appendSetCookie = (res, cookieValue) => {
  const existing = res.getHeader('set-cookie');
  if (!existing) {
    res.setHeader('set-cookie', cookieValue);
    return;
  }
  const next = Array.isArray(existing) ? [...existing, cookieValue] : [String(existing), cookieValue];
  res.setHeader('set-cookie', next);
};

const shouldUseSecureCookie = (req) => {
  const forced = (process.env.AUTH_COOKIE_SECURE ?? 'auto').toLowerCase();
  if (forced === 'true' || forced === '1') return true;
  if (forced === 'false' || forced === '0') return false;
  return String(req.headers['x-forwarded-proto'] ?? '').toLowerCase().includes('https');
};

const setSessionCookie = (req, res, sessionId, rememberDevice) => {
  const parts = [
    `${authSessionCookieName}=${encodeURIComponent(sessionId)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (shouldUseSecureCookie(req)) parts.push('Secure');
  if (rememberDevice) parts.push(`Max-Age=${authRememberTtlSeconds}`);
  appendSetCookie(res, parts.join('; '));
};

const clearSessionCookie = (req, res) => {
  const parts = [
    `${authSessionCookieName}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (shouldUseSecureCookie(req)) parts.push('Secure');
  appendSetCookie(res, parts.join('; '));
};

const pruneExpiredAuthRecords = () => {
  const nowMs = Date.now();
  const sessionsBefore = authStore.sessions.length;
  const tokensBefore = authStore.tokens.length;

  authStore.sessions = authStore.sessions.filter((session) => Date.parse(session.expiresAt) > nowMs);
  authStore.tokens = authStore.tokens.filter((token) => {
    if (token.revokedAt) return false;
    if (!token.expiresAt) return true;
    return Date.parse(token.expiresAt) > nowMs;
  });

  if (sessionsBefore !== authStore.sessions.length || tokensBefore !== authStore.tokens.length) {
    saveAuthStore();
  }
};

const publicUser = (user) => ({
  id: user.id,
  username: user.username,
  role: user.role,
});

const countActiveAdmins = () => authStore.users.filter((user) => user.role === 'admin' && !user.disabledAt).length;

const clearUserSessions = (userId) => {
  authStore.sessions = authStore.sessions.filter((session) => session.userId !== userId);
};

const revokeUserTokens = (userId) => {
  const revokedAt = nowIso();
  for (const token of authStore.tokens) {
    if (token.userId === userId && !token.revokedAt) {
      token.revokedAt = revokedAt;
    }
  }
};

const findAuthContext = (req) => {
  pruneExpiredAuthRecords();
  const cookies = parseCookies(req.headers.cookie);
  const sessionId = cookies[authSessionCookieName];
  if (!sessionId) return null;

  const session = authStore.sessions.find((item) => item.id === sessionId);
  if (!session) return null;

  const user = authStore.users.find((item) => item.id === session.userId && !item.disabledAt);
  if (!user) return null;

  session.lastSeenAt = nowIso();
  saveAuthStore();
  return { session, user };
};

const createSession = (userId, rememberDevice) => {
  const ttlSeconds = rememberDevice ? authRememberTtlSeconds : authSessionTtlSeconds;
  const session = {
    id: createId('ses'),
    userId,
    rememberDevice,
    createdAt: nowIso(),
    lastSeenAt: nowIso(),
    expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
  };
  authStore.sessions.push(session);
  saveAuthStore();
  return session;
};

bootstrapInitialAdmin();

const formatIptvOrgVariant = (siteSlug, fileName) => {
  const suffix = '.channels.xml';
  if (!fileName.endsWith(suffix)) return null;

  const stem = fileName.slice(0, -suffix.length);
  if (stem === siteSlug) return null;

  if (stem.startsWith(`${siteSlug}_`)) {
    return stem.slice(siteSlug.length + 1).replace(/[_-]+/g, ' ').trim() || null;
  }

  return stem.replace(/[_-]+/g, ' ').trim() || null;
};

const fetchIptvOrgChannelLists = async () => {
  const now = Date.now();
  if (iptvOrgChannelListCache && now - iptvOrgChannelListCacheAt < iptvOrgChannelListCacheTtlMs) {
    return iptvOrgChannelListCache;
  }

  const res = await fetch(iptvOrgTreeUrl, {
    headers: { 'user-agent': 'tv-player' },
    signal: AbortSignal.timeout(20000),
  });

  if (!res.ok) {
    throw new Error(`GitHub tree fetch failed: HTTP ${res.status}`);
  }

  const data = await res.json();
  const tree = Array.isArray(data?.tree) ? data.tree : [];
  const sitesBySlug = new Map();

  for (const item of tree) {
    if (!item || item.type !== 'blob' || typeof item.path !== 'string') continue;
    const match = item.path.match(/^sites\/([^/]+)\/([^/]+\.channels\.xml)$/);
    if (!match) continue;

    const [, siteSlug, fileName] = match;
    const site = sitesBySlug.get(siteSlug) ?? {
      slug: siteSlug,
      label: siteSlug,
      files: [],
    };

    site.files.push({
      name: fileName,
      path: item.path,
      rawUrl: `${iptvOrgRawBaseUrl}${item.path}`,
      variant: formatIptvOrgVariant(siteSlug, fileName),
    });

    sitesBySlug.set(siteSlug, site);
  }

  const sites = [...sitesBySlug.values()]
    .map((site) => ({
      ...site,
      fileCount: site.files.length,
      files: site.files.sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => a.slug.localeCompare(b.slug));

  iptvOrgChannelListCache = {
    generatedAt: new Date().toISOString(),
    siteCount: sites.length,
    sites,
  };
  iptvOrgChannelListCacheAt = now;

  return iptvOrgChannelListCache;
};

const applyIptvOrgChannelList = async (channelsPath) => {
  if (typeof channelsPath !== 'string' || !/^sites\/[^/]+\/[^/]+\.channels\.xml$/.test(channelsPath)) {
    throw new Error('Invalid iptv-org channel list path');
  }

  const rawUrl = `${iptvOrgRawBaseUrl}${channelsPath}`;
  const res = await fetch(rawUrl, {
    headers: { 'user-agent': 'tv-player' },
    signal: AbortSignal.timeout(30000),
  });

  if (!res.ok) {
    throw new Error(`Channel list download failed: HTTP ${res.status}`);
  }

  const xml = await res.text();
  if (!xml.includes('<channels') || !xml.includes('<channel')) {
    throw new Error('Downloaded file is not a valid iptv-org channels list');
  }

  mkdirSync(dirname(epgChannelsFilePath), { recursive: true });
  writeFileSync(epgChannelsFilePath, xml, 'utf-8');
  epgSourceUrl = defaultSidecarEpgSourceUrl;

  let rebuildStarted = false;
  let rebuildQueued = false;
  let rebuildError = null;
  let rebuildResult = null;

  try {
    rebuildResult = await restartEpgSidecar();
    rebuildStarted = !rebuildResult.alreadyRunning;
    rebuildQueued = true;
  } catch (err) {
    rebuildError = err instanceof Error ? err.message : String(err);
  }

  return {
    path: channelsPath,
    rawUrl,
    filePath: epgChannelsFilePath,
    sourceUrl: epgSourceUrl,
    rebuildStarted,
    rebuildQueued,
    rebuildError,
    rebuildResult,
  };
};

const parseXmltvDate = (value) => {
  const raw = String(value ?? '').trim();
  const match = raw.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*([+-])(\d{2})(\d{2}))?$/);
  if (!match) {
    const fallback = new Date(raw);
    return Number.isNaN(fallback.getTime()) ? null : fallback;
  }

  const [, y, mo, d, h, mi, s, sign, offH, offM] = match;
  const utcMs = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));

  if (!sign || !offH || !offM) {
    return new Date(utcMs);
  }

  const offsetMinutes = Number(offH) * 60 + Number(offM);
  const signedMinutes = sign === '+' ? offsetMinutes : -offsetMinutes;
  return new Date(utcMs - signedMinutes * 60000);
};

const decodeXmlEntities = (value) => {
  const input = String(value ?? '');
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'");
};

const parseXMLTV = (xmlContent) => {
  const channels = {};
  const programmes = [];

  // Simple regex-based parser for XMLTV (production should use xml library)
  const channelMatches = xmlContent.matchAll(/<channel id="([^"]+)"[^>]*>[\s\S]*?<display-name[^>]*>([^<]+)<\/display-name>/g);
  for (const match of channelMatches) {
    channels[match[1]] = { id: match[1], name: decodeXmlEntities(match[2]) };
  }

  const progMatches = xmlContent.matchAll(/<programme[^>]*start="([^"]+)"[^>]*stop="([^"]+)"[^>]*channel="([^"]+)"[^>]*>[\s\S]*?<title[^>]*>([^<]+)<\/title>([\s\S]*?)<\/programme>/g);
  for (const match of progMatches) {
    const descMatch = match[5].match(/<desc[^>]*>([^<]+)<\/desc>/);
    programmes.push({
      start: match[1],
      stop: match[2],
      channel: match[3],
      title: decodeXmlEntities(match[4]),
      desc: descMatch ? decodeXmlEntities(descMatch[1]) : '',
    });
  }

  return { channels, programmes, fetchedAt: new Date().toISOString() };
};

const fetchAndParseEPG = async () => {
  if (!epgSourceUrl) return null;
  epgLastAttemptTime = new Date();
  try {
    console.log('[epg] fetching from', epgSourceUrl);
    const res = await fetch(epgSourceUrl, { signal: AbortSignal.timeout(30000) });
    epgLastHttpStatus = res.status;
    if (!res.ok) {
      const statusError = new Error(`HTTP ${res.status}`);
      statusError.statusCode = res.status;
      throw statusError;
    }
    const xml = await res.text();
    
    if (!xml || xml.trim().length === 0) {
      throw new Error('Empty response from EPG source');
    }
    
    if (!xml.includes('<channel') || !xml.includes('<programme')) {
      console.warn('[epg] warning: response missing channels or programmes tags');
      console.warn('[epg] response starts with:', xml.substring(0, 200));
    }
    
    const parsed = parseXMLTV(xml);
    
    if (Object.keys(parsed.channels).length === 0) {
      console.warn('[epg] warning: no channels parsed from response');
    }
    if (parsed.programmes.length === 0) {
      console.warn('[epg] warning: no programmes parsed from response');
    }
    
    saveEpgCache(parsed);
    epgData = parsed;
    epgLastFetchTime = new Date();
    epgLastFreshTime = parsed.fetchedAt;
    epgLastError = null;
    epgConsecutiveFailures = 0;
    console.log(`[epg] fetched ${Object.keys(parsed.channels).length} channels, ${parsed.programmes.length} programmes`);
    return parsed;
  } catch (err) {
    epgConsecutiveFailures += 1;
    epgLastError = err instanceof Error ? err.message : String(err);
    if (typeof err?.statusCode === 'number') {
      epgLastHttpStatus = err.statusCode;
    }
    console.error('[epg] fetch failed:', epgLastError);
    throw err;
  }
};

const initializeEPG = async () => {
  if (!epgSourceUrl) {
    console.log('[epg] disabled (no EPG_SOURCE_URL configured)');
    return;
  }
  epgData = loadEpgCache();
  try {
    await fetchAndParseEPG();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[epg] initial fetch failed (${message}); continuing with startup`);
  }
  if (epgRefreshIntervalHours > 0) {
    setInterval(() => {
      fetchAndParseEPG().catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[epg] scheduled refresh failed (${message})`);
      });
    }, epgRefreshIntervalHours * 3600 * 1000);
  }

  if (epgRetryIntervalSeconds > 0) {
    setInterval(() => {
      // Retry more frequently while upstream guide is still building or failing.
      if (epgData && epgData.programmes && epgData.programmes.length > 0 && epgConsecutiveFailures === 0) {
        return;
      }
      fetchAndParseEPG().catch(() => {
        // Status endpoint already exposes error details; keep retry loop quiet.
      });
    }, epgRetryIntervalSeconds * 1000);
  }
};

const getRequestOrigin = (req) => {
  const protoHeader = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim();
  const proto = protoHeader || 'http';
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost').split(',')[0].trim();
  return `${proto}://${host}`;
};

const getRequestIp = (req) => {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
  if (forwarded) return forwarded;
  return req.socket?.remoteAddress ?? 'unknown';
};

const recordAuthUsage = (req, reqId, action, actor, details = {}, targetUserId = null) => {
  authUsageLog.push({
    id: createId('evt'),
    at: nowIso(),
    action,
    actor: actor
      ? { id: actor.id, username: actor.username, role: actor.role }
      : { id: null, username: 'anonymous', role: 'anonymous' },
    targetUserId,
    request: {
      method: req.method ?? 'GET',
      path: new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname,
      ip: getRequestIp(req),
      reqId,
    },
    details,
  });

  if (authUsageLog.length > authUsageLogMaxEntries) {
    authUsageLog.splice(0, authUsageLog.length - authUsageLogMaxEntries);
  }
};

const isProtectedPath = (path) => (
  path.startsWith('/hdhomerun/') ||
  path.startsWith('/hdhomerun-stream/') ||
  path.startsWith('/hdhomerun-remux/') ||
  path.startsWith('/hdhomerun-radio/') ||
  path.startsWith('/hdhomerun-transcode/') ||
  path === '/stream-info' ||
  path.startsWith('/diagnostics/') ||
  path.startsWith('/epg/')
);

createServer(async (req, res) => {
  const reqId = randomBytes(3).toString('hex');
  try {
    const method = req.method ?? 'GET';
    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const path = reqUrl.pathname;

    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
      respond(res, 405, 'Method Not Allowed');
      return;
    }

    if (method === 'GET' && path === '/health') {
      const health = { ok: true, timestamp: new Date().toISOString(), hdhomerun: 'unknown' };
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3000);
        const hdhrRes = await fetch(`${apiBase}/discover.json`, { signal: controller.signal });
        clearTimeout(timeout);
        health.hdhomerun = hdhrRes.ok ? 'ok' : `http_${hdhrRes.status}`;
        health.ok = hdhrRes.ok;
      } catch (err) {
        health.ok = false;
        health.hdhomerun = 'unreachable';
        health.error = err instanceof Error ? err.message : String(err);
      }
      respond(res, health.ok ? 200 : 503, JSON.stringify(health), 'application/json; charset=utf-8');
      return;
    }

    if (path === '/auth/me') {
      const authContext = findAuthContext(req);
      if (!authContext) {
        respond(res, 200, JSON.stringify({ authenticated: false }), 'application/json; charset=utf-8');
        return;
      }
      respond(
        res,
        200,
        JSON.stringify({ authenticated: true, user: publicUser(authContext.user) }),
        'application/json; charset=utf-8',
      );
      return;
    }

    if (method === 'POST' && path === '/auth/exchange-token') {
      try {
        const payload = await readJsonBody(req);
        const rawToken = String(payload.token ?? '').trim();
        const rememberDevice = payload.rememberDevice !== false;

        if (!rawToken) {
          recordAuthUsage(req, reqId, 'auth.exchange_token_missing', null);
          respond(res, 400, JSON.stringify({ error: 'Token is required' }), 'application/json; charset=utf-8');
          return;
        }

        const tokenHash = hashToken(rawToken);
        const tokenRecord = authStore.tokens.find((token) =>
          token.tokenHash === tokenHash &&
          isTokenActive(token));

        if (!tokenRecord) {
          recordAuthUsage(req, reqId, 'auth.exchange_token_invalid', null);
          respond(res, 401, JSON.stringify({ error: 'Token is invalid or expired' }), 'application/json; charset=utf-8');
          return;
        }

        const user = authStore.users.find((item) => item.id === tokenRecord.userId && !item.disabledAt);
        if (!user) {
          recordAuthUsage(req, reqId, 'auth.exchange_token_user_inactive', null, {}, tokenRecord.userId ?? null);
          respond(res, 401, JSON.stringify({ error: 'Token user is no longer active' }), 'application/json; charset=utf-8');
          return;
        }

        tokenRecord.lastUsedAt = nowIso();
        const session = createSession(user.id, rememberDevice);
        setSessionCookie(req, res, session.id, rememberDevice);
        saveAuthStore();
        recordAuthUsage(req, reqId, 'auth.login_success', user, { rememberDevice }, user.id);

        respond(
          res,
          200,
          JSON.stringify({ authenticated: true, user: publicUser(user) }),
          'application/json; charset=utf-8',
        );
      } catch {
        respond(res, 400, JSON.stringify({ error: 'Invalid request body' }), 'application/json; charset=utf-8');
      }
      return;
    }

    if (method === 'POST' && path === '/auth/logout') {
      const cookies = parseCookies(req.headers.cookie);
      const sessionId = cookies[authSessionCookieName];
      const authContext = findAuthContext(req);
      if (sessionId) {
        authStore.sessions = authStore.sessions.filter((session) => session.id !== sessionId);
        saveAuthStore();
      }
      recordAuthUsage(req, reqId, 'auth.logout', authContext?.user ?? null);
      clearSessionCookie(req, res);
      respond(res, 200, JSON.stringify({ ok: true }), 'application/json; charset=utf-8');
      return;
    }

    if (path.startsWith('/auth/admin/')) {
      const authContext = findAuthContext(req);
      if (!authContext) {
        respond(res, 401, JSON.stringify({ error: 'Authentication required' }), 'application/json; charset=utf-8');
        return;
      }
      if (authContext.user.role !== 'admin') {
        respond(res, 403, JSON.stringify({ error: 'Admin access required' }), 'application/json; charset=utf-8');
        return;
      }

      if (method === 'GET' && path === '/auth/admin/users') {
        const includeDisabled = String(reqUrl.searchParams.get('includeDisabled') ?? '').toLowerCase() === 'true';
        const nowMs = Date.now();
        const users = authStore.users
          .filter((user) => includeDisabled || !user.disabledAt)
          .map((user) => ({
            ...publicUser(user),
            createdAt: user.createdAt,
            disabledAt: user.disabledAt,
            pendingInviteCount: authStore.tokens.filter((token) => token.userId === user.id && isTokenActive(token, nowMs)).length,
          }));

        respond(res, 200, JSON.stringify({ users }), 'application/json; charset=utf-8');
        return;
      }

      if (method === 'GET' && path === '/auth/admin/usage') {
        const requestedLimit = Number(reqUrl.searchParams.get('limit') ?? 100);
        const limit = Number.isFinite(requestedLimit)
          ? Math.min(500, Math.max(1, Math.floor(requestedLimit)))
          : 100;
        const events = authUsageLog.slice(-limit).reverse();
        respond(res, 200, JSON.stringify({ events }), 'application/json; charset=utf-8');
        return;
      }

      if (method === 'GET' && path === '/auth/admin/tokens') {
        const requestedUserId = String(reqUrl.searchParams.get('userId') ?? '').trim();
        const nowMs = Date.now();
        const tokens = authStore.tokens
          .filter((token) => !requestedUserId || token.userId === requestedUserId)
          .map((token) => ({
            id: token.id,
            userId: token.userId,
            createdByUserId: token.createdByUserId,
            label: token.label,
            createdAt: token.createdAt,
            expiresAt: token.expiresAt,
            usedAt: token.usedAt,
            lastUsedAt: token.lastUsedAt,
            revokedAt: token.revokedAt,
            status: token.revokedAt
              ? 'revoked'
              : isTokenActive(token, nowMs)
                ? 'active'
                : 'expired',
          }))
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

        respond(res, 200, JSON.stringify({ tokens }), 'application/json; charset=utf-8');
        return;
      }

      if (method === 'POST' && path === '/auth/admin/users') {
        try {
          const payload = await readJsonBody(req);
          const username = sanitizeUsername(payload.username);
          const role = payload.role === 'admin' ? 'admin' : 'user';

          if (!/^[A-Za-z0-9._-]{3,40}$/.test(username)) {
            respond(
              res,
              400,
              JSON.stringify({ error: 'Username must be 3-40 chars and use letters, numbers, dot, underscore, or hyphen' }),
              'application/json; charset=utf-8',
            );
            return;
          }

          const duplicate = authStore.users.find((user) => user.username.toLowerCase() === username.toLowerCase() && !user.disabledAt);
          if (duplicate) {
            respond(res, 409, JSON.stringify({ error: 'Username already exists' }), 'application/json; charset=utf-8');
            return;
          }

          const user = {
            id: createId('usr'),
            username,
            role,
            createdAt: nowIso(),
            disabledAt: null,
          };
          authStore.users.push(user);
          saveAuthStore();
          recordAuthUsage(req, reqId, 'admin.user_created', authContext.user, { role }, user.id);

          respond(res, 200, JSON.stringify({ ok: true, user: publicUser(user) }), 'application/json; charset=utf-8');
        } catch {
          respond(res, 400, JSON.stringify({ error: 'Invalid request body' }), 'application/json; charset=utf-8');
        }
        return;
      }

      if (method === 'POST' && path === '/auth/admin/users/disable') {
        try {
          const payload = await readJsonBody(req);
          const userId = String(payload.userId ?? '').trim();
          const user = authStore.users.find((item) => item.id === userId);

          if (!user) {
            respond(res, 404, JSON.stringify({ error: 'User not found' }), 'application/json; charset=utf-8');
            return;
          }

          if (user.disabledAt) {
            respond(res, 409, JSON.stringify({ error: 'User is already disabled' }), 'application/json; charset=utf-8');
            return;
          }

          if (user.id === authContext.user.id) {
            respond(res, 400, JSON.stringify({ error: 'You cannot disable your own account' }), 'application/json; charset=utf-8');
            return;
          }

          if (user.role === 'admin' && countActiveAdmins() <= 1) {
            respond(res, 400, JSON.stringify({ error: 'Cannot disable the last active admin' }), 'application/json; charset=utf-8');
            return;
          }

          user.disabledAt = nowIso();
          clearUserSessions(user.id);
          revokeUserTokens(user.id);
          saveAuthStore();
          recordAuthUsage(req, reqId, 'admin.user_disabled', authContext.user, {}, user.id);

          respond(res, 200, JSON.stringify({ ok: true }), 'application/json; charset=utf-8');
        } catch {
          respond(res, 400, JSON.stringify({ error: 'Invalid request body' }), 'application/json; charset=utf-8');
        }
        return;
      }

      if (method === 'POST' && path === '/auth/admin/users/delete') {
        try {
          const payload = await readJsonBody(req);
          const userId = String(payload.userId ?? '').trim();
          const user = authStore.users.find((item) => item.id === userId);

          if (!user) {
            respond(res, 404, JSON.stringify({ error: 'User not found' }), 'application/json; charset=utf-8');
            return;
          }

          if (user.id === authContext.user.id) {
            respond(res, 400, JSON.stringify({ error: 'You cannot delete your own account' }), 'application/json; charset=utf-8');
            return;
          }

          if (!user.disabledAt) {
            respond(res, 400, JSON.stringify({ error: 'Disable this user before deleting them' }), 'application/json; charset=utf-8');
            return;
          }

          authStore.users = authStore.users.filter((item) => item.id !== user.id);
          clearUserSessions(user.id);
          authStore.tokens = authStore.tokens.filter((token) => token.userId !== user.id);
          saveAuthStore();
          recordAuthUsage(req, reqId, 'admin.user_deleted', authContext.user, {}, user.id);

          respond(res, 200, JSON.stringify({ ok: true }), 'application/json; charset=utf-8');
        } catch {
          respond(res, 400, JSON.stringify({ error: 'Invalid request body' }), 'application/json; charset=utf-8');
        }
        return;
      }

      if (method === 'POST' && path === '/auth/admin/users/restore') {
        try {
          const payload = await readJsonBody(req);
          const userId = String(payload.userId ?? '').trim();
          const user = authStore.users.find((item) => item.id === userId);

          if (!user) {
            respond(res, 404, JSON.stringify({ error: 'User not found' }), 'application/json; charset=utf-8');
            return;
          }

          if (!user.disabledAt) {
            respond(res, 409, JSON.stringify({ error: 'User is already active' }), 'application/json; charset=utf-8');
            return;
          }

          user.disabledAt = null;
          saveAuthStore();
          recordAuthUsage(req, reqId, 'admin.user_restored', authContext.user, {}, user.id);
          respond(res, 200, JSON.stringify({ ok: true }), 'application/json; charset=utf-8');
        } catch {
          respond(res, 400, JSON.stringify({ error: 'Invalid request body' }), 'application/json; charset=utf-8');
        }
        return;
      }

      if (method === 'POST' && path === '/auth/admin/tokens') {
        try {
          const payload = await readJsonBody(req);
          const userId = String(payload.userId ?? '');
          const label = String(payload.label ?? '').trim();
          const requestedTtlHours = Number(payload.expiresInHours ?? authDefaultTokenTtlHours);
          const ttlHours = Number.isFinite(requestedTtlHours) && requestedTtlHours > 0
            ? Math.min(24 * 30, Math.max(1, requestedTtlHours))
            : null;
          const user = authStore.users.find((item) => item.id === userId && !item.disabledAt);

          if (!user) {
            respond(res, 404, JSON.stringify({ error: 'User not found' }), 'application/json; charset=utf-8');
            return;
          }

          const { record, plainToken } = createAuthTokenRecord(user.id, authContext.user.id, ttlHours, label);
          saveAuthStore();
          recordAuthUsage(req, reqId, 'admin.token_created', authContext.user, {
            label: record.label,
            expiresAt: record.expiresAt,
          }, user.id);

          const inviteUrl = `${getRequestOrigin(req)}/?token=${encodeURIComponent(plainToken)}`;
          respond(
            res,
            200,
            JSON.stringify({
              ok: true,
              token: plainToken,
              inviteUrl,
              tokenMeta: {
                id: record.id,
                userId: record.userId,
                label: record.label,
                createdAt: record.createdAt,
                expiresAt: record.expiresAt,
              },
            }),
            'application/json; charset=utf-8',
          );
        } catch {
          respond(res, 400, JSON.stringify({ error: 'Invalid request body' }), 'application/json; charset=utf-8');
        }
        return;
      }

      if (method === 'POST' && path === '/auth/admin/tokens/revoke') {
        try {
          const payload = await readJsonBody(req);
          const tokenId = String(payload.tokenId ?? '').trim();
          const tokenRecord = authStore.tokens.find((token) => token.id === tokenId);

          if (!tokenRecord) {
            respond(res, 404, JSON.stringify({ error: 'Token not found' }), 'application/json; charset=utf-8');
            return;
          }

          tokenRecord.revokedAt = nowIso();
          saveAuthStore();
          recordAuthUsage(req, reqId, 'admin.token_revoked', authContext.user, {}, tokenRecord.userId ?? null);
          respond(res, 200, JSON.stringify({ ok: true }), 'application/json; charset=utf-8');
        } catch {
          respond(res, 400, JSON.stringify({ error: 'Invalid request body' }), 'application/json; charset=utf-8');
        }
        return;
      }

      respond(res, 404, JSON.stringify({ error: 'Not found' }), 'application/json; charset=utf-8');
      return;
    }

    if (isProtectedPath(path)) {
      const authContext = findAuthContext(req);
      if (!authContext) {
        respond(res, 401, 'Unauthorized');
        return;
      }
    }

    if (path.startsWith('/hdhomerun/')) {
      await proxyFetch(req, res, apiBase, '/hdhomerun');
      return;
    }

    if (path.startsWith('/hdhomerun-stream/')) {
      await passthroughStream(req, res, '/hdhomerun-stream', 'passthrough');
      return;
    }

    if (path.startsWith('/hdhomerun-radio/')) {
      await passthroughStream(req, res, '/hdhomerun-radio', 'radio');
      return;
    }

    if (path.startsWith('/hdhomerun-remux/')) {
      await remuxStream(req, res);
      return;
    }

    if (path.startsWith('/hdhomerun-transcode/')) {
      await transcodeStream(req, res);
      return;
    }

    if (path === '/stream-info') {
      const source = reqUrl.searchParams.get('source');
      if (!source) {
        respond(res, 400, JSON.stringify({ error: 'Missing source parameter' }), 'application/json; charset=utf-8');
        return;
      }

      let validatedSource;
      try {
        validatedSource = validateProbeSourceUrl(source);
      } catch (err) {
        respond(
          res,
          400,
          JSON.stringify({ error: err instanceof Error ? err.message : 'Invalid source URL' }),
          'application/json; charset=utf-8',
        );
        return;
      }

      try {
        const info = await probeStreamInfo(validatedSource);
        respond(res, 200, JSON.stringify(info), 'application/json; charset=utf-8');
      } catch (err) {
        console.warn('[stream-info] probe failed:', err instanceof Error ? err.message : String(err));
        respond(
          res,
          502,
          JSON.stringify({ error: err instanceof Error ? err.message : 'Failed to probe stream' }),
          'application/json; charset=utf-8',
        );
      }
      return;
    }

    if (path === '/diagnostics/streams') {
      const avgSessionMs = streamMetrics.session.ended > 0
        ? Math.round(streamMetrics.session.totalDurationMs / streamMetrics.session.ended)
        : 0;
      const diagnostics = {
        generatedAt: nowIso(),
        uptimeSeconds: Math.round(process.uptime()),
        playback: {
          maxConcurrentStreams,
          activeSessions: activePlaybackSessions.size,
          tunerReleaseDelayMs,
          tunerSwitchCooldownMs,
          requests: streamMetrics.requests,
          session: {
            opened: streamMetrics.session.opened,
            rejected: streamMetrics.session.rejected,
            ended: streamMetrics.session.ended,
            forcedTakeover: streamMetrics.session.forcedTakeover,
            averageDurationMs: avgSessionMs,
          },
          tunerProtection: streamMetrics.tunerProtection,
        },
        ffmpeg: streamMetrics.ffmpeg,
        recentErrors: streamMetrics.recentErrors,
      };

      respond(res, 200, JSON.stringify(diagnostics), 'application/json; charset=utf-8');
      return;
    }

    if (path === '/epg/status') {
      const hasGuideData = Boolean(epgData && epgData.programmes && epgData.programmes.length > 0);
      const isLikelyBuilding = !hasGuideData && epgLastHttpStatus === 404 && Boolean(epgSourceUrl?.includes('iptv-epg'));
      const sidecar = getSidecarGuideStatus();
      const sidecarActivity = sidecar.dockerSocketMounted && sidecar.guideBuildState !== 'manual'
        ? await getSidecarActivity()
        : {
            available: false,
            reason: 'not-applicable',
            recentLines: [],
            progress: null,
            lastLine: null,
          };
      const state = !epgSourceUrl
        ? 'disabled'
        : hasGuideData
          ? 'ready'
          : isLikelyBuilding
            ? 'building'
            : epgLastError
              ? 'error'
              : 'starting';

      const status = {
        enabled: !!epgSourceUrl,
        state,
        sourceUrl: epgSourceUrl,
        sidecarSourceUrl: defaultSidecarEpgSourceUrl,
        usingSidecar: epgSourceUrl === defaultSidecarEpgSourceUrl,
        channelsFileConfigured: existsSync(epgChannelsFilePath),
        lastAttempt: epgLastAttemptTime?.toISOString() ?? null,
        lastFetch: epgLastFetchTime?.toISOString() ?? null,
        dataFreshness: epgLastFreshTime ?? null,
        channelCount: epgData ? Object.keys(epgData.channels).length : 0,
        programmeCount: epgData ? epgData.programmes.length : 0,
        lastHttpStatus: epgLastHttpStatus,
        lastError: epgLastError,
        consecutiveFailures: epgConsecutiveFailures,
        sidecar,
        sidecarActivity,
      };
      respond(res, 200, JSON.stringify(status), 'application/json; charset=utf-8');
      return;
    }

    if (path === '/epg/iptv-org/sites') {
      try {
        const payload = await fetchIptvOrgChannelLists();
        respond(res, 200, JSON.stringify(payload), 'application/json; charset=utf-8');
      } catch (err) {
        respond(
          res,
          502,
          JSON.stringify({ error: err instanceof Error ? err.message : 'Failed to fetch iptv-org channel lists' }),
          'application/json; charset=utf-8',
        );
      }
      return;
    }

    if (path.startsWith('/epg/now-next')) {
      if (!epgData) {
        respond(res, 503, JSON.stringify({ error: 'EPG data not available' }), 'application/json; charset=utf-8');
        return;
      }

      const now = new Date();
      const byEpgChannelId = {};
      // Track the earliest upcoming programme per channel to find "next"
      // regardless of how far away it starts (fixes missing "next" across
      // midnight and after long gaps in the schedule).
      const nextCandidates = {};
      for (const prog of epgData.programmes) {
        const progStart = parseXmltvDate(prog.start);
        const progStop = parseXmltvDate(prog.stop);
        if (!progStart || !progStop) continue;
        if (progStart <= now && now < progStop) {
          byEpgChannelId[prog.channel] = { now: prog };
        } else if (progStart > now) {
          const existing = nextCandidates[prog.channel];
          if (!existing || progStart < existing.start) {
            nextCandidates[prog.channel] = { prog, start: progStart };
          }
        }
      }
      for (const [chanId, { prog }] of Object.entries(nextCandidates)) {
        if (!byEpgChannelId[chanId]) byEpgChannelId[chanId] = {};
        byEpgChannelId[chanId].next = prog;
      }

      for (const [epgId, payload] of Object.entries(byEpgChannelId)) {
        payload.channelId = epgId;
        payload.channelName = epgData.channels?.[epgId]?.name ?? epgId;
      }

      const epgChannels = Object.values(epgData.channels ?? {});
      const mapped = {};
      try {
        const lineup = await getHdhrLineup();
        for (const item of lineup) {
          if (!item || typeof item !== 'object') continue;
          const guideName = String(item.GuideName ?? '');
          const channelUrl = String(item.URL ?? '');
          if (!guideName || !channelUrl) continue;

          let bestMatch = null;
          let bestScore = 0;

          for (const epgChannel of epgChannels) {
            const score = nameMatchScore(guideName, epgChannel.name ?? epgChannel.id ?? '');
            if (score > bestScore) {
              bestScore = score;
              bestMatch = epgChannel;
            }
          }

          if (bestMatch && bestScore >= 60) {
            const payload = byEpgChannelId[bestMatch.id];
            if (payload && (payload.now || payload.next)) {
              mapped[channelUrl] = payload;
            }
          }
        }
      } catch (err) {
        console.warn('[epg] now-next mapping fallback to raw ids:', err instanceof Error ? err.message : String(err));
      }

      respond(res, 200, JSON.stringify(Object.keys(mapped).length > 0 ? mapped : byEpgChannelId), 'application/json; charset=utf-8');
      return;
    }

    if (method === 'POST' && path === '/epg/configure') {
      const authContext = findAuthContext(req);
      if (!authContext) {
        respond(res, 401, JSON.stringify({ error: 'Authentication required' }), 'application/json; charset=utf-8');
        return;
      }
      if (authContext.user.role !== 'admin') {
        respond(res, 403, JSON.stringify({ error: 'Admin access required' }), 'application/json; charset=utf-8');
        return;
      }
      try {
        const config = await readJsonBody(req);
        if (config.sourceUrl !== undefined) {
          epgSourceUrl = config.sourceUrl || null;
          console.log('[epg] updated source URL to', epgSourceUrl);
        }
        respond(res, 200, JSON.stringify({ ok: true }), 'application/json; charset=utf-8');
      } catch (err) {
        respond(res, 400, JSON.stringify({ error: 'Invalid JSON' }), 'application/json; charset=utf-8');
      }
      return;
    }

    if (method === 'POST' && path === '/epg/iptv-org/apply') {
      const authContext = findAuthContext(req);
      if (!authContext) {
        respond(res, 401, JSON.stringify({ error: 'Authentication required' }), 'application/json; charset=utf-8');
        return;
      }
      if (authContext.user.role !== 'admin') {
        respond(res, 403, JSON.stringify({ error: 'Admin access required' }), 'application/json; charset=utf-8');
        return;
      }
      try {
        const config = await readJsonBody(req);
        const result = await applyIptvOrgChannelList(config.path);
        const message = result.rebuildQueued
          ? result.rebuildStarted
            ? 'Channel list saved. Guide rebuild started.'
            : 'Channel list saved. Guide rebuild is already running.'
          : 'Channel list saved to epg/channels.xml.';
        respond(
          res,
          200,
          JSON.stringify({
            ok: true,
            ...result,
            message,
          }),
          'application/json; charset=utf-8',
        );
      } catch (err) {
        respond(
          res,
          400,
          JSON.stringify({ error: err instanceof Error ? err.message : 'Failed to apply channel list' }),
          'application/json; charset=utf-8',
        );
      }
      return;
    }

    if (method === 'POST' && path === '/epg/sidecar/rebuild') {
      const authContext = findAuthContext(req);
      if (!authContext) {
        respond(res, 401, JSON.stringify({ error: 'Authentication required' }), 'application/json; charset=utf-8');
        return;
      }
      if (authContext.user.role !== 'admin') {
        respond(res, 403, JSON.stringify({ error: 'Admin access required' }), 'application/json; charset=utf-8');
        return;
      }
      try {
        const result = await restartEpgSidecar();
        respond(
          res,
          200,
          JSON.stringify({
            ok: true,
            ...result,
            message: result.alreadyRunning ? 'Guide rebuild is already running.' : 'Guide rebuild started.',
          }),
          'application/json; charset=utf-8',
        );
      } catch (err) {
        respond(
          res,
          503,
          JSON.stringify({ error: err instanceof Error ? err.message : 'Failed to restart EPG sidecar' }),
          'application/json; charset=utf-8',
        );
      }
      return;
    }

    if (method === 'POST' && path === '/epg/refresh') {
      const authContext = findAuthContext(req);
      if (!authContext) {
        respond(res, 401, JSON.stringify({ error: 'Authentication required' }), 'application/json; charset=utf-8');
        return;
      }
      if (authContext.user.role !== 'admin') {
        respond(res, 403, JSON.stringify({ error: 'Admin access required' }), 'application/json; charset=utf-8');
        return;
      }
      if (!epgSourceUrl) {
        respond(res, 400, JSON.stringify({ error: 'EPG not configured' }), 'application/json; charset=utf-8');
        return;
      }
      fetchAndParseEPG().then(() => {
        respond(res, 200, JSON.stringify({ ok: true, message: 'EPG refresh triggered' }), 'application/json; charset=utf-8');
      }).catch(err => {
        console.error('[epg] refresh error:', err);
        respond(res, 500, JSON.stringify({ error: err.message || 'EPG refresh failed' }), 'application/json; charset=utf-8');
      });
      return;
    }

    serveStatic(req, res);
  } catch (err) {
    console.error(`[${reqId}] unhandled error:`, err);
    if (!res.headersSent) {
      respond(res, 500, 'Internal Server Error');
    } else {
      res.end();
    }
  }
}).listen(port, '0.0.0.0', async () => {
  console.log(`tv-player server listening on :${port} (max concurrent streams: ${maxConcurrentStreams})`);
  await initializeEPG();
});
