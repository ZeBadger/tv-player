import { fetchChannels, streamUrl, isRadio } from './hdhomerun';
import type { Channel } from './hdhomerun';
import { destroyPlayer, initPlayer, playStream } from './player';
import { renderChannelList, setChannelListError } from './channelList';

type Mode = 'tv' | 'radio';
type TvFilter = 'sd' | 'hd' | 'both';
type HdProcessingMode = 'passthrough' | 'remux' | 'transcode' | 'transcode-quality' | 'transcode-balanced' | 'transcode-low';

type AppSettings = {
  mode: Mode;
  tvFilter: TvFilter;
  hdProcessingMode: HdProcessingMode;
  transcodeProfile: 'quality' | 'balanced' | 'low';
  hiddenChannelIds: string[];
  showGuideSnippets: boolean;
  favoriteChannelIds: string[];
  channelSort: 'number' | 'name';
  lastChannelId: string | null;
  subtitlePreferencesByChannelId: Record<string, 'off' | 'native' | 'burn'>;
  showPlaybackDetails: boolean;
};

type StreamInfo = {
  probedAt: string;
  video: {
    codec: string | null;
    width: number | null;
    height: number | null;
    fps: number | null;
  } | null;
  audio: {
    codec: string | null;
    channels: number | null;
    sampleRate: number | null;
  } | null;
  hasSubtitles: boolean;
  subtitleTracks: number;
};

type IptvOrgChannelFile = {
  name: string;
  path: string;
  rawUrl: string;
  variant: string | null;
};

type IptvOrgChannelSite = {
  slug: string;
  label: string;
  fileCount: number;
  files: IptvOrgChannelFile[];
};

type AuthUser = {
  id: string;
  username: string;
  role: 'admin' | 'user';
};

type AuthStatus = {
  authenticated: boolean;
  user?: AuthUser;
};

type AdminUser = AuthUser & {
  createdAt: string;
  disabledAt: string | null;
  pendingInviteCount: number;
};

type AdminTokenMeta = {
  id: string;
  userId: string;
  createdByUserId: string;
  label: string | null;
  createdAt: string;
  expiresAt: string | null;
  usedAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  status: 'active' | 'expired' | 'revoked';
};

type AdminUsageEvent = {
  id: string;
  at: string;
  action: string;
  actor: {
    id: string | null;
    username: string;
    role: 'admin' | 'user' | 'anonymous';
  };
  targetUserId: string | null;
  request: {
    method: string;
    path: string;
    ip: string;
    reqId: string | null;
  };
  details?: Record<string, unknown>;
};

type StreamDiagnostics = {
  generatedAt: string;
  uptimeSeconds: number;
  playback: {
    maxConcurrentStreams: number;
    activeSessions: number;
    tunerReleaseDelayMs: number;
    tunerSwitchCooldownMs: number;
    requests: {
      passthrough: number;
      remux: number;
      radio: number;
      transcode: number;
    };
    session: {
      opened: number;
      rejected: number;
      ended: number;
      forcedTakeover: number;
      averageDurationMs: number;
    };
    tunerProtection: {
      cooldownApplied: number;
      cooldownWaitTotalMs: number;
    };
  };
  ffmpeg: {
    started: number;
    startTimeouts: number;
    idleTimeouts: number;
    startErrors: number;
    nonZeroExits: number;
  };
  recentErrors: Array<{
    at: string;
    source: string;
    message: string;
  }>;
};

const SETTINGS_KEY = 'tv-player-settings-v1';
const EPG_LAST_SITE_KEY = 'epg-last-site-slug';
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 2000;
const CAPTION_DISCOVERY_TRIES = 10;
const CAPTION_DISCOVERY_INTERVAL_MS = 1000;
const ALIGNED_REFRESH_OFFSET_MS = 3000;

const channelId = (channel: Channel): string => `${channel.GuideNumber}|${channel.GuideName}|${channel.URL}`;

const channelNumberSortKey = (guideNumber: string): number[] => {
  return String(guideNumber)
    .split('.')
    .map((part) => Number.parseInt(part, 10))
    .map((value) => (Number.isFinite(value) ? value : 0));
};

const compareChannelNumbers = (a: Channel, b: Channel): number => {
  const ak = channelNumberSortKey(a.GuideNumber);
  const bk = channelNumberSortKey(b.GuideNumber);
  const len = Math.max(ak.length, bk.length);
  for (let i = 0; i < len; i += 1) {
    const av = ak[i] ?? 0;
    const bv = bk[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return a.GuideName.localeCompare(b.GuideName);
};

const getSubtitlePreference = (channel: Channel): 'off' | 'native' | 'burn' => {
  return settings.subtitlePreferencesByChannelId[channelId(channel)] ?? 'off';
};

const setSubtitlePreference = (channel: Channel, mode: 'off' | 'native' | 'burn') => {
  settings.subtitlePreferencesByChannelId[channelId(channel)] = mode;
  saveSettings(settings);
};

const restoreSettingsModalIfNeeded = () => {
  if (reopenSettingsAfterSubModalClose) {
    settingsModal.hidden = false;
    reopenSettingsAfterSubModalClose = false;
  }
};

const setFavoriteState = (channel: Channel, favorite: boolean) => {
  const id = channelId(channel);
  const set = new Set(settings.favoriteChannelIds);
  if (favorite) {
    set.add(id);
  } else {
    set.delete(id);
  }
  settings.favoriteChannelIds = [...set];
  saveSettings(settings);
};

const defaultSettings: AppSettings = {
  mode: 'tv',
  tvFilter: 'both',
  hdProcessingMode: 'passthrough',
  transcodeProfile: 'balanced',
  hiddenChannelIds: [],
  showGuideSnippets: true,
  favoriteChannelIds: [],
  channelSort: 'number',
  lastChannelId: null,
  subtitlePreferencesByChannelId: {},
  showPlaybackDetails: false,
};

const loadSettings = (): AppSettings => {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return defaultSettings;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return defaultSettings;

    const mode = (parsed as Record<string, unknown>).mode;
    const tvFilter = (parsed as Record<string, unknown>).tvFilter;
    const hdProcessingMode = (parsed as Record<string, unknown>).hdProcessingMode;
    const transcodeProfile = (parsed as Record<string, unknown>).transcodeProfile;
    const hiddenChannelIds = (parsed as Record<string, unknown>).hiddenChannelIds;
    const showGuideSnippets = (parsed as Record<string, unknown>).showGuideSnippets;
    const favoriteChannelIds = (parsed as Record<string, unknown>).favoriteChannelIds;
    const channelSort = (parsed as Record<string, unknown>).channelSort;
    const lastChannelId = (parsed as Record<string, unknown>).lastChannelId;
    const subtitlePreferencesByChannelId = (parsed as Record<string, unknown>).subtitlePreferencesByChannelId;
    const showPlaybackDetails = (parsed as Record<string, unknown>).showPlaybackDetails;

    return {
      mode: mode === 'radio' ? 'radio' : 'tv',
      tvFilter: tvFilter === 'sd' || tvFilter === 'hd' || tvFilter === 'both' ? tvFilter : 'both',
      hdProcessingMode: hdProcessingMode === 'remux' || hdProcessingMode === 'passthrough' ||
        hdProcessingMode === 'transcode-quality' || hdProcessingMode === 'transcode-balanced' || hdProcessingMode === 'transcode-low'
        ? hdProcessingMode
        : hdProcessingMode === 'transcode'
          ? 'transcode-balanced'
          : 'passthrough',
      transcodeProfile: transcodeProfile === 'quality' || transcodeProfile === 'low' || transcodeProfile === 'balanced'
        ? transcodeProfile
        : 'balanced',
      hiddenChannelIds: Array.isArray(hiddenChannelIds)
        ? hiddenChannelIds.filter((v): v is string => typeof v === 'string')
        : [],
      showGuideSnippets: typeof showGuideSnippets === 'boolean' ? showGuideSnippets : true,
      favoriteChannelIds: Array.isArray(favoriteChannelIds)
        ? favoriteChannelIds.filter((v): v is string => typeof v === 'string')
        : [],
      channelSort: channelSort === 'name' ? 'name' : 'number',
      lastChannelId: typeof lastChannelId === 'string' && lastChannelId ? lastChannelId : null,
      subtitlePreferencesByChannelId: subtitlePreferencesByChannelId && typeof subtitlePreferencesByChannelId === 'object'
        ? Object.fromEntries(
            Object.entries(subtitlePreferencesByChannelId).filter(([, value]) => value === 'off' || value === 'native' || value === 'burn'),
          ) as Record<string, 'off' | 'native' | 'burn'>
        : {},
      showPlaybackDetails: typeof showPlaybackDetails === 'boolean' ? showPlaybackDetails : false,
    };
  } catch {
    return defaultSettings;
  }
};

const saveSettings = (settings: AppSettings): void => {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
};

const app = document.getElementById('app')!;

app.innerHTML = `
  <section id="auth-gate" class="auth-gate" hidden>
    <div class="auth-gate-card" role="dialog" aria-modal="true" aria-label="Sign in with access token">
      <h2>Welcome to TV Player</h2>
      <p>Paste your access token to sign in. This device can stay signed in.</p>
      <label for="auth-token-input">Access token</label>
      <input id="auth-token-input" type="text" autocomplete="off" placeholder="Paste token here">
      <label class="auth-remember-row">
        <input id="auth-remember-device" type="checkbox" checked>
        <span>Remember this device</span>
      </label>
      <button id="auth-token-submit" type="button">Sign in</button>
      <div id="auth-gate-status" class="auth-gate-status" aria-live="polite"></div>
    </div>
  </section>

  <div class="layout">
    <aside id="app-sidebar" class="sidebar">
      <header class="sidebar-header">
        <div class="sidebar-title-row">
          <h1>TV Player</h1>
          <button id="mobile-sidebar-close" class="mobile-sidebar-close" type="button" aria-label="Close channels panel">Close</button>
        </div>
        <p id="current-user" class="current-user" hidden></p>
        <div class="channel-controls">
          <div class="controls-row">
            <div class="control-inline">
              <label for="mode-filter">Mode</label>
              <select id="mode-filter">
                <option value="tv">TV</option>
                <option value="radio">Radio</option>
              </select>
            </div>
            <div id="tv-filter-row" class="control-inline">
              <label for="tv-filter">Filter</label>
              <select id="tv-filter">
                <option value="both">SD + HD</option>
                <option value="sd">SD only</option>
                <option value="hd">HD only</option>
              </select>
            </div>
          </div>
          <div class="controls-row">
            <div class="control-inline control-inline-wide">
              <label for="channel-search">Search</label>
              <input id="channel-search" type="text" placeholder="Find channel">
            </div>
            <div class="control-inline control-inline-sort">
              <label for="channel-sort">Sort</label>
              <select id="channel-sort">
                <option value="number">Number</option>
                <option value="name">Name</option>
              </select>
            </div>
          </div>
          <div class="controls-row">
            <button id="captions-toggle" class="hidden-settings-btn ctrl-btn" type="button" disabled>Subtitles: Off</button>
            <button id="guide-snippets-toggle" class="hidden-settings-btn ctrl-btn" type="button">Guide Detail: On</button>
          </div>
        </div>
      </header>
      <div id="channel-list-container" class="channel-list-container">
        <p class="channel-loading">Loading channels…</p>
      </div>
      <div class="sidebar-footer">
        <button id="settings-btn" class="hidden-settings-btn" type="button">Settings</button>
      </div>
      <div class="app-credit">Created by <a href="https://github.com/ZeBadger" target="_blank" rel="noopener noreferrer">ZeBadger</a></div>
    </aside>
    <button id="mobile-sidebar-backdrop" class="mobile-sidebar-backdrop" type="button" aria-label="Close channels panel"></button>
    <main class="main">
      <button id="mobile-sidebar-open" class="mobile-sidebar-open" type="button" aria-controls="app-sidebar" aria-expanded="false">Channels</button>
      <video id="video" class="video-player" controls autoplay></video>
      <button id="resume-play-btn" class="resume-play-btn" type="button" hidden>Play</button>
      <div id="radio-card" class="radio-card" aria-hidden="true">
        <div class="radio-icon">&#9654;</div>
        <div id="radio-name" class="radio-name"></div>
      </div>
      <div id="playback-status" class="playback-status" hidden>
        <div class="playback-status-main">
          <span id="playback-status-text"></span>
        </div>
        <div class="playback-status-actions">
          <button id="playback-status-close" type="button">Dismiss</button>
          <button id="hide-failing-channel-btn" type="button" hidden>Hide this channel</button>
        </div>
      </div>
      <div id="now-playing" class="now-playing"></div>
      <div id="guide-panel" class="guide-panel"></div>
      <div id="toast-container" class="toast-container" aria-live="polite"></div>
    </main>
  </div>

  <section id="epg-settings-modal" class="epg-settings-modal" hidden>
    <div class="epg-settings-dialog" role="dialog" aria-modal="true" aria-label="EPG settings">
      <div class="epg-settings-header">
        <h2>EPG Settings</h2>
        <button id="epg-settings-close" type="button">Close</button>
      </div>
      <div class="epg-settings-content">
        <div class="epg-mode-selector">
          <label class="epg-mode-option">
            <input type="radio" name="epg-mode" id="epg-mode-builtin" value="builtin">
            <span>Run built-in EPG server</span>
          </label>
          <label class="epg-mode-option">
            <input type="radio" name="epg-mode" id="epg-mode-external" value="external">
            <span>Use an external EPG server</span>
          </label>
        </div>
        <div class="epg-status-section">
          <h3>Status</h3>
          <div id="epg-status-info" class="epg-status-info">Loading…</div>
        </div>
        <div id="epg-builtin-section">
          <div class="epg-picker-section">
            <h3>Channel List</h3>
            <p class="epg-picker-copy">Browse iptv-org channel lists and apply one to the built-in EPG server.</p>
            <input id="epg-site-filter" type="text" placeholder="Filter by site, country, provider, or file name" class="epg-url-input epg-site-filter">
            <div class="epg-picker-grid">
              <div class="epg-picker-column">
                <label for="epg-site-select">Site</label>
                <select id="epg-site-select" class="epg-picker-select" size="8"></select>
              </div>
              <div class="epg-picker-column">
                <label for="epg-site-file-select">XML list</label>
                <select id="epg-site-file-select" class="epg-picker-select" size="8"></select>
              </div>
            </div>
            <div class="epg-picker-actions">
              <button id="epg-apply-site-file" type="button" class="epg-button">Use Selected List</button>
            </div>
            <div id="epg-picker-info" class="epg-picker-info">Load a site list to start browsing.</div>
          </div>
          <div class="epg-refresh-section">
            <button id="epg-sidecar-rebuild-btn" type="button" class="epg-button">Rebuild Guide Now</button>
            <button id="epg-refresh-btn" type="button" class="epg-button">Reload Current Guide</button>
          </div>
        </div>
        <div id="epg-external-section" hidden>
          <div class="epg-source-section">
            <h3>EPG Source URL</h3>
            <p class="epg-picker-copy">Enter the URL of an XMLTV-format guide file.</p>
            <div class="epg-input-row">
              <input id="epg-source-url" type="text" placeholder="https://example.com/guide.xml" class="epg-url-input">
              <button id="epg-source-save" type="button" class="epg-button">Save</button>
            </div>
          </div>
          <div class="epg-refresh-section">
            <button id="epg-external-refresh-btn" type="button" class="epg-button">Reload Guide</button>
          </div>
        </div>
      </div>
    </div>
  </section>

  <section id="admin-modal" class="admin-modal" hidden>
    <div class="admin-dialog" role="dialog" aria-modal="true" aria-label="Admin access management">
      <div class="admin-header">
        <h2>Access Management</h2>
        <button id="admin-close" type="button">Close</button>
      </div>
      <div class="admin-grid">
        <div class="admin-column">
          <div class="admin-section">
            <h3>Create user</h3>
            <div class="admin-form-grid">
              <label class="admin-field">
                <span>Username</span>
                <input id="admin-username-input" type="text" autocomplete="off" placeholder="alice">
              </label>
              <label class="admin-field">
                <span>Role</span>
                <select id="admin-role-select">
                  <option value="user">User</option>
                  <option value="admin">Admin</option>
                </select>
              </label>
            </div>
            <button id="admin-create-user-btn" type="button" class="admin-primary-btn">Create user</button>
          </div>
          <div class="admin-section admin-users-section">
            <div class="admin-section-header">
              <h3>Users</h3>
              <p id="admin-users-summary" class="admin-muted"></p>
            </div>
            <div id="admin-user-list" class="admin-list"></div>
          </div>
        </div>
        <div class="admin-column">
          <div class="admin-section">
            <h3 id="admin-selected-user-heading">Select a user</h3>
            <p id="admin-selected-user-meta" class="admin-muted">Choose a user to manage access tokens.</p>
            <div class="admin-user-actions">
              <button id="admin-disable-user-btn" type="button" class="admin-danger-btn">Disable user</button>
              <button id="admin-restore-user-btn" type="button" class="admin-neutral-btn">Restore user</button>
              <button id="admin-delete-user-btn" type="button" class="admin-danger-btn">Delete user</button>
            </div>
            <div class="admin-form-grid admin-token-form-grid">
              <label class="admin-field admin-field-wide">
                <span>Token label</span>
                <input id="admin-token-label-input" type="text" autocomplete="off" placeholder="Alice phone">
              </label>
              <label class="admin-field">
                <span>Expires in hours (optional)</span>
                <input id="admin-token-hours-input" type="number" min="1" max="720" step="1" placeholder="Leave blank for no expiry">
              </label>
            </div>
            <button id="admin-generate-token-btn" type="button" class="admin-primary-btn">Generate token</button>
          </div>
          <div id="admin-token-output" class="admin-section admin-token-output" hidden>
            <h3>Latest token</h3>
            <label class="admin-field">
              <span>Invite URL</span>
              <textarea id="admin-invite-url" readonly rows="2"></textarea>
            </label>
            <label class="admin-field">
              <span>Token</span>
              <textarea id="admin-token-value" readonly rows="2"></textarea>
            </label>
            <div class="admin-actions-row">
              <button id="admin-copy-invite-btn" type="button">Copy invite URL</button>
              <button id="admin-copy-token-btn" type="button">Copy token</button>
            </div>
          </div>
          <div class="admin-section admin-tokens-section">
            <h3>Tokens</h3>
            <div id="admin-token-list" class="admin-list"></div>
          </div>
          <div class="admin-section admin-usage-section">
            <div class="admin-section-header">
              <h3>Usage log</h3>
              <button id="admin-refresh-usage-btn" type="button" class="admin-token-action">Refresh</button>
            </div>
            <div id="admin-usage-list" class="admin-list"></div>
          </div>
          <div id="admin-status" class="admin-status" aria-live="polite"></div>
        </div>
      </div>
    </div>
  </section>

  <section id="visibility-modal" class="visibility-modal" hidden>
    <div class="visibility-dialog" role="dialog" aria-modal="true" aria-label="Channel visibility settings">
      <div class="visibility-header">
        <h2>Channel Visibility</h2>
        <button id="visibility-close" type="button">Close</button>
      </div>
      <div class="visibility-settings">
        <div class="control-row">
          <label for="modal-mode-filter">Mode</label>
          <select id="modal-mode-filter">
            <option value="tv">TV</option>
            <option value="radio">Radio</option>
          </select>
        </div>
        <div id="modal-tv-filter-row" class="control-row">
          <label for="modal-tv-filter">TV Filter</label>
          <select id="modal-tv-filter">
            <option value="both">SD + HD</option>
            <option value="sd">SD only</option>
            <option value="hd">HD only</option>
          </select>
        </div>
      </div>
      <div class="visibility-columns">
        <div class="visibility-column">
          <h3>Visible channels</h3>
          <p class="visibility-note">Click a channel to hide it.</p>
          <div id="visible-channel-list" class="visibility-list"></div>
        </div>
        <div class="visibility-column">
          <h3>Hidden channels</h3>
          <p class="visibility-note">Click a channel to show it.</p>
          <div id="hidden-channel-list" class="visibility-list"></div>
        </div>
      </div>
      <div class="visibility-footer">
        <button id="show-all-btn" class="show-all-btn" type="button">Show all channels</button>
      </div>
    </div>
  </section>

  <section id="settings-modal" class="settings-modal" hidden>
    <div class="settings-dialog" role="dialog" aria-modal="true" aria-label="Application settings">
      <div class="settings-header">
        <h2>Settings</h2>
        <button id="settings-close" type="button">Close</button>
      </div>
      <div class="settings-content">
        <section id="settings-panel-channel" class="settings-panel">
          <h3>Channel Settings</h3>
          <p>Manage visibility and sidebar guide display.</p>
          <div class="settings-row">
            <label for="hd-processing-mode" class="settings-label">HD channel processing</label>
            <select id="hd-processing-mode" class="settings-select">
              <option value="passthrough">Passthrough</option>
              <option value="remux">Remux (ffmpeg copy)</option>
              <option value="transcode-quality">Transcode &ndash; Quality (~3.5 Mb/s)</option>
              <option value="transcode-balanced">Transcode &ndash; Balanced (~2.5 Mb/s)</option>
              <option value="transcode-low">Transcode &ndash; Low bandwidth (~1.5 Mb/s)</option>
            </select>
          </div>
          <div class="settings-row">
            <label for="transcode-profile" class="settings-label">SD transcode profile</label>
            <select id="transcode-profile" class="settings-select">
              <option value="quality">Quality (~3.5 Mb/s)</option>
              <option value="balanced">Balanced (~2.5 Mb/s)</option>
              <option value="low">Low bandwidth (~1.5 Mb/s)</option>
            </select>
          </div>
          <div class="settings-actions">
            <button id="visibility-btn" class="hidden-settings-btn" type="button">Channel visibility</button>
          </div>
        </section>
        <section id="settings-panel-epg" class="settings-panel">
          <h3>EPG Settings</h3>
          <p>Configure guide source, status, and refresh actions.</p>
          <div class="settings-actions">
            <button id="epg-settings-btn" class="hidden-settings-btn" type="button">Open EPG settings</button>
          </div>
        </section>
        <section id="settings-panel-user" class="settings-panel">
          <h3>User Settings</h3>
          <p id="settings-current-user" class="admin-muted"></p>
          <div class="settings-actions">
            <button id="more-info-toggle" class="hidden-settings-btn" type="button" hidden>More info: Off</button>
            <button id="admin-btn" class="hidden-settings-btn" type="button" hidden>Admin</button>
            <button id="diagnostics-btn" class="hidden-settings-btn" type="button" hidden>Diagnostics</button>
            <button id="sign-out-btn" class="hidden-settings-btn" type="button" hidden>Sign out</button>
          </div>
        </section>
      </div>
    </div>
  </section>

  <section id="diagnostics-modal" class="settings-modal" hidden>
    <div class="settings-dialog diagnostics-dialog" role="dialog" aria-modal="true" aria-label="Stream diagnostics">
      <div class="settings-header">
        <h2>Stream Diagnostics</h2>
        <button id="diagnostics-close" type="button">Close</button>
      </div>
      <div class="settings-content diagnostics-content">
        <div class="settings-actions">
          <button id="diagnostics-refresh" class="hidden-settings-btn" type="button">Refresh</button>
        </div>
        <p id="diagnostics-summary" class="admin-muted">Loading diagnostics…</p>
        <pre id="diagnostics-json" class="diagnostics-json"></pre>
        <div id="diagnostics-status" class="admin-status" aria-live="polite"></div>
      </div>
    </div>
  </section>
`;

const videoEl = document.getElementById('video') as HTMLVideoElement;
const layoutEl = document.querySelector('.layout')!;
const sidebarEl = document.getElementById('app-sidebar')!;
const mobileSidebarOpenBtn = document.getElementById('mobile-sidebar-open') as HTMLButtonElement;
const mobileSidebarCloseBtn = document.getElementById('mobile-sidebar-close') as HTMLButtonElement;
const mobileSidebarBackdrop = document.getElementById('mobile-sidebar-backdrop') as HTMLButtonElement;
const channelContainer = document.getElementById('channel-list-container')!;
const nowPlaying = document.getElementById('now-playing')!;
const mainEl = document.querySelector('.main')!;
const radioName = document.getElementById('radio-name')!;
const resumePlayBtn = document.getElementById('resume-play-btn') as HTMLButtonElement;
const playbackStatusEl = document.getElementById('playback-status')!;
const playbackStatusTextEl = document.getElementById('playback-status-text')!;
const playbackStatusCloseBtn = document.getElementById('playback-status-close') as HTMLButtonElement;
const hideFailingChannelBtn = document.getElementById('hide-failing-channel-btn') as HTMLButtonElement;
const toastContainer = document.getElementById('toast-container')!;
const modeFilterEl = document.getElementById('mode-filter') as HTMLSelectElement;
const tvFilterEl = document.getElementById('tv-filter') as HTMLSelectElement;
const channelSearchEl = document.getElementById('channel-search') as HTMLInputElement;
const channelSortEl = document.getElementById('channel-sort') as HTMLSelectElement;
const tvFilterRowEl = document.getElementById('tv-filter-row')!;
const settingsBtn = document.getElementById('settings-btn') as HTMLButtonElement;
const settingsModal = document.getElementById('settings-modal')!;
const settingsCloseBtn = document.getElementById('settings-close') as HTMLButtonElement;
const settingsCurrentUserEl = document.getElementById('settings-current-user')!;
const hdProcessingModeEl = document.getElementById('hd-processing-mode') as HTMLSelectElement;
const transcodeProfileEl = document.getElementById('transcode-profile') as HTMLSelectElement;
const moreInfoToggleBtn = document.getElementById('more-info-toggle') as HTMLButtonElement;
const visibilityBtn = document.getElementById('visibility-btn') as HTMLButtonElement;
const settingsPanelEpgEl = document.getElementById('settings-panel-epg')!;
const diagnosticsBtn = document.getElementById('diagnostics-btn') as HTMLButtonElement;
const diagnosticsModal = document.getElementById('diagnostics-modal')!;
const diagnosticsCloseBtn = document.getElementById('diagnostics-close') as HTMLButtonElement;
const diagnosticsRefreshBtn = document.getElementById('diagnostics-refresh') as HTMLButtonElement;
const diagnosticsSummaryEl = document.getElementById('diagnostics-summary')!;
const diagnosticsJsonEl = document.getElementById('diagnostics-json')!;
const diagnosticsStatusEl = document.getElementById('diagnostics-status')!;
const visibilityModal = document.getElementById('visibility-modal')!;
const visibilityClose = document.getElementById('visibility-close') as HTMLButtonElement;
const modalModeFilterEl = document.getElementById('modal-mode-filter') as HTMLSelectElement;
const modalTvFilterEl = document.getElementById('modal-tv-filter') as HTMLSelectElement;
const modalTvFilterRowEl = document.getElementById('modal-tv-filter-row')!;
const visibleChannelListEl = document.getElementById('visible-channel-list')!;
const hiddenChannelListEl = document.getElementById('hidden-channel-list')!;
const showAllBtn = document.getElementById('show-all-btn') as HTMLButtonElement;
const authGateEl = document.getElementById('auth-gate')!;
const authTokenInputEl = document.getElementById('auth-token-input') as HTMLInputElement;
const authRememberDeviceEl = document.getElementById('auth-remember-device') as HTMLInputElement;
const authTokenSubmitBtn = document.getElementById('auth-token-submit') as HTMLButtonElement;
const authGateStatusEl = document.getElementById('auth-gate-status')!;
const currentUserEl = document.getElementById('current-user')!;
const adminBtn = document.getElementById('admin-btn') as HTMLButtonElement;
const signOutBtn = document.getElementById('sign-out-btn') as HTMLButtonElement;
const adminModal = document.getElementById('admin-modal')!;
const adminCloseBtn = document.getElementById('admin-close') as HTMLButtonElement;
const adminUsernameInputEl = document.getElementById('admin-username-input') as HTMLInputElement;
const adminRoleSelectEl = document.getElementById('admin-role-select') as HTMLSelectElement;
const adminCreateUserBtn = document.getElementById('admin-create-user-btn') as HTMLButtonElement;
const adminUsersSummaryEl = document.getElementById('admin-users-summary')!;
const adminUserListEl = document.getElementById('admin-user-list')!;
const adminSelectedUserHeadingEl = document.getElementById('admin-selected-user-heading')!;
const adminSelectedUserMetaEl = document.getElementById('admin-selected-user-meta')!;
const adminDisableUserBtn = document.getElementById('admin-disable-user-btn') as HTMLButtonElement;
const adminRestoreUserBtn = document.getElementById('admin-restore-user-btn') as HTMLButtonElement;
const adminDeleteUserBtn = document.getElementById('admin-delete-user-btn') as HTMLButtonElement;
const adminTokenLabelInputEl = document.getElementById('admin-token-label-input') as HTMLInputElement;
const adminTokenHoursInputEl = document.getElementById('admin-token-hours-input') as HTMLInputElement;
const adminGenerateTokenBtn = document.getElementById('admin-generate-token-btn') as HTMLButtonElement;
const adminTokenOutputEl = document.getElementById('admin-token-output')!;
const adminInviteUrlEl = document.getElementById('admin-invite-url') as HTMLTextAreaElement;
const adminTokenValueEl = document.getElementById('admin-token-value') as HTMLTextAreaElement;
const adminCopyInviteBtn = document.getElementById('admin-copy-invite-btn') as HTMLButtonElement;
const adminCopyTokenBtn = document.getElementById('admin-copy-token-btn') as HTMLButtonElement;
const adminTokenListEl = document.getElementById('admin-token-list')!;
const adminUsageListEl = document.getElementById('admin-usage-list')!;
const adminRefreshUsageBtn = document.getElementById('admin-refresh-usage-btn') as HTMLButtonElement;
const adminStatusEl = document.getElementById('admin-status')!;
const captionsToggleBtn = document.getElementById('captions-toggle') as HTMLButtonElement;
const guideSnippetsToggleBtn = document.getElementById('guide-snippets-toggle') as HTMLButtonElement;
const epgSettingsBtn = document.getElementById('epg-settings-btn') as HTMLButtonElement;
const epgSettingsModal = document.getElementById('epg-settings-modal')!;
const epgSettingsClose = document.getElementById('epg-settings-close') as HTMLButtonElement;
const epgStatusInfo = document.getElementById('epg-status-info')!;
const epgSourceUrl = document.getElementById('epg-source-url') as HTMLInputElement;
const epgSourceSave = document.getElementById('epg-source-save') as HTMLButtonElement;
const epgRefreshBtn = document.getElementById('epg-refresh-btn') as HTMLButtonElement;
const epgExternalRefreshBtn = document.getElementById('epg-external-refresh-btn') as HTMLButtonElement;
const epgSidecarRebuildBtn = document.getElementById('epg-sidecar-rebuild-btn') as HTMLButtonElement;
const epgModeBuiltinEl = document.getElementById('epg-mode-builtin') as HTMLInputElement;
const epgModeExternalEl = document.getElementById('epg-mode-external') as HTMLInputElement;
const epgBuiltinSectionEl = document.getElementById('epg-builtin-section')!;
const epgExternalSectionEl = document.getElementById('epg-external-section')!;
const epgSiteFilterEl = document.getElementById('epg-site-filter') as HTMLInputElement;
const epgSiteSelectEl = document.getElementById('epg-site-select') as HTMLSelectElement;
const epgSiteFileSelectEl = document.getElementById('epg-site-file-select') as HTMLSelectElement;
const epgApplySiteFileBtn = document.getElementById('epg-apply-site-file') as HTMLButtonElement;
const epgPickerInfo = document.getElementById('epg-picker-info')!;

let allChannels: Channel[] = [];
let settings = loadSettings();
let channelSearchQuery = '';
let visibilityMode: Mode = settings.mode;
let visibilityTvFilter: TvFilter = settings.tvFilter;
let activeChannel: Channel | null = null;
let activeChannelFailureCount = 0;
let playSessionId = 0;
let retryTimer: number | null = null;
let playbackStatusTimer: number | null = null;
let captionsEnabled = false;
let captionDiscoveryTimer: number | null = null;
let burnInCaptionsEnabled = false;
let currentNowNextData: Record<string, unknown> = {};
let currentStreamInfo: StreamInfo | null = null;
let streamInfoLoading = false;
let streamInfoRequestToken = 0;
let epgStatusPollTimer: number | null = null;
let activeToast: { message: string; kind: 'info' | 'error'; element: HTMLElement; timeoutId: number } | null = null;
let iptvOrgSites: IptvOrgChannelSite[] = [];
let filteredIptvOrgSites: IptvOrgChannelSite[] = [];
let pendingGuideReloadAfterSidecar = false;
let epgAutoReloadInProgress = false;
let currentSidecarSourceUrl = 'http://iptv-epg:3000/guide.xml';
let currentAuthUser: AuthUser | null = null;
let adminUsers: AdminUser[] = [];
let adminTokens: AdminTokenMeta[] = [];
let adminUsageEvents: AdminUsageEvent[] = [];
let selectedAdminUserId: string | null = null;
let appInitialized = false;
let reopenSettingsAfterSubModalClose = false;
let pendingScrollToActiveChannel = false;
let mobileSidebarOpen = false;
let diagnosticsData: StreamDiagnostics | null = null;

const mobileLayoutQuery = window.matchMedia('(max-width: 900px)');

const applyMobileSidebarState = () => {
  const isMobile = mobileLayoutQuery.matches;
  if (!isMobile) {
    mobileSidebarOpen = false;
  }

  layoutEl.classList.toggle('mobile-sidebar-open', isMobile && mobileSidebarOpen);
  sidebarEl.setAttribute('aria-hidden', isMobile && !mobileSidebarOpen ? 'true' : 'false');
  mobileSidebarOpenBtn.setAttribute('aria-expanded', isMobile && mobileSidebarOpen ? 'true' : 'false');
};

const openMobileSidebar = () => {
  if (!mobileLayoutQuery.matches) return;
  mobileSidebarOpen = true;
  applyMobileSidebarState();
};

const closeMobileSidebar = () => {
  if (!mobileLayoutQuery.matches) return;
  mobileSidebarOpen = false;
  applyMobileSidebarState();
};

applyMobileSidebarState();
mobileLayoutQuery.addEventListener('change', applyMobileSidebarState);

initPlayer(videoEl);
videoEl.setAttribute('controlsList', 'nodownload noplaybackrate');

const setAuthGateVisible = (visible: boolean) => {
  authGateEl.hidden = !visible;
  if (visible) {
    authTokenInputEl.focus();
    authTokenInputEl.select();
  }
};

const setAuthStatusMessage = (message: string, isError = false) => {
  authGateStatusEl.textContent = message;
  authGateStatusEl.classList.toggle('error', isError);
};

const formatDateTime = (value: string | null | undefined) => {
  if (!value) return 'Never';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? 'Never' : parsed.toLocaleString();
};

const setAdminStatus = (message: string, isError = false) => {
  adminStatusEl.textContent = message;
  adminStatusEl.classList.toggle('error', isError);
};

const hideAdminTokenOutput = () => {
  adminTokenOutputEl.hidden = true;
  adminInviteUrlEl.value = '';
  adminTokenValueEl.value = '';
};

const scrollActiveChannelIntoView = () => {
  const activeItem = channelContainer.querySelector('.channel-item.active') as HTMLElement | null;
  if (activeItem) {
    activeItem.scrollIntoView({ block: 'nearest' });
  }
};

const updateResumePlayButton = () => {
  if (!activeChannel) {
    resumePlayBtn.hidden = true;
    resumePlayBtn.textContent = 'Play';
    return;
  }

  resumePlayBtn.textContent = `Play ${activeChannel.GuideNumber} ${activeChannel.GuideName}`;
  resumePlayBtn.hidden = false;
};

const updateAdminActionState = () => {
  const isAdmin = currentAuthUser?.role === 'admin';
  settingsPanelEpgEl.hidden = !isAdmin;
  moreInfoToggleBtn.hidden = !isAdmin;
  adminBtn.hidden = !isAdmin;
  diagnosticsBtn.hidden = !isAdmin;
  adminGenerateTokenBtn.disabled = !isAdmin || !selectedAdminUserId;
  adminDisableUserBtn.disabled = !isAdmin || !selectedAdminUserId;
  adminRestoreUserBtn.disabled = !isAdmin || !selectedAdminUserId;
  adminDeleteUserBtn.disabled = !isAdmin || !selectedAdminUserId;
  if (!isAdmin) {
    epgSettingsModal.hidden = true;
    stopEpgStatusPolling();
    adminModal.hidden = true;
    diagnosticsModal.hidden = true;
    hideAdminTokenOutput();
    setAdminStatus('');
  }
};

const applyAuthUserUi = (user: AuthUser | null) => {
  currentAuthUser = user;
  currentUserEl.hidden = !user;
  if (user) {
    const roleLabel = user.role === 'admin' ? 'Admin' : 'User';
    currentUserEl.textContent = `${user.username} (${roleLabel})`;
    settingsCurrentUserEl.textContent = `Signed in as ${user.username} (${roleLabel})`;
  } else {
    currentUserEl.textContent = '';
    settingsCurrentUserEl.textContent = 'Not signed in';
  }
  signOutBtn.hidden = !user;
  updateAdminActionState();
};

const clearTokenFromAddressBar = () => {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('token')) return;
  url.searchParams.delete('token');
  const next = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState({}, '', next);
};

const fetchAuthStatus = async (): Promise<AuthStatus> => {
  const res = await fetch('/auth/me', { cache: 'no-store' });
  if (!res.ok) return { authenticated: false };
  return await res.json();
};

const exchangeTokenForSession = async (token: string, rememberDevice: boolean): Promise<AuthUser> => {
  const res = await fetch('/auth/exchange-token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, rememberDevice }),
  });

  const payload = await res.json().catch(() => ({}));
  if (!res.ok || !payload?.user) {
    throw new Error(payload?.error || 'Sign-in failed');
  }

  return payload.user as AuthUser;
};

const ensureAuthenticated = async (): Promise<boolean> => {
  const tokenFromUrl = new URL(window.location.href).searchParams.get('token');

  if (tokenFromUrl) {
    setAuthGateVisible(true);
    authTokenInputEl.value = tokenFromUrl;
    setAuthStatusMessage('Signing in with your token...');
    try {
      const user = await exchangeTokenForSession(tokenFromUrl, true);
      clearTokenFromAddressBar();
      applyAuthUserUi(user);
      setAuthGateVisible(false);
      return true;
    } catch (err) {
      setAuthStatusMessage(err instanceof Error ? err.message : 'Sign-in failed', true);
      return false;
    }
  }

  try {
    const status = await fetchAuthStatus();
    if (status.authenticated && status.user) {
      applyAuthUserUi(status.user);
      setAuthGateVisible(false);
      return true;
    }
  } catch {
    // Fall through to sign-in gate.
  }

  applyAuthUserUi(null);
  setAuthStatusMessage('Enter your access token to continue.');
  setAuthGateVisible(true);
  return false;
};

const adminApiJson = async <T>(input: string, init?: RequestInit): Promise<T> => {
  const res = await fetch(input, init);
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(typeof payload?.error === 'string' ? payload.error : 'Admin request failed');
  }
  return payload as T;
};

const syncAdminSelection = () => {
  if (adminUsers.length === 0) {
    selectedAdminUserId = null;
    return;
  }
  if (!selectedAdminUserId || !adminUsers.some((user) => user.id === selectedAdminUserId)) {
    selectedAdminUserId = adminUsers[0].id;
  }
};

const renderAdminUsers = () => {
  const disabledCount = adminUsers.filter((user) => Boolean(user.disabledAt)).length;
  const activeCount = adminUsers.length - disabledCount;
  adminUsersSummaryEl.textContent = `${activeCount} active • ${disabledCount} disabled`;
  adminUserListEl.innerHTML = '';

  if (adminUsers.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'admin-empty';
    empty.textContent = 'No users found.';
    adminUserListEl.appendChild(empty);
    return;
  }

  const list = document.createElement('div');
  list.className = 'admin-items';

  for (const user of adminUsers) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'admin-user-btn';
    button.classList.toggle('selected', user.id === selectedAdminUserId);

    const name = document.createElement('span');
    name.className = 'admin-user-name';
    name.textContent = `${user.username} (${user.role})${user.disabledAt ? ' • Disabled' : ''}`;

    const meta = document.createElement('span');
    meta.className = 'admin-user-meta';
    meta.textContent = `Created ${formatDateTime(user.createdAt)} • ${user.pendingInviteCount} active token${user.pendingInviteCount === 1 ? '' : 's'}`;

    button.appendChild(name);
    button.appendChild(meta);
    button.addEventListener('click', () => {
      if (user.id === selectedAdminUserId) return;
      selectedAdminUserId = user.id;
      hideAdminTokenOutput();
      renderAdminUsers();
      void refreshAdminTokensForSelection();
    });
    list.appendChild(button);
  }

  adminUserListEl.appendChild(list);
};

const revokeAdminToken = async (tokenId: string) => {
  setAdminStatus('Revoking token...');
  try {
    await adminApiJson<{ ok: true }>('/auth/admin/tokens/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tokenId }),
    });
    await refreshAdminData(true);
    setAdminStatus('Token revoked.');
  } catch (err) {
    setAdminStatus(err instanceof Error ? err.message : 'Failed to revoke token', true);
  }
};

const disableSelectedAdminUser = async () => {
  const selectedUser = adminUsers.find((user) => user.id === selectedAdminUserId);
  if (!selectedUser) {
    setAdminStatus('Select a user first.', true);
    return;
  }

  if (selectedUser.id === currentAuthUser?.id) {
    setAdminStatus('You cannot disable your own account.', true);
    return;
  }

  if (selectedUser.disabledAt) {
    setAdminStatus('This user is already disabled.', true);
    return;
  }

  const confirmed = window.confirm(`Disable ${selectedUser.username}? They will lose access immediately.`);
  if (!confirmed) return;

  setAdminStatus(`Disabling ${selectedUser.username}...`);
  adminDisableUserBtn.disabled = true;
  try {
    await adminApiJson<{ ok: true }>('/auth/admin/users/disable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: selectedUser.id }),
    });
    hideAdminTokenOutput();
    await refreshAdminData(true);
    setAdminStatus(`Disabled ${selectedUser.username}.`);
  } catch (err) {
    setAdminStatus(err instanceof Error ? err.message : 'Failed to disable user', true);
  } finally {
    adminDisableUserBtn.disabled = false;
  }
};

const restoreSelectedAdminUser = async () => {
  const selectedUser = adminUsers.find((user) => user.id === selectedAdminUserId);
  if (!selectedUser) {
    setAdminStatus('Select a user first.', true);
    return;
  }

  if (!selectedUser.disabledAt) {
    setAdminStatus('This user is already active.', true);
    return;
  }

  const confirmed = window.confirm(`Restore ${selectedUser.username}? They will be able to sign in again.`);
  if (!confirmed) return;

  setAdminStatus(`Restoring ${selectedUser.username}...`);
  adminRestoreUserBtn.disabled = true;
  try {
    await adminApiJson<{ ok: true }>('/auth/admin/users/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: selectedUser.id }),
    });
    hideAdminTokenOutput();
    await refreshAdminData(true);
    setAdminStatus(`Restored ${selectedUser.username}.`);
  } catch (err) {
    setAdminStatus(err instanceof Error ? err.message : 'Failed to restore user', true);
  } finally {
    adminRestoreUserBtn.disabled = false;
  }
};

const deleteSelectedAdminUser = async () => {
  const selectedUser = adminUsers.find((user) => user.id === selectedAdminUserId);
  if (!selectedUser) {
    setAdminStatus('Select a user first.', true);
    return;
  }

  if (selectedUser.id === currentAuthUser?.id) {
    setAdminStatus('You cannot delete your own account.', true);
    return;
  }

  const confirmed = window.confirm(`Delete ${selectedUser.username}? This permanently removes the user and all of their tokens.`);
  if (!confirmed) return;

  setAdminStatus(`Deleting ${selectedUser.username}...`);
  adminDeleteUserBtn.disabled = true;
  try {
    await adminApiJson<{ ok: true }>('/auth/admin/users/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: selectedUser.id }),
    });
    hideAdminTokenOutput();
    await refreshAdminData(true);
    setAdminStatus(`Deleted ${selectedUser.username}.`);
  } catch (err) {
    setAdminStatus(err instanceof Error ? err.message : 'Failed to delete user', true);
  } finally {
    adminDeleteUserBtn.disabled = false;
  }
};

const renderAdminTokens = () => {
  const selectedUser = adminUsers.find((user) => user.id === selectedAdminUserId) ?? null;
  const selectedIsDisabled = Boolean(selectedUser?.disabledAt);
  const isSelf = selectedUser?.id === currentAuthUser?.id;
  adminSelectedUserHeadingEl.textContent = selectedUser
    ? `${selectedUser.username} (${selectedUser.role})`
    : 'Select a user';
  adminSelectedUserMetaEl.textContent = selectedUser
    ? `Created ${formatDateTime(selectedUser.createdAt)} • ${selectedIsDisabled ? `Disabled ${formatDateTime(selectedUser.disabledAt)}` : 'Active'} • ${selectedUser.pendingInviteCount} active token${selectedUser.pendingInviteCount === 1 ? '' : 's'}`
    : 'Choose a user to manage access tokens.';
  adminGenerateTokenBtn.disabled = !selectedUser || selectedIsDisabled;
  adminDisableUserBtn.disabled = !selectedUser || selectedIsDisabled || isSelf;
  adminRestoreUserBtn.disabled = !selectedUser || !selectedIsDisabled;
  adminDeleteUserBtn.disabled = !selectedUser || !selectedIsDisabled || isSelf;

  adminTokenListEl.innerHTML = '';
  if (!selectedUser) {
    const empty = document.createElement('p');
    empty.className = 'admin-empty';
    empty.textContent = 'Select a user to view tokens.';
    adminTokenListEl.appendChild(empty);
    return;
  }

  if (adminTokens.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'admin-empty';
    empty.textContent = 'No tokens for this user yet.';
    adminTokenListEl.appendChild(empty);
    return;
  }

  const list = document.createElement('div');
  list.className = 'admin-items';

  for (const token of adminTokens) {
    const card = document.createElement('div');
    card.className = 'admin-token-card';

    const topRow = document.createElement('div');
    topRow.className = 'admin-token-row';

    const title = document.createElement('div');
    title.className = 'admin-token-title';
    title.textContent = token.label || 'Untitled token';

    const status = document.createElement('span');
    status.className = `admin-token-status ${token.status}`;
    status.textContent = token.status;

    topRow.appendChild(title);
    topRow.appendChild(status);
    card.appendChild(topRow);

    const meta = document.createElement('div');
    meta.className = 'admin-token-meta';
    const expiryLabel = token.expiresAt ? `Expires ${formatDateTime(token.expiresAt)}` : 'No expiry';
    meta.textContent = `Created ${formatDateTime(token.createdAt)} • ${expiryLabel} • Last used ${formatDateTime(token.lastUsedAt)}`;
    card.appendChild(meta);

    if (token.status === 'active') {
      const revokeBtn = document.createElement('button');
      revokeBtn.type = 'button';
      revokeBtn.className = 'admin-token-action';
      revokeBtn.textContent = 'Revoke';
      revokeBtn.addEventListener('click', () => {
        void revokeAdminToken(token.id);
      });
      card.appendChild(revokeBtn);
    }

    list.appendChild(card);
  }

  adminTokenListEl.appendChild(list);
};

const renderAdminUsage = () => {
  adminUsageListEl.innerHTML = '';
  if (adminUsageEvents.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'admin-empty';
    empty.textContent = 'No usage events yet.';
    adminUsageListEl.appendChild(empty);
    return;
  }

  const list = document.createElement('div');
  list.className = 'admin-items';

  for (const event of adminUsageEvents) {
    const item = document.createElement('div');
    item.className = 'admin-token-card';

    const titleRow = document.createElement('div');
    titleRow.className = 'admin-token-row';

    const title = document.createElement('div');
    title.className = 'admin-token-title';
    title.textContent = `${event.actor.username} • ${event.action}`;

    const stamp = document.createElement('span');
    stamp.className = 'admin-token-status active';
    stamp.textContent = formatDateTime(event.at);

    titleRow.appendChild(title);
    titleRow.appendChild(stamp);
    item.appendChild(titleRow);

    const meta = document.createElement('div');
    meta.className = 'admin-token-meta';
    meta.textContent = `${event.request.method} ${event.request.path} • ${event.request.ip}`;
    item.appendChild(meta);

    list.appendChild(item);
  }

  adminUsageListEl.appendChild(list);
};

const refreshAdminUsage = async (keepStatus = false) => {
  if (!keepStatus) {
    setAdminStatus('Loading usage log...');
  }
  const payload = await adminApiJson<{ events: AdminUsageEvent[] }>('/auth/admin/usage?limit=100');
  adminUsageEvents = payload.events;
  renderAdminUsage();
  if (!keepStatus) {
    setAdminStatus('');
  }
};

const refreshAdminTokensForSelection = async () => {
  if (!selectedAdminUserId) {
    adminTokens = [];
    renderAdminTokens();
    return;
  }

  setAdminStatus('Loading tokens...');
  try {
    const query = new URLSearchParams({ userId: selectedAdminUserId });
    const payload = await adminApiJson<{ tokens: AdminTokenMeta[] }>(`/auth/admin/tokens?${query.toString()}`);
    adminTokens = payload.tokens;
    renderAdminTokens();
    setAdminStatus('');
  } catch (err) {
    adminTokens = [];
    renderAdminTokens();
    setAdminStatus(err instanceof Error ? err.message : 'Failed to load tokens', true);
  }
};

const refreshAdminData = async (keepStatus = false) => {
  const previousSelectedUserId = selectedAdminUserId;
  if (!keepStatus) {
    setAdminStatus('Loading access data...');
  }

  const payload = await adminApiJson<{ users: AdminUser[] }>('/auth/admin/users?includeDisabled=true');
  adminUsers = payload.users;
  syncAdminSelection();
  renderAdminUsers();
  if (previousSelectedUserId !== selectedAdminUserId) {
    hideAdminTokenOutput();
  }
  await refreshAdminTokensForSelection();
  await refreshAdminUsage(true);
};

const copyAdminFieldValue = async (field: HTMLTextAreaElement, successMessage: string) => {
  const value = field.value.trim();
  if (!value) {
    setAdminStatus('Nothing to copy yet.', true);
    return;
  }

  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
    } else {
      field.focus();
      field.select();
      document.execCommand('copy');
    }
    setAdminStatus(successMessage);
  } catch {
    field.focus();
    field.select();
    setAdminStatus('Copy failed. Copy the selected text manually.', true);
  }
};

const getCaptionTracks = (): TextTrack[] => {
  const tracks: TextTrack[] = [];
  for (let i = 0; i < videoEl.textTracks.length; i += 1) {
    const track = videoEl.textTracks[i];
    if (track.kind === 'captions' || track.kind === 'subtitles') {
      tracks.push(track);
    }
  }
  return tracks;
};

const applyCaptionMode = () => {
  for (const track of getCaptionTracks()) {
    track.mode = captionsEnabled ? 'showing' : 'disabled';
  }
};

const refreshCaptionsUi = (): boolean => {
  const canUseBurnIn = Boolean(activeChannel && !isRadio(activeChannel));

  if (burnInCaptionsEnabled) {
    captionsToggleBtn.disabled = !canUseBurnIn;
    captionsToggleBtn.textContent = 'Subtitles: On';
    return true;
  }

  const tracks = getCaptionTracks();
  if (tracks.length === 0) {
    captionsToggleBtn.disabled = !canUseBurnIn;
    captionsToggleBtn.textContent = 'Subtitles: Off';
    return false;
  }

  captionsToggleBtn.disabled = !canUseBurnIn;
  captionsToggleBtn.textContent = captionsEnabled ? 'Subtitles: On' : 'Subtitles: Off';
  applyCaptionMode();
  return true;
};

const clearCaptionDiscovery = () => {
  if (captionDiscoveryTimer !== null) {
    window.clearInterval(captionDiscoveryTimer);
    captionDiscoveryTimer = null;
  }
};

const startCaptionDiscovery = (sessionId: number) => {
  clearCaptionDiscovery();

  let triesLeft = CAPTION_DISCOVERY_TRIES;
  const check = () => {
    if (sessionId !== playSessionId) {
      clearCaptionDiscovery();
      return;
    }

    const found = refreshCaptionsUi();
    if (found || triesLeft <= 0) {
      clearCaptionDiscovery();
      return;
    }

    triesLeft -= 1;
  };

  check();
  captionDiscoveryTimer = window.setInterval(check, CAPTION_DISCOVERY_INTERVAL_MS);
};

const clearRetryTimer = () => {
  if (retryTimer !== null) {
    window.clearTimeout(retryTimer);
    retryTimer = null;
  }
};

const showToast = (message: string, kind: 'info' | 'error', timeoutMs: number) => {
  if (activeToast && activeToast.element.parentElement) {
    if (activeToast.message === message && activeToast.kind === kind) {
      window.clearTimeout(activeToast.timeoutId);
      const activeElement = activeToast.element;
      activeToast.timeoutId = window.setTimeout(() => {
        if (activeToast?.element === activeElement) {
          activeElement.remove();
          activeToast = null;
        }
      }, timeoutMs);
      return;
    }

    window.clearTimeout(activeToast.timeoutId);
    activeToast.element.remove();
    activeToast = null;
  }

  const toast = document.createElement('div');
  toast.className = `toast ${kind}`;

  const text = document.createElement('div');
  text.className = 'toast-message';
  text.textContent = message;

  const closeBtn = document.createElement('button');
  closeBtn.className = 'toast-close';
  closeBtn.type = 'button';
  closeBtn.textContent = 'Dismiss';

  const removeToast = () => {
    if (toast.parentElement) {
      toast.remove();
    }
    if (activeToast?.element === toast) {
      activeToast = null;
    }
  };

  closeBtn.addEventListener('click', removeToast);

  toast.appendChild(text);
  toast.appendChild(closeBtn);
  toastContainer.appendChild(toast);

  const timeoutId = window.setTimeout(removeToast, timeoutMs);
  activeToast = { message, kind, element: toast, timeoutId };
};

const setPlaybackStatus = (
  message: string,
  kind: 'info' | 'error' = 'info',
  options: { timeoutMs?: number; persistent?: boolean } = {},
) => {
  if (!options.persistent) {
    clearPlaybackStatus();
    showToast(message, kind, options.timeoutMs ?? (kind === 'error' ? 8000 : 5000));
    return;
  }

  if (playbackStatusTimer !== null) {
    window.clearTimeout(playbackStatusTimer);
    playbackStatusTimer = null;
  }

  playbackStatusEl.hidden = false;
  playbackStatusEl.classList.toggle('error', kind === 'error');
  playbackStatusTextEl.textContent = message;

  if (options.timeoutMs) {
    const timeoutMs = options.timeoutMs;
    playbackStatusTimer = window.setTimeout(() => {
      clearPlaybackStatus();
    }, timeoutMs);
  }
};

const clearPlaybackStatus = () => {
  if (playbackStatusTimer !== null) {
    window.clearTimeout(playbackStatusTimer);
    playbackStatusTimer = null;
  }

  playbackStatusEl.hidden = true;
  playbackStatusEl.classList.remove('error');
  playbackStatusTextEl.textContent = '';
  hideFailingChannelBtn.hidden = true;
};

playbackStatusCloseBtn.addEventListener('click', () => {
  clearPlaybackStatus();
});

const setModeUi = () => {
  const tvMode = settings.mode === 'tv';
  tvFilterRowEl.hidden = !tvMode;
  tvFilterEl.disabled = !tvMode;
};

const syncControlValues = () => {
  modeFilterEl.value = settings.mode;
  tvFilterEl.value = settings.tvFilter;
  hdProcessingModeEl.value = settings.hdProcessingMode;
  transcodeProfileEl.value = settings.transcodeProfile;
  channelSortEl.value = settings.channelSort;
  guideSnippetsToggleBtn.textContent = `Guide Detail: ${settings.showGuideSnippets ? 'On' : 'Off'}`;
  moreInfoToggleBtn.textContent = `More info: ${settings.showPlaybackDetails ? 'On' : 'Off'}`;
};

const setVisibilityFilterUi = () => {
  const tvMode = visibilityMode === 'tv';
  modalTvFilterRowEl.hidden = !tvMode;
  modalTvFilterEl.disabled = !tvMode;
};

const syncVisibilityControlValues = () => {
  modalModeFilterEl.value = visibilityMode;
  modalTvFilterEl.value = visibilityTvFilter;
};

const setHiddenState = (channel: Channel, hidden: boolean) => {
  const id = channelId(channel);
  const hiddenSet = new Set(settings.hiddenChannelIds);

  if (hidden) {
    hiddenSet.add(id);
  } else {
    hiddenSet.delete(id);
  }

  settings.hiddenChannelIds = [...hiddenSet];
  saveSettings(settings);
};

const normalizeCodecLabel = (codec: string | null): string | null => {
  if (!codec) return null;
  const key = codec.toLowerCase();

  const map: Record<string, string> = {
    mpeg2video: 'MPEG-2',
    h264: 'H.264',
    hevc: 'H.265',
    aac_latm: 'AAC-LATM',
    aac: 'AAC',
    mp2: 'MP2',
  };

  return map[key] ?? codec.toUpperCase();
};

const formatVideoClass = (video: StreamInfo['video']): string | null => {
  if (!video?.width || !video?.height) return null;

  const minDim = Math.min(video.width, video.height);
  if (minDim <= 576) return '[SD]';
  if (minDim <= 720) return '[720p]';
  if (minDim <= 1080) return '[1080p]';
  if (minDim <= 2160) return '[4K]';
  return `[${video.width}x${video.height}]`;
};

const formatStreamInfoSummary = (info: StreamInfo | null, loading: boolean): string => {
  if (loading) return 'Probing stream...';
  if (!info) return 'Stream info unavailable';

  const video = info.video
    ? [
        formatVideoClass(info.video) ?? (info.video.width && info.video.height ? `${info.video.width}x${info.video.height}` : null),
        normalizeCodecLabel(info.video.codec),
        info.video.fps ? `${info.video.fps}fps` : null,
      ].filter(Boolean).join(' ')
    : 'Audio only';

  const audio = info.audio
    ? [
        normalizeCodecLabel(info.audio.codec) ?? 'AUDIO',
        info.audio.channels ? `${info.audio.channels}ch` : null,
        info.audio.sampleRate ? `${Math.round(info.audio.sampleRate / 1000)}kHz` : null,
      ].filter(Boolean).join(' ')
    : 'No audio';

  const subtitles = info.hasSubtitles ? `Subs: ${info.subtitleTracks}` : 'Subs: none';
  return `${video} | ${audio} | ${subtitles}`;
};

const isAutoplayBlockedMessage = (message: string): boolean => {
  const normalized = message.toLowerCase();
  return (
    normalized.includes('didn\'t interact') ||
    normalized.includes('user did not interact') ||
    normalized.includes('notallowederror') ||
    normalized.includes('autoplay')
  );
};

type RetryPolicy = {
  category: 'network' | 'tuner' | 'transcode' | 'captions' | 'generic';
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
};

const classifyRetryPolicy = (message: string, captionsBurnInEnabled: boolean): RetryPolicy => {
  const normalized = message.toLowerCase();

  if (captionsBurnInEnabled && (normalized.includes('transcoder could not open stream') || normalized.includes('subtitle'))) {
    return { category: 'captions', maxRetries: 1, baseDelayMs: 700, maxDelayMs: 1200 };
  }

  if (normalized.includes('busy') || normalized.includes('slot') || normalized.includes('stream not found')) {
    return { category: 'tuner', maxRetries: 3, baseDelayMs: 450, maxDelayMs: 1800 };
  }

  if (normalized.includes('network') || normalized.includes('timeout') || normalized.includes('unavailable') || normalized.includes('connection lost')) {
    return { category: 'network', maxRetries: 4, baseDelayMs: 650, maxDelayMs: 2600 };
  }

  if (normalized.includes('decode') || normalized.includes('unsupported') || normalized.includes('transcode') || normalized.includes('format')) {
    return { category: 'transcode', maxRetries: 2, baseDelayMs: 700, maxDelayMs: 2200 };
  }

  return { category: 'generic', maxRetries: MAX_RETRIES, baseDelayMs: 850, maxDelayMs: 2800 };
};

const computeRetryDelayMs = (attempt: number, policy: RetryPolicy): number => {
  const scaled = Math.round(policy.baseDelayMs * Math.pow(1.45, Math.max(0, attempt - 1)));
  return Math.min(policy.maxDelayMs, scaled);
};

const getPlaybackModeLabel = (channel: Channel): string => {
  const url = streamUrl(channel, {
    forceTranscode: burnInCaptionsEnabled && !isRadio(channel),
    hdProcessingMode: settings.hdProcessingMode,
    captionsMode: burnInCaptionsEnabled ? 'burn' : 'none',
    transcodeProfile: settings.transcodeProfile,
  });

  if (url.startsWith('/hdhomerun-transcode/')) {
    const hdMode = settings.hdProcessingMode;
    const profile = hdMode === 'transcode-quality' || hdMode === 'transcode-balanced' || hdMode === 'transcode-low'
      ? hdMode.replace('transcode-', '')
      : settings.transcodeProfile;
    return `Transcode (${profile})`;
  }
  if (url.startsWith('/hdhomerun-remux/')) return 'HD remux (copy)';
  if (url.startsWith('/hdhomerun-radio/')) return 'Radio passthrough';
  return 'TV passthrough';
};

const fetchStreamInfo = async (showLoading: boolean = false) => {
  if (!activeChannel) {
    currentStreamInfo = null;
    streamInfoLoading = false;
    renderNowPlayingBar();
    return;
  }

  const token = ++streamInfoRequestToken;
  if (showLoading) {
    streamInfoLoading = true;
    renderNowPlayingBar();
  }

  try {
    const source = encodeURIComponent(activeChannel.URL);
    const res = await fetch(`/stream-info?source=${source}`);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const data = await res.json() as StreamInfo;
    if (token !== streamInfoRequestToken) return;

    currentStreamInfo = data;
    streamInfoLoading = false;
    renderNowPlayingBar();
  } catch (err) {
    if (token !== streamInfoRequestToken) return;
    if (showLoading) {
      currentStreamInfo = null;
    }
    streamInfoLoading = false;
    renderNowPlayingBar();
  }
};

const renderNowPlayingBar = () => {
  if (!activeChannel) {
    nowPlaying.innerHTML = '';
    return;
  }

  const guideData = currentNowNextData[activeChannel.URL] as Record<string, unknown> | undefined;

  nowPlaying.innerHTML = '';
  nowPlaying.classList.toggle('compact-guide', !settings.showGuideSnippets);

  const channelName = document.createElement('div');
  channelName.className = 'channel-name-display';
  channelName.textContent = `${activeChannel.GuideNumber}  ${activeChannel.GuideName}`;
  nowPlaying.appendChild(channelName);

  if (!settings.showGuideSnippets && guideData && (guideData.now || guideData.next)) {
    const inlineGuide = document.createElement('div');
    inlineGuide.className = 'now-playing-inline-guide';

    if (guideData.now) {
      const now = guideData.now as Record<string, unknown>;
      const nowCell = document.createElement('span');
      nowCell.className = 'now-inline-cell now-inline-now';
      nowCell.textContent = `Now: ${String(now.title ?? '')}`;
      inlineGuide.appendChild(nowCell);
    }

    if (guideData.next) {
      const next = guideData.next as Record<string, unknown>;
      const nextCell = document.createElement('span');
      nextCell.className = 'now-inline-cell now-inline-next';
      nextCell.textContent = `Next: ${String(next.title ?? '')}`;
      inlineGuide.appendChild(nextCell);
    }

    nowPlaying.appendChild(inlineGuide);
  }

  const badges = document.createElement('div');
  badges.className = 'now-playing-badges';

  if (burnInCaptionsEnabled && !isRadio(activeChannel)) {
    const ccBadge = document.createElement('span');
    ccBadge.className = 'cc-badge';
    ccBadge.textContent = 'CC';
    badges.appendChild(ccBadge);
  }

  if (settings.showPlaybackDetails) {
    const modeBadge = document.createElement('span');
    modeBadge.className = 'stream-mode-badge';
    modeBadge.textContent = getPlaybackModeLabel(activeChannel);
    badges.appendChild(modeBadge);
  }

  if (badges.childElementCount > 0) {
    nowPlaying.appendChild(badges);
  }

  if (settings.showPlaybackDetails) {
    const streamInfo = document.createElement('span');
    streamInfo.className = 'stream-info';
    streamInfo.textContent = formatStreamInfoSummary(currentStreamInfo, streamInfoLoading);
    streamInfo.title = streamInfo.textContent;
    nowPlaying.appendChild(streamInfo);
  }
};

const startChannelPlayback = (channel: Channel, resetFailures: boolean) => {
  resumePlayBtn.hidden = true;
  clearRetryTimer();
  clearCaptionDiscovery();
  captionsToggleBtn.disabled = true;
  captionsToggleBtn.textContent = 'Captions: Checking...';

  if (resetFailures || !activeChannel || channelId(activeChannel) !== channelId(channel)) {
    activeChannelFailureCount = 0;
  }

  const subtitlePreference = getSubtitlePreference(channel);
  burnInCaptionsEnabled = subtitlePreference === 'burn' && !isRadio(channel);
  captionsEnabled = subtitlePreference === 'native';

  activeChannel = channel;
  settings.lastChannelId = channelId(channel);
  saveSettings(settings);
  currentStreamInfo = null;
  streamInfoLoading = false;
  streamInfoRequestToken += 1;
  const sessionId = ++playSessionId;
  hideFailingChannelBtn.hidden = true;
  setPlaybackStatus('Connecting to stream...');

  renderNowPlayingBar();

  refreshGuideDisplay();
  if (isRadio(channel)) {
    mainEl.classList.add('radio-mode');
    radioName.textContent = channel.GuideName;
  } else {
    mainEl.classList.remove('radio-mode');
    radioName.textContent = '';
  }

  const stream = streamUrl(channel, {
    forceTranscode: burnInCaptionsEnabled && !isRadio(channel),
    hdProcessingMode: settings.hdProcessingMode,
    captionsMode: burnInCaptionsEnabled ? 'burn' : 'none',
    transcodeProfile: settings.transcodeProfile,
  });

  void fetchStreamInfo(true);

  playStream(videoEl, stream, {
    onError: (message) => {
      if (sessionId !== playSessionId) return;
      if (!activeChannel || channelId(activeChannel) !== channelId(channel)) return;

      if (isAutoplayBlockedMessage(message)) {
        setPlaybackStatus('Playback is blocked by browser autoplay policy. Click the video controls or reselect the channel to start.', 'info');
        updateResumePlayButton();
        return;
      }

      activeChannelFailureCount += 1;

      const retryPolicy = classifyRetryPolicy(message, burnInCaptionsEnabled);

      if (retryPolicy.category === 'captions') {
        burnInCaptionsEnabled = false;
        setSubtitlePreference(channel, 'off');
        setPlaybackStatus('Burn-in subtitle stream failed. Retrying without burn-in captions...', 'info', { timeoutMs: 2600 });
        retryTimer = window.setTimeout(() => {
          startChannelPlayback(channel, false);
        }, retryPolicy.baseDelayMs);
        return;
      }

      if (activeChannelFailureCount <= retryPolicy.maxRetries) {
        const delayMs = computeRetryDelayMs(activeChannelFailureCount, retryPolicy);
        const delaySeconds = (delayMs / 1000).toFixed(delayMs >= 10000 ? 0 : 1);
        setPlaybackStatus(
          `Stream issue: ${message}. Retrying ${activeChannelFailureCount}/${retryPolicy.maxRetries} in ${delaySeconds}s...`,
          'error',
        );
        retryTimer = window.setTimeout(() => {
          startChannelPlayback(channel, false);
        }, delayMs);
        return;
      }

      setPlaybackStatus('Channel failed repeatedly. Try another channel, or hide this one.', 'error', { timeoutMs: 20000 });
      hideFailingChannelBtn.hidden = false;
    },
  });
};

const filteredChannels = (): Channel[] => {
  const hiddenSet = new Set(settings.hiddenChannelIds);
  const favoriteSet = new Set(settings.favoriteChannelIds);

  const filtered = allChannels.filter((channel) => {
    if (hiddenSet.has(channelId(channel))) return false;

    if (settings.mode === 'radio') {
      return isRadio(channel);
    }

    if (isRadio(channel)) return false;
    if (settings.tvFilter === 'both') return true;
    if (settings.tvFilter === 'hd') return Boolean(channel.HD);
    return !channel.HD;
  });

  const query = channelSearchQuery.trim().toLowerCase();
  const searched = query
    ? filtered.filter((channel) =>
        channel.GuideName.toLowerCase().includes(query) ||
        channel.GuideNumber.toLowerCase().includes(query),
      )
    : filtered;

  searched.sort((a, b) => {
    const aId = channelId(a);
    const bId = channelId(b);
    const aFav = favoriteSet.has(aId) ? 1 : 0;
    const bFav = favoriteSet.has(bId) ? 1 : 0;
    if (aFav !== bFav) return bFav - aFav;

    if (settings.channelSort === 'name') {
      const byName = a.GuideName.localeCompare(b.GuideName);
      if (byName !== 0) return byName;
      return compareChannelNumbers(a, b);
    }

    return compareChannelNumbers(a, b);
  });

  return searched;
};

const setDiagnosticsStatus = (message: string, isError = false) => {
  diagnosticsStatusEl.textContent = message;
  diagnosticsStatusEl.classList.toggle('error', isError);
};

const formatDuration = (seconds: number): string => {
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
};

const renderDiagnostics = () => {
  if (!diagnosticsData) {
    diagnosticsSummaryEl.textContent = 'No diagnostics data loaded yet.';
    diagnosticsJsonEl.textContent = '';
    return;
  }

  const summary = [
    `Uptime ${formatDuration(diagnosticsData.uptimeSeconds)} • Active sessions ${diagnosticsData.playback.activeSessions}/${diagnosticsData.playback.maxConcurrentStreams}`,
    `Requests: TV passthrough ${diagnosticsData.playback.requests.passthrough}, remux ${diagnosticsData.playback.requests.remux}, radio ${diagnosticsData.playback.requests.radio}, transcode ${diagnosticsData.playback.requests.transcode}`,
    `Session rejects ${diagnosticsData.playback.session.rejected}, forced takeovers ${diagnosticsData.playback.session.forcedTakeover}, avg session ${Math.round(diagnosticsData.playback.session.averageDurationMs / 1000)}s`,
    `Cooldowns applied ${diagnosticsData.playback.tunerProtection.cooldownApplied}, total wait ${(diagnosticsData.playback.tunerProtection.cooldownWaitTotalMs / 1000).toFixed(1)}s`,
  ];
  diagnosticsSummaryEl.textContent = summary.join(' | ');
  diagnosticsJsonEl.textContent = JSON.stringify(diagnosticsData, null, 2);
};

const refreshDiagnostics = async () => {
  diagnosticsRefreshBtn.disabled = true;
  setDiagnosticsStatus('Loading diagnostics...');

  try {
    const res = await fetch('/diagnostics/streams', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    diagnosticsData = await res.json() as StreamDiagnostics;
    renderDiagnostics();
    setDiagnosticsStatus(`Updated ${new Date(diagnosticsData.generatedAt).toLocaleTimeString()}`);
  } catch (err) {
    setDiagnosticsStatus(err instanceof Error ? err.message : 'Failed to load diagnostics', true);
  } finally {
    diagnosticsRefreshBtn.disabled = false;
  }
};

const visibilityFilterMatches = (channel: Channel): boolean => {
  if (visibilityMode === 'radio') {
    return isRadio(channel);
  }

  if (isRadio(channel)) return false;
  if (visibilityTvFilter === 'both') return true;
  if (visibilityTvFilter === 'hd') return Boolean(channel.HD);
  return !channel.HD;
};

const renderVisibilityList = (
  container: HTMLElement,
  channels: Channel[],
  actionText: string,
  action: (channel: Channel) => void,
  emptyText: string,
) => {
  container.innerHTML = '';

  if (channels.length === 0) {
    const msg = document.createElement('p');
    msg.className = 'channel-empty';
    msg.textContent = emptyText;
    container.appendChild(msg);
    return;
  }

  const list = document.createElement('ul');
  list.className = 'visibility-items';

  for (const channel of channels) {
    const item = document.createElement('li');
    item.className = 'visibility-item';

    const moveBtn = document.createElement('button');
    moveBtn.type = 'button';
    moveBtn.className = 'visibility-move-btn';
    moveBtn.textContent = `${channel.GuideNumber} ${channel.GuideName}`;
    moveBtn.title = actionText;
    moveBtn.addEventListener('click', () => action(channel));

    item.appendChild(moveBtn);
    list.appendChild(item);
  }

  container.appendChild(list);
};

const renderVisibilityModal = () => {
  const hiddenSet = new Set(settings.hiddenChannelIds);
  const visibleChannels = allChannels.filter((channel) => !hiddenSet.has(channelId(channel)) && visibilityFilterMatches(channel));
  const hiddenChannels = allChannels.filter((channel) => hiddenSet.has(channelId(channel)) && visibilityFilterMatches(channel));

  renderVisibilityList(
    visibleChannelListEl,
    visibleChannels,
    'Hide channel',
    (channel) => {
      setHiddenState(channel, true);
      renderVisibilityModal();
      renderChannels();
    },
    'No visible channels.',
  );

  renderVisibilityList(
    hiddenChannelListEl,
    hiddenChannels,
    'Show channel',
    (channel) => {
      setHiddenState(channel, false);
      renderVisibilityModal();
      renderChannels();
    },
    'No hidden channels.',
  );
};

const normalizeGuideName = (value: string): string => {
  return value
    .toUpperCase()
    .replace(/\bHD\b/g, ' ')
    .replace(/\bSD\b/g, ' ')
    .replace(/\bTV\b/g, ' ')
    .replace(/\bCHANNEL\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
};

const guideNameScore = (a: string, b: string): number => {
  const na = normalizeGuideName(a);
  const nb = normalizeGuideName(b);
  if (!na || !nb) return 0;
  if (na === nb) return 100;
  if (na.includes(nb) || nb.includes(na)) return 85;

  const ta = new Set(na.split(/[^A-Z0-9]+/).filter(Boolean));
  const tb = new Set(nb.split(/[^A-Z0-9]+/).filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return 0;

  let overlap = 0;
  for (const token of ta) {
    if (tb.has(token)) overlap += 1;
  }
  return Math.round((overlap / Math.max(ta.size, tb.size)) * 70);
};

const remapNowNextByChannelName = (raw: Record<string, unknown>): Record<string, unknown> => {
  const keys = Object.keys(raw);
  if (keys.length === 0) return raw;

  // Already keyed by HDHomeRun stream URLs.
  if (keys.some((k) => k.startsWith('http://') || k.startsWith('https://'))) {
    return raw;
  }

  const entries = keys.map((key) => {
    const payload = raw[key] as Record<string, unknown>;
    return {
      key,
      payload,
      channelName: typeof payload?.channelName === 'string' ? payload.channelName : key,
    };
  });

  const mapped: Record<string, unknown> = {};
  for (const channel of allChannels) {
    let best: { payload: Record<string, unknown>; score: number } | null = null;
    for (const entry of entries) {
      const score = guideNameScore(channel.GuideName, entry.channelName);
      if (!best || score > best.score) {
        best = { payload: entry.payload, score };
      }
    }

    if (best && best.score >= 60 && (best.payload.now || best.payload.next)) {
      mapped[channel.URL] = best.payload;
    }
  }

  return Object.keys(mapped).length > 0 ? mapped : raw;
};

const parseXmltvDate = (value: unknown): Date | null => {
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

const fetchNowNextData = async () => {
  try {
    const res = await fetch('/epg/now-next');
    if (res.ok) {
      const raw = await res.json() as Record<string, unknown>;
      currentNowNextData = remapNowNextByChannelName(raw);
    }
  } catch (err) {
    console.error('[epg] failed to fetch now/next:', err);
  }
};

const refreshGuideDisplay = () => {
  if (!activeChannel) return;
  const guidePanel = document.getElementById('guide-panel')!;
  const guideData = currentNowNextData[activeChannel.URL] as Record<string, unknown> | undefined;
  guidePanel.classList.toggle('compact', !settings.showGuideSnippets);

  guidePanel.innerHTML = '';
  renderNowPlayingBar();

  if (!guideData || (!guideData.now && !guideData.next)) {
    guidePanel.innerHTML = '<p class="guide-empty">No guide data available.</p>';
    return;
  }

  if (!settings.showGuideSnippets) {
    return;
  }

  if (guideData.now) {
    const now = guideData.now as Record<string, unknown>;
    const nowCard = document.createElement('div');
    nowCard.className = 'guide-card guide-card-now';
    const startTime = parseXmltvDate(now.start);
    const stopTime = parseXmltvDate(now.stop);
    const nowTimeLabel = startTime && stopTime
      ? `${startTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} - ${stopTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
      : 'Time unavailable';
    nowCard.innerHTML = `
      <div class="guide-card-time">Now: ${nowTimeLabel}</div>
      <div class="guide-card-title">${now.title}</div>
      ${now.desc ? `<div class="guide-card-desc">${now.desc}</div>` : ''}
    `;
    guidePanel.appendChild(nowCard);
  }

  if (guideData.next) {
    const next = guideData.next as Record<string, unknown>;
    const nextCard = document.createElement('div');
    nextCard.className = 'guide-card guide-card-next';
    const startTime = parseXmltvDate(next.start);
    const stopTime = parseXmltvDate(next.stop);
    const nextTimeLabel = startTime && stopTime
      ? `${startTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} - ${stopTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
      : 'Time unavailable';
    nextCard.innerHTML = `
      <div class="guide-card-time">Next: ${nextTimeLabel}</div>
      <div class="guide-card-title">${next.title}</div>
      ${next.desc ? `<div class="guide-card-desc">${next.desc}</div>` : ''}
    `;
    guidePanel.appendChild(nextCard);
  }
};

const renderChannels = () => {
  const channels = filteredChannels();
  const hiddenSet = new Set(settings.hiddenChannelIds);
  const hiddenInView = allChannels.filter((ch) => {
    if (!hiddenSet.has(channelId(ch))) return false;
    if (settings.mode === 'radio') return isRadio(ch);
    if (isRadio(ch)) return false;
    if (settings.tvFilter === 'both') return true;
    if (settings.tvFilter === 'hd') return Boolean(ch.HD);
    return !ch.HD;
  }).length;
  visibilityBtn.textContent = `Channel visibility (${hiddenInView} hidden)`;
  renderChannelList(channelContainer, channels, (channel) => {
    startChannelPlayback(channel, true);
    closeMobileSidebar();
  }, currentNowNextData as Record<string, Record<string, unknown>>, {
    activeChannelUrl: activeChannel?.URL,
    favoriteChannelIds: new Set(settings.favoriteChannelIds),
    onToggleFavorite: (channel) => {
      const id = channelId(channel);
      setFavoriteState(channel, !new Set(settings.favoriteChannelIds).has(id));
      renderChannels();
    },
  });

  if (pendingScrollToActiveChannel) {
    pendingScrollToActiveChannel = false;
    window.requestAnimationFrame(() => {
      scrollActiveChannelIntoView();
    });
  }
};

mobileSidebarOpenBtn.addEventListener('click', () => {
  openMobileSidebar();
});

mobileSidebarCloseBtn.addEventListener('click', () => {
  closeMobileSidebar();
});

mobileSidebarBackdrop.addEventListener('click', () => {
  closeMobileSidebar();
});

syncControlValues();
setModeUi();
syncVisibilityControlValues();
setVisibilityFilterUi();
channelSearchEl.value = '';

const updateMode = (value: string) => {
  settings.mode = value === 'radio' ? 'radio' : 'tv';
  saveSettings(settings);
  syncControlValues();
  setModeUi();
  renderChannels();
};

const updateTvFilter = (value: string) => {
  settings.tvFilter = value === 'sd' || value === 'hd' || value === 'both' ? value : 'both';
  saveSettings(settings);
  syncControlValues();
  renderChannels();
};

modeFilterEl.addEventListener('change', () => {
  updateMode(modeFilterEl.value);
});

modalModeFilterEl.addEventListener('change', () => {
  visibilityMode = modalModeFilterEl.value === 'radio' ? 'radio' : 'tv';
  syncVisibilityControlValues();
  setVisibilityFilterUi();
  renderVisibilityModal();
});

tvFilterEl.addEventListener('change', () => {
  updateTvFilter(tvFilterEl.value);
});

channelSearchEl.addEventListener('input', () => {
  channelSearchQuery = channelSearchEl.value;
  renderChannels();
});

channelSortEl.addEventListener('change', () => {
  settings.channelSort = channelSortEl.value === 'name' ? 'name' : 'number';
  saveSettings(settings);
  renderChannels();
});

transcodeProfileEl.addEventListener('change', () => {
  const value = transcodeProfileEl.value;
  settings.transcodeProfile = value === 'quality' || value === 'low' || value === 'balanced' ? value : 'balanced';
  saveSettings(settings);

  if (activeChannel && !isRadio(activeChannel) && (!activeChannel.HD || burnInCaptionsEnabled || settings.hdProcessingMode === 'transcode')) {
    setPlaybackStatus(`Applying ${settings.transcodeProfile} transcode profile...`, 'info', { timeoutMs: 2000 });
    startChannelPlayback(activeChannel, true);
  }
  renderNowPlayingBar();
});

hdProcessingModeEl.addEventListener('change', () => {
  const value = hdProcessingModeEl.value;
  settings.hdProcessingMode = value === 'remux' || value === 'passthrough' ||
    value === 'transcode-quality' || value === 'transcode-balanced' || value === 'transcode-low'
    ? value
    : 'passthrough';
  saveSettings(settings);

  if (activeChannel && !isRadio(activeChannel) && activeChannel.HD && !burnInCaptionsEnabled) {
    setPlaybackStatus(`Applying HD mode: ${settings.hdProcessingMode}.`, 'info', { timeoutMs: 2000 });
    startChannelPlayback(activeChannel, true);
  }
  renderNowPlayingBar();
});

modalTvFilterEl.addEventListener('change', () => {
  const value = modalTvFilterEl.value;
  visibilityTvFilter = value === 'sd' || value === 'hd' || value === 'both' ? value : 'both';
  syncVisibilityControlValues();
  renderVisibilityModal();
});

visibilityBtn.addEventListener('click', () => {
  reopenSettingsAfterSubModalClose = !settingsModal.hidden;
  settingsModal.hidden = true;
  syncVisibilityControlValues();
  setVisibilityFilterUi();
  visibilityModal.hidden = false;
  renderVisibilityModal();
});

diagnosticsBtn.addEventListener('click', () => {
  reopenSettingsAfterSubModalClose = !settingsModal.hidden;
  settingsModal.hidden = true;
  diagnosticsModal.hidden = false;
  void refreshDiagnostics();
});

settingsBtn.addEventListener('click', () => {
  reopenSettingsAfterSubModalClose = false;
  settingsModal.hidden = false;
});

settingsCloseBtn.addEventListener('click', () => {
  settingsModal.hidden = true;
});

settingsModal.addEventListener('click', (event) => {
  if (event.target === settingsModal) {
    settingsModal.hidden = true;
  }
});

visibilityClose.addEventListener('click', () => {
  visibilityModal.hidden = true;
  restoreSettingsModalIfNeeded();
});

visibilityModal.addEventListener('click', (event) => {
  if (event.target === visibilityModal) {
    visibilityModal.hidden = true;
    restoreSettingsModalIfNeeded();
  }
});

diagnosticsCloseBtn.addEventListener('click', () => {
  diagnosticsModal.hidden = true;
  restoreSettingsModalIfNeeded();
});

diagnosticsModal.addEventListener('click', (event) => {
  if (event.target === diagnosticsModal) {
    diagnosticsModal.hidden = true;
    restoreSettingsModalIfNeeded();
  }
});

diagnosticsRefreshBtn.addEventListener('click', () => {
  void refreshDiagnostics();
});

showAllBtn.addEventListener('click', () => {
  settings.hiddenChannelIds = [];
  saveSettings(settings);
  renderVisibilityModal();
  renderChannels();
});

videoEl.addEventListener('playing', () => {
  resumePlayBtn.hidden = true;
  activeChannelFailureCount = 0;
  hideFailingChannelBtn.hidden = true;
  clearPlaybackStatus();
});

resumePlayBtn.addEventListener('click', () => {
  if (!activeChannel) return;
  startChannelPlayback(activeChannel, true);
});

hideFailingChannelBtn.addEventListener('click', () => {
  if (!activeChannel) return;
  setHiddenState(activeChannel, true);
  clearRetryTimer();
  destroyPlayer();
  setPlaybackStatus('Channel hidden. Select another channel.', 'info');
  hideFailingChannelBtn.hidden = true;
  renderVisibilityModal();
  renderChannels();
});

captionsToggleBtn.addEventListener('click', () => {
  if (captionsToggleBtn.disabled) return;

  if (burnInCaptionsEnabled) {
    burnInCaptionsEnabled = false;
    if (activeChannel) {
      setSubtitlePreference(activeChannel, 'off');
    }
    setPlaybackStatus('Burn-in captions disabled.', 'info');
    if (activeChannel) startChannelPlayback(activeChannel, true);
    refreshCaptionsUi();
    return;
  }

  if (getCaptionTracks().length === 0) {
    if (activeChannel && !isRadio(activeChannel)) {
      burnInCaptionsEnabled = true;
      setSubtitlePreference(activeChannel, 'burn');
      setPlaybackStatus('Using burn-in captions (experimental).', 'info');
      startChannelPlayback(activeChannel, true);
      return;
    }

    setPlaybackStatus('No selectable captions were exposed by this stream.', 'error');
    return;
  }
  captionsEnabled = !captionsEnabled;
  if (activeChannel) {
    setSubtitlePreference(activeChannel, captionsEnabled ? 'native' : 'off');
  }
  applyCaptionMode();
  refreshCaptionsUi();
});

guideSnippetsToggleBtn.addEventListener('click', () => {
  settings.showGuideSnippets = !settings.showGuideSnippets;
  saveSettings(settings);
  syncControlValues();
  refreshGuideDisplay();
});

moreInfoToggleBtn.addEventListener('click', () => {
  settings.showPlaybackDetails = !settings.showPlaybackDetails;
  saveSettings(settings);
  syncControlValues();
  renderNowPlayingBar();
});

videoEl.addEventListener('loadedmetadata', () => {
  startCaptionDiscovery(playSessionId);
});

videoEl.addEventListener('emptied', () => {
  clearCaptionDiscovery();
  refreshCaptionsUi();
});

videoEl.textTracks.addEventListener('addtrack', () => {
  refreshCaptionsUi();
});

videoEl.textTracks.addEventListener('removetrack', () => {
  refreshCaptionsUi();
});

// EPG settings functions
const updateEpgModeUi = () => {
  const builtin = epgModeBuiltinEl.checked;
  epgBuiltinSectionEl.hidden = !builtin;
  epgExternalSectionEl.hidden = builtin;
};

const setEpgPickerInfo = (message: string, kind: 'info' | 'error' = 'info') => {
  epgPickerInfo.textContent = message;
  epgPickerInfo.classList.toggle('error', kind === 'error');
};

const getSelectedIptvOrgSite = (): IptvOrgChannelSite | null => {
  const selected = filteredIptvOrgSites.find((site) => site.slug === epgSiteSelectEl.value);
  return selected ?? filteredIptvOrgSites[0] ?? null;
};

const renderIptvOrgFileOptions = () => {
  const site = getSelectedIptvOrgSite();
  epgSiteFileSelectEl.innerHTML = '';

  if (!site) {
    setEpgPickerInfo('No matching iptv-org sites found. Try a broader filter.', 'error');
    return;
  }

  for (const file of site.files) {
    const option = document.createElement('option');
    option.value = file.path;
    option.textContent = file.variant ? `${file.variant}  (${file.name})` : file.name;
    epgSiteFileSelectEl.appendChild(option);
  }

  if (site.files.length > 0) {
    epgSiteFileSelectEl.selectedIndex = 0;
    setEpgPickerInfo(`Showing ${site.files.length} XML list${site.files.length === 1 ? '' : 's'} for ${site.slug}.`);
  } else {
    setEpgPickerInfo(`No XML lists found for ${site.slug}.`, 'error');
  }
};

const renderIptvOrgSiteOptions = () => {
  const filter = epgSiteFilterEl.value.trim().toLowerCase();
  const currentSelection = epgSiteSelectEl.value;

  filteredIptvOrgSites = iptvOrgSites.filter((site) => {
    if (!filter) return true;
    if (site.slug.toLowerCase().includes(filter)) return true;

    return site.files.some((file) => {
      if (file.name.toLowerCase().includes(filter)) return true;
      return file.variant?.toLowerCase().includes(filter) ?? false;
    });
  });

  epgSiteSelectEl.innerHTML = '';
  for (const site of filteredIptvOrgSites) {
    const option = document.createElement('option');
    option.value = site.slug;
    option.textContent = `${site.slug} (${site.fileCount})`;
    epgSiteSelectEl.appendChild(option);
  }

  if (filteredIptvOrgSites.length === 0) {
    renderIptvOrgFileOptions();
    return;
  }

  const savedSlug = localStorage.getItem(EPG_LAST_SITE_KEY);
  let targetSlug: string;
  if (filteredIptvOrgSites.some((site) => site.slug === currentSelection)) {
    targetSlug = currentSelection;
  } else if (savedSlug && filteredIptvOrgSites.some((site) => site.slug === savedSlug)) {
    targetSlug = savedSlug;
  } else {
    targetSlug = filteredIptvOrgSites[0].slug;
  }
  epgSiteSelectEl.value = targetSlug;
  renderIptvOrgFileOptions();
};

const fetchIptvOrgSites = async () => {
  setEpgPickerInfo('Loading iptv-org channel lists...');

  try {
    const res = await fetch('/epg/iptv-org/sites');
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Failed to load iptv-org channel lists' }));
      throw new Error(String(err.error ?? 'Failed to load iptv-org channel lists'));
    }

    const data = await res.json() as { sites?: IptvOrgChannelSite[] };
    iptvOrgSites = Array.isArray(data.sites) ? data.sites : [];

    if (iptvOrgSites.length === 0) {
      setEpgPickerInfo('No iptv-org channel lists were returned.', 'error');
      return;
    }

    renderIptvOrgSiteOptions();
  } catch (err) {
    setEpgPickerInfo(err instanceof Error ? err.message : 'Failed to load iptv-org channel lists', 'error');
  }
};

const getSidecarGuideStateLabel = (state: string): string => {
  switch (state) {
    case 'manual':
      return 'Not using Docker sidecar';
    case 'no-channels-file':
      return 'No channel list saved yet';
    case 'rebuilding':
      return 'Rebuild in progress';
    case 'guide-missing':
      return 'Guide file not built yet';
    case 'guide-stale':
      return 'Guide is out of date for the current channel list';
    case 'guide-ready':
      return 'Guide file is up to date';
    default:
      return 'Status unavailable';
  }
};

const getEpgFriendlyStateLabel = (state: string): string => {
  switch (state) {
    case 'disabled':
      return 'Disabled';
    case 'ready':
      return 'Ready';
    case 'building':
    case 'starting':
      return 'Building guide';
    case 'error':
      return 'Needs attention';
    default:
      return 'Checking status';
  }
};

const formatEpgDate = (value: unknown): string => {
  if (!value) return 'Never';
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? 'Never' : parsed.toLocaleString();
};

const parseSidecarSiteFromLine = (line: string): string | null => {
  const match = line.match(/\] ([^\s]+) \(/);
  return match?.[1] ?? null;
};

const reloadGuideIntoPlayer = async (message: string = 'Reloading guide into TV Player...') => {
  try {
    epgStatusInfo.textContent = message;
    const res = await fetch('/epg/refresh', { method: 'POST' });
    if (res.ok) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await fetchEpgStatus();
      await refreshNowNextAndUi();
    } else {
      const err = await res.json().catch(() => ({ error: 'Failed to reload guide' }));
      epgStatusInfo.textContent = `Error: ${err.error || 'Failed to reload guide'}`;
    }
  } catch (err) {
    epgStatusInfo.textContent = `Error: ${err instanceof Error ? err.message : 'Error reloading guide'}`;
  }
};

const rebuildSidecarGuide = async (message: string = 'Starting guide rebuild...') => {
  try {
    epgStatusInfo.textContent = message;
    const res = await fetch('/epg/sidecar/rebuild', { method: 'POST' });
    const payload = await res.json().catch(() => ({ error: 'Failed to rebuild guide' }));
    if (!res.ok) {
      throw new Error(String(payload.error ?? 'Failed to rebuild guide'));
    }

    pendingGuideReloadAfterSidecar = true;
    setEpgPickerInfo(`${String(payload.message ?? 'Guide rebuild started.')} TV Player will load the new guide automatically when it is ready.`);
    await fetchEpgStatus();
  } catch (err) {
    setEpgPickerInfo(err instanceof Error ? err.message : 'Failed to rebuild guide', 'error');
    await fetchEpgStatus();
  }
};

const applySelectedIptvOrgFile = async () => {
  const selectedSite = getSelectedIptvOrgSite();
  const selectedPath = epgSiteFileSelectEl.value;

  if (!selectedSite || !selectedPath) {
    setEpgPickerInfo('Choose a site and XML list first.', 'error');
    return;
  }

  epgApplySiteFileBtn.disabled = true;
  setEpgPickerInfo('Saving channel list to epg/channels.xml...');

  try {
    const res = await fetch('/epg/iptv-org/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: selectedPath }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Failed to apply channel list' }));
      throw new Error(String(err.error ?? 'Failed to apply channel list'));
    }

    const payload = await res.json() as { message?: string; rebuildStarted?: boolean; rebuildQueued?: boolean; rebuildError?: string | null };

    if (payload.rebuildQueued) {
      pendingGuideReloadAfterSidecar = true;
      const detail = payload.rebuildStarted
        ? ' The guide is being rebuilt now and will be loaded automatically when ready.'
        : ' The current rebuild will be used and TV Player will load the new guide when it is ready.';
      setEpgPickerInfo(`${payload.message ?? 'Channel list applied.'}${detail}`);
    } else if (payload.rebuildError) {
      setEpgPickerInfo(`${payload.message ?? 'Channel list applied.'} ${payload.rebuildError}`, 'error');
    } else {
      setEpgPickerInfo(payload.message ?? 'Channel list applied.');
    }

    await fetchEpgStatus();
  } catch (err) {
    setEpgPickerInfo(err instanceof Error ? err.message : 'Failed to apply channel list', 'error');
  } finally {
    epgApplySiteFileBtn.disabled = false;
  }
};

const fetchEpgStatus = async () => {
  try {
    const res = await fetch('/epg/status');
    const data = await res.json() as Record<string, unknown>;
    const enabled = data.enabled ? 'Yes' : 'No';
    const stateRaw = typeof data.state === 'string' ? data.state : 'unknown';
    const lastAttempt = data.lastAttempt ? new Date(String(data.lastAttempt)).toLocaleString() : 'Never';
    const lastFetch = data.lastFetch ? new Date(String(data.lastFetch)).toLocaleString() : 'Never';
    const channels = Number(data.channelCount ?? 0);
    const programmes = Number(data.programmeCount ?? 0);
    const lastError = data.lastError ? String(data.lastError) : '';
    const sourceUrl = data.sourceUrl ? String(data.sourceUrl) : '';
    const sidecarSourceUrl = data.sidecarSourceUrl ? String(data.sidecarSourceUrl) : 'http://iptv-epg:3000/guide.xml';
    const sidecarMode = sourceUrl === sidecarSourceUrl;
    const channelsFileConfigured = Boolean(data.channelsFileConfigured);
    const sidecar = (typeof data.sidecar === 'object' && data.sidecar) ? data.sidecar as Record<string, unknown> : {};
    const sidecarGuideState = typeof sidecar.guideBuildState === 'string' ? sidecar.guideBuildState : 'unknown';
    const sidecarDockerSocketMounted = Boolean(sidecar.dockerSocketMounted);
    const sidecarRebuildInProgress = Boolean(sidecar.rebuildInProgress);
    const sidecarLastRequestedAt = formatEpgDate(sidecar.lastRequestedAt);
    const sidecarLastRestartedAt = formatEpgDate(sidecar.lastRestartedAt);
    const sidecarLastError = sidecar.lastError ? String(sidecar.lastError) : '';
    const channelsFile = (typeof sidecar.channelsFile === 'object' && sidecar.channelsFile) ? sidecar.channelsFile as Record<string, unknown> : {};
    const guideFile = (typeof sidecar.guideFile === 'object' && sidecar.guideFile) ? sidecar.guideFile as Record<string, unknown> : {};
    const sidecarActivity = (typeof data.sidecarActivity === 'object' && data.sidecarActivity) ? data.sidecarActivity as Record<string, unknown> : {};
    const sidecarProgress = (typeof sidecarActivity.progress === 'object' && sidecarActivity.progress) ? sidecarActivity.progress as Record<string, unknown> : null;
    const activityLines = Array.isArray(sidecarActivity.recentLines)
      ? sidecarActivity.recentLines.filter((line): line is string => typeof line === 'string')
      : [];
    const latestActivityLine = activityLines[activityLines.length - 1] ?? '';
    const progressSite = latestActivityLine ? parseSidecarSiteFromLine(latestActivityLine) : null;

    epgSourceUrl.value = sourceUrl;
    currentSidecarSourceUrl = sidecarSourceUrl;
    if (sidecarMode) {
      epgModeBuiltinEl.checked = true;
    } else {
      epgModeExternalEl.checked = true;
    }
    updateEpgModeUi();
    epgRefreshBtn.textContent = 'Reload Current Guide';

    epgStatusInfo.innerHTML = '';
    const summaryLines: string[] = [];
    summaryLines.push(`Status: ${enabled === 'Yes' ? getEpgFriendlyStateLabel(stateRaw) : 'Disabled'}`);

    if (sidecarMode) {
      summaryLines.push(`Guide build: ${getSidecarGuideStateLabel(sidecarGuideState)}`);
      if (sidecarProgress) {
        const current = Number(sidecarProgress.current ?? 0);
        const total = Number(sidecarProgress.total ?? 0);
        const percent = Number(sidecarProgress.percent ?? 0);
        const siteText = progressSite ? `${progressSite} ` : '';
        summaryLines.push(`Build progress: ${siteText}${current}/${total} items processed (${percent}%)`);
      } else if (stateRaw === 'building') {
        summaryLines.push('The guide is being generated now. This can take a few minutes for larger channel lists.');
      }

      if (!channelsFileConfigured) {
        summaryLines.push('No channel list has been saved yet. Choose one below to start building a guide.');
      } else {
        summaryLines.push(`Channel list saved: ${formatEpgDate(channelsFile.modifiedAt)}`);
      }

      if (guideFile.modifiedAt) {
        summaryLines.push(`Current guide file: updated ${formatEpgDate(guideFile.modifiedAt)}`);
      }

      if (lastFetch !== 'Never') {
        summaryLines.push(`Last guide load into TV Player: ${lastFetch}`);
      } else if (lastAttempt !== 'Never' && stateRaw === 'building') {
        summaryLines.push(`Guide checks started at: ${lastAttempt}`);
      }

      if (!sidecarDockerSocketMounted) {
        summaryLines.push('Guide rebuild control is not available in this runtime.');
      } else if (sidecarRebuildInProgress) {
        summaryLines.push('Rebuild request is being sent to the sidecar.');
      } else {
        summaryLines.push('Use Rebuild Guide Now after changing the channel list. TV Player will load the new guide when it is ready.');
      }

      if (sidecarLastError) {
        summaryLines.push(`Sidecar control error: ${sidecarLastError}`);
      }

      if (lastError && stateRaw === 'error') {
        summaryLines.push(`Guide load error: ${lastError}`);
      }
    } else {
      summaryLines.push(`Guide source: ${sourceUrl || 'Not configured'}`);
      if (channels > 0 || programmes > 0) {
        summaryLines.push(`Loaded ${channels} channels and ${programmes} programmes.`);
      }
      if (lastFetch !== 'Never') {
        summaryLines.push(`Last successful load: ${lastFetch}`);
      }
      if (lastError && stateRaw === 'error') {
        summaryLines.push(`Last error: ${lastError}`);
      }
    }

    for (const line of summaryLines) {
      const p = document.createElement('p');
      p.textContent = line;
      epgStatusInfo.appendChild(p);
    }

    if (sidecarMode && activityLines.length > 0) {
      const activityWrap = document.createElement('details');
      activityWrap.className = 'epg-activity';

      const activitySummary = document.createElement('summary');
      activitySummary.className = 'epg-activity-summary';
      activitySummary.textContent = sidecarProgress ? 'Show build details' : 'Show recent sidecar activity';
      activityWrap.appendChild(activitySummary);

      const activityMeta = document.createElement('div');
      activityMeta.className = 'epg-activity-title';
      activityMeta.textContent = sidecarProgress && progressSite
        ? `Currently processing ${progressSite}`
        : sidecarProgress
          ? 'Current sidecar activity'
          : 'Recent sidecar activity';
      activityWrap.appendChild(activityMeta);

      const activityLog = document.createElement('pre');
      activityLog.className = 'epg-activity-log';
      activityLog.textContent = activityLines.join('\n');
      activityWrap.appendChild(activityLog);

      epgStatusInfo.appendChild(activityWrap);
    }

    if (sidecarMode && pendingGuideReloadAfterSidecar && !epgAutoReloadInProgress && sidecarGuideState === 'guide-ready') {
      epgAutoReloadInProgress = true;
      pendingGuideReloadAfterSidecar = false;
      setEpgPickerInfo('New guide is ready. Loading it into TV Player...');
      void reloadGuideIntoPlayer('Loading newly built guide into TV Player...').finally(() => {
        epgAutoReloadInProgress = false;
      });
    }

    return data;
  } catch (err) {
    epgStatusInfo.textContent = 'Failed to load EPG status';
    return null;
  }
};

const startEpgStatusPolling = () => {
  if (epgStatusPollTimer !== null) return;
  epgStatusPollTimer = window.setInterval(() => {
    fetchEpgStatus();
  }, 5000);
};

const stopEpgStatusPolling = () => {
  if (epgStatusPollTimer === null) return;
  window.clearInterval(epgStatusPollTimer);
  epgStatusPollTimer = null;
};

const saveEpgSource = async () => {
  if (!epgSourceUrl.value.trim()) {
    epgStatusInfo.textContent = 'Please enter a valid EPG URL';
    return;
  }
  try {
    const res = await fetch('/epg/configure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceUrl: epgSourceUrl.value }),
    });
    if (res.ok) {
      epgStatusInfo.textContent = 'EPG source updated. Refreshing...';
      await fetchEpgStatus();
    } else {
      const err = await res.json().catch(() => ({ error: 'Failed to save EPG source' }));
      epgStatusInfo.textContent = `Error: ${err.error || 'Failed to save EPG source'}`;
    }
  } catch (err) {
    epgStatusInfo.textContent = `Error: ${err instanceof Error ? err.message : 'Error saving EPG source'}`;
  }
};

const refreshEpg = async () => {
  await reloadGuideIntoPlayer('Reloading guide into TV Player...');
};

epgSettingsBtn.addEventListener('click', () => {
  if (currentAuthUser?.role !== 'admin') return;
  reopenSettingsAfterSubModalClose = !settingsModal.hidden;
  settingsModal.hidden = true;
  epgSettingsModal.hidden = false;
  void fetchEpgStatus();
  if (iptvOrgSites.length === 0) {
    void fetchIptvOrgSites();
  } else {
    renderIptvOrgSiteOptions();
  }
  startEpgStatusPolling();
});

epgSettingsClose.addEventListener('click', () => {
  epgSettingsModal.hidden = true;
  stopEpgStatusPolling();
  restoreSettingsModalIfNeeded();
});

epgSettingsModal.addEventListener('click', (event) => {
  if (event.target === epgSettingsModal) {
    epgSettingsModal.hidden = true;
    stopEpgStatusPolling();
    restoreSettingsModalIfNeeded();
  }
});

epgSourceSave.addEventListener('click', saveEpgSource);
epgRefreshBtn.addEventListener('click', refreshEpg);
epgExternalRefreshBtn.addEventListener('click', refreshEpg);
epgSidecarRebuildBtn.addEventListener('click', () => {
  void rebuildSidecarGuide();
});
epgModeBuiltinEl.addEventListener('change', () => {
  updateEpgModeUi();
  // If switching to built-in, configure the backend to use the sidecar source URL
  void fetch('/epg/configure', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceUrl: currentSidecarSourceUrl }),
  }).then(() => fetchEpgStatus());
});
epgModeExternalEl.addEventListener('change', () => {
  updateEpgModeUi();
});
epgSiteFilterEl.addEventListener('input', renderIptvOrgSiteOptions);
epgSiteSelectEl.addEventListener('change', () => {
  localStorage.setItem(EPG_LAST_SITE_KEY, epgSiteSelectEl.value);
  renderIptvOrgFileOptions();
});
epgApplySiteFileBtn.addEventListener('click', applySelectedIptvOrgFile);

adminBtn.addEventListener('click', () => {
  if (currentAuthUser?.role !== 'admin') return;
  reopenSettingsAfterSubModalClose = !settingsModal.hidden;
  settingsModal.hidden = true;
  adminModal.hidden = false;
  void refreshAdminData().catch((err) => {
    setAdminStatus(err instanceof Error ? err.message : 'Failed to load access data', true);
  });
});

adminCloseBtn.addEventListener('click', () => {
  adminModal.hidden = true;
  restoreSettingsModalIfNeeded();
});

adminModal.addEventListener('click', (event) => {
  if (event.target === adminModal) {
    adminModal.hidden = true;
    restoreSettingsModalIfNeeded();
  }
});

adminCreateUserBtn.addEventListener('click', () => {
  void (async () => {
    const username = adminUsernameInputEl.value.trim();
    const role = adminRoleSelectEl.value === 'admin' ? 'admin' : 'user';

    if (!/^[A-Za-z0-9._-]{3,40}$/.test(username)) {
      setAdminStatus('Username must be 3-40 chars and use letters, numbers, dot, underscore, or hyphen.', true);
      adminUsernameInputEl.focus();
      return;
    }

    adminCreateUserBtn.disabled = true;
    setAdminStatus('Creating user...');
    try {
      const payload = await adminApiJson<{ ok: true; user: AuthUser }>('/auth/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, role }),
      });
      adminUsernameInputEl.value = '';
      adminRoleSelectEl.value = 'user';
      selectedAdminUserId = payload.user.id;
      await refreshAdminData(true);
      setAdminStatus(`Created user ${payload.user.username}.`);
    } catch (err) {
      setAdminStatus(err instanceof Error ? err.message : 'Failed to create user', true);
    } finally {
      adminCreateUserBtn.disabled = false;
    }
  })();
});

adminDisableUserBtn.addEventListener('click', () => {
  void disableSelectedAdminUser();
});

adminRestoreUserBtn.addEventListener('click', () => {
  void restoreSelectedAdminUser();
});

adminDeleteUserBtn.addEventListener('click', () => {
  void deleteSelectedAdminUser();
});

adminGenerateTokenBtn.addEventListener('click', () => {
  void (async () => {
    if (!selectedAdminUserId) {
      setAdminStatus('Select a user first.', true);
      return;
    }

    const expiresInHoursRaw = adminTokenHoursInputEl.value.trim();
    let expiresInHours: number | null = null;
    if (expiresInHoursRaw) {
      const parsed = Number(expiresInHoursRaw);
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 720) {
        setAdminStatus('Optional expiry must be between 1 and 720 hours.', true);
        adminTokenHoursInputEl.focus();
        return;
      }
      expiresInHours = parsed;
    }

    adminGenerateTokenBtn.disabled = true;
    setAdminStatus('Generating token...');
    try {
      const payload = await adminApiJson<{
        ok: true;
        token: string;
        inviteUrl: string;
        tokenMeta: AdminTokenMeta;
      }>('/auth/admin/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: selectedAdminUserId,
          label: adminTokenLabelInputEl.value.trim(),
          ...(expiresInHours ? { expiresInHours } : {}),
        }),
      });
      adminInviteUrlEl.value = payload.inviteUrl;
      adminTokenValueEl.value = payload.token;
      adminTokenOutputEl.hidden = false;
      adminTokenLabelInputEl.value = '';
      adminTokenHoursInputEl.value = '';
      await refreshAdminData(true);
      setAdminStatus('Reusable token generated. It will keep working until you revoke it.');
    } catch (err) {
      setAdminStatus(err instanceof Error ? err.message : 'Failed to generate token', true);
    } finally {
      adminGenerateTokenBtn.disabled = false;
    }
  })();
});

adminCopyInviteBtn.addEventListener('click', () => {
  void copyAdminFieldValue(adminInviteUrlEl, 'Invite URL copied.');
});

adminCopyTokenBtn.addEventListener('click', () => {
  void copyAdminFieldValue(adminTokenValueEl, 'Token copied.');
});

adminRefreshUsageBtn.addEventListener('click', () => {
  void refreshAdminUsage().catch((err) => {
    setAdminStatus(err instanceof Error ? err.message : 'Failed to load usage log', true);
  });
});

authTokenSubmitBtn.addEventListener('click', () => {
  void (async () => {
    const token = authTokenInputEl.value.trim();
    if (!token) {
      setAuthStatusMessage('Paste your access token to sign in.', true);
      authTokenInputEl.focus();
      return;
    }

    authTokenSubmitBtn.disabled = true;
    setAuthStatusMessage('Signing in...');
    try {
      const user = await exchangeTokenForSession(token, authRememberDeviceEl.checked);
      clearTokenFromAddressBar();
      applyAuthUserUi(user);
      setAuthGateVisible(false);
      if (!appInitialized) {
        await initializeApp();
        appInitialized = true;
      }
    } catch (err) {
      setAuthStatusMessage(err instanceof Error ? err.message : 'Sign-in failed', true);
    } finally {
      authTokenSubmitBtn.disabled = false;
    }
  })();
});

authTokenInputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    authTokenSubmitBtn.click();
  }
});

signOutBtn.addEventListener('click', () => {
  void (async () => {
    settingsModal.hidden = true;
    signOutBtn.disabled = true;
    try {
      await fetch('/auth/logout', { method: 'POST' });
    } catch {
      // Continue with local sign-out state reset even if request fails.
    }
    window.location.reload();
  })();
});

const refreshNowNextAndUi = async () => {
  await fetchNowNextData();
  renderChannels();
  refreshGuideDisplay();
  if (activeChannel) {
    void fetchStreamInfo(false);
  }
};

const scheduleAlignedNowNextRefresh = () => {
  const intervalMs = 5 * 60 * 1000;
  const offsetMs = ALIGNED_REFRESH_OFFSET_MS;
  const now = Date.now();
  const bucketStart = Math.floor(now / intervalMs) * intervalMs;
  let firstRunAt = bucketStart + offsetMs;
  if (firstRunAt <= now) {
    firstRunAt += intervalMs;
  }
  const initialDelayMs = firstRunAt - now;

  window.setTimeout(() => {
    refreshNowNextAndUi().catch((err) => {
      console.error('[epg] periodic now/next refresh failed:', err);
    });

    window.setInterval(() => {
      refreshNowNextAndUi().catch((err) => {
        console.error('[epg] periodic now/next refresh failed:', err);
      });
    }, intervalMs);
  }, initialDelayMs);
};

const initializeApp = async () => {
  try {
    const channels = await fetchChannels();
    allChannels = channels;
    renderVisibilityModal();
    renderChannels();
    await refreshNowNextAndUi();
    if (!activeChannel && settings.lastChannelId) {
      const resumeChannel = allChannels.find((channel) => channelId(channel) === settings.lastChannelId);
      if (resumeChannel && !new Set(settings.hiddenChannelIds).has(settings.lastChannelId)) {
        const canAttemptAutoplay = navigator.userActivation?.hasBeenActive ?? false;
        if (canAttemptAutoplay) {
          pendingScrollToActiveChannel = true;
          startChannelPlayback(resumeChannel, true);
        } else {
          activeChannel = resumeChannel;
          pendingScrollToActiveChannel = true;
          renderChannels();
          renderNowPlayingBar();
          refreshGuideDisplay();
          updateResumePlayButton();
          setPlaybackStatus('Last channel selected. Press Play or click the channel to start streaming.', 'info');
        }
      }
    }
    // Refresh guide data at aligned 5-minute boundaries.
    scheduleAlignedNowNextRefresh();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Failed to load channels';
    setChannelListError(channelContainer, msg);
  }
};

const bootstrap = async () => {
  const authenticated = await ensureAuthenticated();
  if (!authenticated) return;
  if (appInitialized) return;
  await initializeApp();
  appInitialized = true;
};

void bootstrap();
