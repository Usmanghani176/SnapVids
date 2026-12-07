const form = document.getElementById('download-form');
const urlInput = document.getElementById('video-url');
const pasteBtn = document.getElementById('paste-btn');
const clearBtn = document.getElementById('clear-btn');
const fetchBtn = document.getElementById('fetch-btn');
const alertBox = document.getElementById('alert-box');
const alertMessage = document.getElementById('alert-message');
const loadingCard = document.getElementById('loading-card');
const resultCard = document.getElementById('result-card');
const themeToggle = document.getElementById('theme-toggle');
const engineBadge = document.getElementById('engine-badge');
const engineStatusText = document.getElementById('engine-status-text');

// Video Details Elements
const resThumbnail = document.getElementById('res-thumbnail');
const resDurationBadge = document.getElementById('res-duration-badge');
const resShortsBadge = document.getElementById('res-shorts-badge');
const resTitle = document.getElementById('res-title');
const resUploader = document.getElementById('res-uploader');
const resDescription = document.getElementById('res-description');
const descToggleBtn = document.getElementById('desc-toggle-btn');

// Stats Elements
const statPillDuration = document.getElementById('stat-pill-duration');
const statValDuration = document.getElementById('stat-val-duration');
const statPillViews = document.getElementById('stat-pill-views');
const statValViews = document.getElementById('stat-val-views');
const statPillLikes = document.getElementById('stat-pill-likes');
const statValLikes = document.getElementById('stat-val-likes');
const statPillComments = document.getElementById('stat-pill-comments');
const statValComments = document.getElementById('stat-val-comments');

// Format Selector Elements
const formatControlsGroup = document.querySelector('.format-controls-group');
const formatSelectTrigger = document.getElementById('format-select-trigger');
const formatLeadIcon = document.querySelector('.format-lead-icon');
const formatDropdownMenu = document.getElementById('format-dropdown-menu');
const selectedFormatText = document.getElementById('selected-format-text');
const activeTagBadge = document.getElementById('active-tag-badge');
const activeSpecText = document.getElementById('active-spec-text');
const primaryDownloadBtn = document.getElementById('primary-download-btn');
const navLinks = document.querySelectorAll('.nav-link');

const groupVideoContainer = document.getElementById('group-video-container');
const groupVideoList = document.getElementById('group-video-list');
const groupAudioContainer = document.getElementById('group-audio-container');
const groupAudioList = document.getElementById('group-audio-list');
const groupSubtitleContainer = document.getElementById('group-subtitle-container');
const groupSubtitleList = document.getElementById('group-subtitle-list');

// Progress Card Elements
const downloadProgressNote = document.getElementById('download-progress-note');
const downloadProgressText = document.getElementById('download-progress-text');
const downloadPercentBadge = document.getElementById('download-percent-badge');
const downloadProgressBar = document.getElementById('download-progress-bar');
const downloadSizeInfo = document.getElementById('download-size-info');
const downloadSpeedInfo = document.getElementById('download-speed-info');
const progressSpinner = document.getElementById('progress-spinner');

// Footer Actions
const resetAnotherBtn = document.getElementById('reset-another-btn');
const copyLinkBtn = document.getElementById('copy-link-btn');
const copyLinkText = document.getElementById('copy-link-text');

let activePollTimer = null;
let fetchAbortController = null;
let currentVideoData = null;
let currentOriginalUrl = '';
let currentSelectedOption = null;
let isFetchingInfo = false;
const defaultPageTitle = document.title;

// Purge legacy history cache so nothing lingers in browser storage
try { localStorage.removeItem('streamsave_history'); } catch {}

// Theme Setup (Default: Light / Clean White)
const savedTheme = localStorage.getItem('streamsave_theme') || 'light';
document.documentElement.setAttribute('data-theme', savedTheme);

themeToggle.addEventListener('click', () => {
  const current = document.documentElement.getAttribute('data-theme');
  const next = current === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('streamsave_theme', next);
});

// Check backend engine readiness
async function checkEngineStatus() {
  try {
    const res = await fetch('/api/status');
    const data = await res.json();
    if (data.ready) {
      engineBadge.classList.remove('loading');
      engineStatusText.textContent = 'Engine Ready';
    } else {
      engineBadge.classList.add('loading');
      engineStatusText.textContent = 'Setting up Engine...';
      setTimeout(checkEngineStatus, 2500);
    }
  } catch {
    setTimeout(checkEngineStatus, 4000);
  }
}
checkEngineStatus();

// Extract & normalize YouTube URL from raw input or share text
function extractYouTubeUrl(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') return null;
  let str = rawInput.trim();

  const urlMatch = str.match(/https?:\/\/[^\s"'<>]+/i);
  if (urlMatch) {
    str = urlMatch[0];
  } else if (/^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(str)) {
    str = 'https://' + str;
  }

  try {
    const parsed = new URL(str);
    const host = parsed.hostname.toLowerCase();
    const isYt =
      host === 'www.youtube.com' ||
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com' ||
      host === 'youtu.be';

    return isYt ? parsed.href : null;
  } catch {
    return null;
  }
}

// Toggle Clear vs Paste buttons depending on whether input has value
function syncInputActionButtons() {
  const hasValue = urlInput.value.trim().length > 0;
  clearBtn.classList.toggle('hidden', !hasValue);
  pasteBtn.classList.toggle('hidden', hasValue);
}

urlInput.addEventListener('input', () => {
  syncInputActionButtons();
  hideAlert();
});

// Auto-normalize when user pastes directly via Ctrl+V / context menu
urlInput.addEventListener('paste', () => {
  setTimeout(() => {
    const extracted = extractYouTubeUrl(urlInput.value);
    if (extracted) {
      urlInput.value = extracted;
    }
    syncInputActionButtons();
  }, 20);
});

// Clear displayed video state, browser caches, and backend metadata cache
function clearAllWebState({ focusInput = true, scrollToTop = false } = {}) {
  if (fetchAbortController) {
    try { fetchAbortController.abort(); } catch {}
    fetchAbortController = null;
  }
  isFetchingInfo = false;
  fetchBtn.disabled = false;
  fetchBtn.querySelector('.btn-text').textContent = 'Download';

  if (activePollTimer) {
    clearInterval(activePollTimer);
    activePollTimer = null;
  }
  document.title = defaultPageTitle;

  currentVideoData = null;
  currentOriginalUrl = '';
  currentSelectedOption = null;

  closeFormatDropdown();
  groupVideoList.innerHTML = '';
  groupAudioList.innerHTML = '';
  if (groupSubtitleList) groupSubtitleList.innerHTML = '';
  if (groupSubtitleContainer) groupSubtitleContainer.classList.add('hidden');
  selectedFormatText.textContent = '';
  activeTagBadge.textContent = '';
  activeTagBadge.className = 'status-badge';
  activeSpecText.textContent = '';
  primaryDownloadBtn.onclick = null;
  primaryDownloadBtn.disabled = false;
  primaryDownloadBtn.querySelector('.btn-label').textContent = 'Download';

  resThumbnail.removeAttribute('src');
  resDurationBadge.textContent = '00:00';
  resShortsBadge.classList.add('hidden');
  resTitle.textContent = '';
  resUploader.textContent = '';
  resDescription.textContent = '';
  resDescription.classList.remove('expanded');
  descToggleBtn.classList.add('hidden');
  descToggleBtn.textContent = 'See more';
  statValDuration.textContent = '00:00';
  statValViews.textContent = '0';
  statValLikes.textContent = '0';
  statValComments.textContent = '0';
  copyLinkText.textContent = 'Copy Video Link';

  resultCard.classList.add('hidden');
  loadingCard.classList.add('hidden');
  downloadProgressNote.classList.add('hidden');
  downloadProgressNote.classList.remove('completed');
  downloadProgressBar.style.width = '0%';
  downloadPercentBadge.textContent = '0%';
  downloadProgressText.textContent = '';
  downloadSizeInfo.textContent = '';
  downloadSpeedInfo.textContent = '';
  progressSpinner.classList.add('hidden');

  urlInput.value = '';
  syncInputActionButtons();
  hideAlert();

  navLinks.forEach((item, idx) => item.classList.toggle('active', idx === 0));

  try {
    sessionStorage.clear();
    Object.keys(localStorage).forEach((key) => {
      if (key !== 'streamsave_theme') {
        localStorage.removeItem(key);
      }
    });
  } catch {}

  if ('caches' in window) {
    caches.keys()
      .then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
      .catch(() => {});
  }

  fetch('/api/clear-cache', { method: 'POST', keepalive: true }).catch(() => {});

  if (scrollToTop) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  if (focusInput) {
    urlInput.focus();
  }
}

clearBtn.addEventListener('click', () => {
  clearAllWebState({ focusInput: true });
});

pasteBtn.addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text) {
      const extracted = extractYouTubeUrl(text);
      urlInput.value = extracted || text.trim();
      syncInputActionButtons();
      hideAlert();
      if (extracted && !isFetchingInfo) {
        form.requestSubmit();
      }
    }
  } catch {
    urlInput.focus();
    showAlert('Please press Ctrl+V to paste the YouTube link.');
  }
});

function showAlert(msg) {
  alertMessage.textContent = msg;
  alertBox.classList.remove('hidden');
}

function hideAlert() {
  alertBox.classList.add('hidden');
}

function formatBytes(bytes) {
  if (!bytes || isNaN(bytes)) return '';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(2)} MB`;
  const kb = bytes / 1024;
  return `${kb.toFixed(0)} KB`;
}

function formatDuration(sec, fallbackStr) {
  if (fallbackStr) return fallbackStr;
  if (!sec || isNaN(sec)) return '00:00';
  const total = Math.round(sec);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatNumber(num) {
  if (!num || isNaN(num)) return null;
  if (num >= 1_000_000) return (num / 1_000_000).toFixed(1) + 'M';
  if (num >= 1_000) return (num / 1_000).toFixed(1) + 'K';
  return String(num);
}

// Helper to close dropdown menu
function closeFormatDropdown() {
  if (!formatDropdownMenu) return;
  formatDropdownMenu.classList.add('hidden');
  formatSelectTrigger.classList.remove('active');
  formatSelectTrigger.setAttribute('aria-expanded', 'false');
  if (formatControlsGroup) {
    formatControlsGroup.classList.remove('open');
  }
}

// Format Dropdown Toggle
formatSelectTrigger.addEventListener('click', (e) => {
  e.stopPropagation();
  const isHidden = formatDropdownMenu.classList.toggle('hidden');
  const isOpen = !isHidden;
  formatSelectTrigger.classList.toggle('active', isOpen);
  formatSelectTrigger.setAttribute('aria-expanded', String(isOpen));
  if (formatControlsGroup) {
    formatControlsGroup.classList.toggle('open', isOpen);
  }
  if (isOpen) {
    const activeItem = formatDropdownMenu.querySelector('.dropdown-item.selected');
    if (activeItem) {
      activeItem.scrollIntoView({ block: 'nearest' });
    }
  }
});

// Close dropdown when clicking outside or pressing Escape
document.addEventListener('click', (e) => {
  if (formatDropdownMenu && !formatDropdownMenu.classList.contains('hidden')) {
    if (!formatControlsGroup.contains(e.target)) {
      closeFormatDropdown();
    }
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeFormatDropdown();
  }
});

// Description "See more / See less" Toggle
descToggleBtn.addEventListener('click', () => {
  const isExpanded = resDescription.classList.toggle('expanded');
  descToggleBtn.textContent = isExpanded ? 'See less' : 'See more';
});

// Reset Another Video Button
resetAnotherBtn.addEventListener('click', () => {
  clearAllWebState({ focusInput: true, scrollToTop: true });
});

// Switch active navbar pill on click
navLinks.forEach((link) => {
  link.addEventListener('click', () => {
    navLinks.forEach((item) => item.classList.remove('active'));
    link.classList.add('active');
  });
});

// Copy Video Link Button
copyLinkBtn.addEventListener('click', async () => {
  if (!currentOriginalUrl) return;
  try {
    await navigator.clipboard.writeText(currentOriginalUrl);
    copyLinkText.textContent = 'Link Copied!';
    setTimeout(() => {
      copyLinkText.textContent = 'Copy Video Link';
    }, 2000);
  } catch {
    copyLinkText.textContent = 'Copied!';
    setTimeout(() => {
      copyLinkText.textContent = 'Copy Video Link';
    }, 2000);
  }
});

// Form Submission (Fetch Video Info)
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (isFetchingInfo) return;

  const rawVal = urlInput.value.trim();
  if (!rawVal) {
    showAlert('Please paste a YouTube video or Shorts link first.');
    return;
  }

  const normalizedUrl = extractYouTubeUrl(rawVal);
  if (!normalizedUrl) {
    showAlert('Please enter a valid YouTube link (e.g. https://youtu.be/... or https://youtube.com/watch?v=...).');
    return;
  }

  urlInput.value = normalizedUrl;
  syncInputActionButtons();
  hideAlert();
  closeFormatDropdown();

  if (activePollTimer) {
    clearInterval(activePollTimer);
    activePollTimer = null;
  }
  document.title = defaultPageTitle;
  resultCard.classList.add('hidden');
  downloadProgressNote.classList.add('hidden');
  loadingCard.classList.remove('hidden');

  isFetchingInfo = true;
  fetchBtn.disabled = true;
  fetchBtn.querySelector('.btn-text').textContent = 'Fetching...';
  fetchAbortController = new AbortController();

  try {
    const response = await fetch('/api/info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: normalizedUrl }),
      signal: fetchAbortController.signal
    });

    const data = await response.json();
    if (!response.ok || data.error) {
      throw new Error(data.error || 'Could not fetch YouTube video details.');
    }

    currentVideoData = data;
    currentOriginalUrl = normalizedUrl;
    renderResult(data, normalizedUrl);
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    showAlert(err.message || 'Failed to fetch YouTube video. Please check the link and try again.');
  } finally {
    fetchAbortController = null;
    isFetchingInfo = false;
    loadingCard.classList.add('hidden');
    fetchBtn.disabled = false;
    fetchBtn.querySelector('.btn-text').textContent = 'Download';
  }
});

// Render Fetched Video Information
function renderResult(data, originalUrl) {
  const thumbUrl = data.thumbnail
    ? `/api/thumbnail?url=${encodeURIComponent(data.thumbnail)}`
    : 'https://images.unsplash.com/photo-1611162617474-5b21e879e113?w=600&auto=format&fit=crop&q=80';

  resThumbnail.src = thumbUrl;
  resThumbnail.onerror = () => {
    resThumbnail.src = 'https://images.unsplash.com/photo-1611162617474-5b21e879e113?w=600&auto=format&fit=crop&q=80';
  };

  const durStr = formatDuration(data.duration, data.duration_string);
  resDurationBadge.textContent = durStr;
  statValDuration.textContent = durStr;

  // Detect Shorts
  const isShort = originalUrl.includes('/shorts/') || (data.duration && data.duration <= 60);
  resShortsBadge.classList.toggle('hidden', !isShort);

  // Channel & Title
  resUploader.textContent = data.channel || data.uploader || 'YouTube Channel';
  resTitle.textContent = data.title || 'YouTube Video';

  // Description & See more toggle
  const desc = (data.description || '').trim();
  if (desc) {
    resDescription.textContent = desc;
    resDescription.classList.remove('expanded');
    descToggleBtn.textContent = 'See more';
    descToggleBtn.classList.toggle('hidden', desc.length <= 110);
  } else {
    resDescription.textContent = 'Watch and download this YouTube video in Full HD with crystal-clear audio.';
    descToggleBtn.classList.add('hidden');
  }

  // Stats Pills (Views, Likes, Comments)
  const views = formatNumber(data.view_count);
  if (views) {
    statValViews.textContent = views;
    statPillViews.classList.remove('hidden');
  } else {
    statPillViews.classList.add('hidden');
  }

  const likes = formatNumber(data.like_count);
  if (likes) {
    statValLikes.textContent = likes;
    statPillLikes.classList.remove('hidden');
  } else {
    statPillLikes.classList.add('hidden');
  }

  const comments = formatNumber(data.comment_count);
  if (comments) {
    statValComments.textContent = comments;
    statPillComments.classList.remove('hidden');
  } else {
    statPillComments.classList.add('hidden');
  }

  // Set default selection to 1080p if available, else 720p or first available option
  const options = data.options || [];
  const defaultOpt =
    options.find(o => o.quality === '1080p' || o.id === 'height_1080') ||
    options.find(o => o.quality === '720p' || o.id === 'height_720') ||
    options[0] ||
    null;

  currentSelectedOption = defaultOpt;
  updateSelectedDisplay();
  closeFormatDropdown();
  renderOptionsList();

  resultCard.classList.remove('hidden');
  resultCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// Update the Selected Format Trigger Bar and Active Highlight Action Card
function updateSelectedDisplay() {
  if (!currentSelectedOption) return;

  const opt = currentSelectedOption;
  const sizeText = opt.filesize ? formatBytes(opt.filesize) : '';
  const sizePart = sizeText ? ` · ${sizeText}` : '';
  const extPart = (opt.ext || 'MP4').toUpperCase();

  // Top Trigger Bar text: e.g. "1080p · MP4 · 274.74 MB"
  selectedFormatText.textContent = `${opt.label || opt.quality}${sizePart}`;

  // Active Highlight Card meta:
  // e.g. [Needs processing] MP4 · FHD · 274.74 MB [↓ Download]
  const isAudio = opt.type === 'audio';
  const isSubtitle = opt.type === 'subtitle';
  const badgeLabel = opt.badge || (isSubtitle ? 'Subtitle' : (isAudio ? 'Audio' : (opt.quality === '1080p' ? 'Needs processing' : 'HD')));
  const badgeVariant = isSubtitle
    ? 'badge-subtitle'
    : (isAudio ? 'badge-audio' : (/processing|merge/i.test(badgeLabel) ? '' : 'badge-hd'));

  activeTagBadge.textContent = badgeLabel;
  activeTagBadge.className = badgeVariant ? `status-badge ${badgeVariant}` : 'status-badge';

  if (formatLeadIcon) {
    formatLeadIcon.style.color = isSubtitle ? '#8b5cf6' : (isAudio ? '#10b981' : 'var(--accent-brand)');
  }

  const resTag = opt.resolutionTag || (opt.quality === '1080p' ? 'FHD' : (opt.quality === '720p' ? 'HD' : opt.quality));
  if (isSubtitle) {
    activeSpecText.textContent = `${extPart} · ${opt.quality || 'Captions'}`;
  } else if (isAudio) {
    activeSpecText.textContent = `${extPart} · ${opt.quality || opt.resolutionTag || 'Audio'}${sizePart}`;
  } else {
    activeSpecText.textContent = `${extPart} · ${resTag}${sizePart}`;
  }

  // Connect Primary Download Button
  primaryDownloadBtn.onclick = () => {
    triggerDownloadForOption(opt);
  };

  // Mac/iPhone compatibility hint for AV1/VP9 (4K/2K) formats
  let compatHint = document.getElementById('compat-hint');
  if (!compatHint) {
    compatHint = document.createElement('p');
    compatHint.id = 'compat-hint';
    compatHint.className = 'compat-hint hidden';
    const activeCard = document.querySelector('.active-download-card');
    if (activeCard) activeCard.insertAdjacentElement('afterend', compatHint);
  }
  compatHint.textContent = opt.compatNote || '';
  compatHint.classList.toggle('hidden', !opt.compatNote);
}

// Render dynamic format options list grouped by Video, Audio, and Subtitles
function renderOptionsList() {
  if (!currentVideoData || !currentVideoData.options) return;

  groupVideoList.innerHTML = '';
  groupAudioList.innerHTML = '';
  if (groupSubtitleList) groupSubtitleList.innerHTML = '';

  const createOptionItem = (opt) => {
    const isSelected = currentSelectedOption && currentSelectedOption.id === opt.id;
    const sizeStr = opt.filesize ? formatBytes(opt.filesize) : '';

    const item = document.createElement('div');
    item.className = `dropdown-item ${isSelected ? 'selected' : ''}`;
    item.innerHTML = `
      <span>${opt.label}${sizeStr ? ` · ${sizeStr}` : ''}</span>
      <span class="item-sub-tag">${opt.resolutionTag || opt.quality || ''}</span>
    `;

    item.addEventListener('click', () => {
      currentSelectedOption = opt;
      updateSelectedDisplay();
      renderOptionsList();
      closeFormatDropdown();
    });

    return item;
  };

  // 1. Video Options
  const videoOpts = currentVideoData.options.filter(o => o.type === 'video');
  if (groupVideoContainer) {
    groupVideoContainer.classList.toggle('hidden', videoOpts.length === 0);
  }
  videoOpts.forEach(opt => {
    groupVideoList.appendChild(createOptionItem(opt));
  });

  // 2. Audio Options
  const audioOpts = currentVideoData.options.filter(o => o.type === 'audio');
  if (groupAudioContainer) {
    groupAudioContainer.classList.toggle('hidden', audioOpts.length === 0);
  }
  audioOpts.forEach(opt => {
    groupAudioList.appendChild(createOptionItem(opt));
  });

  // 3. Subtitle Options
  const subtitleOpts = currentVideoData.options.filter(o => o.type === 'subtitle');
  if (groupSubtitleContainer && groupSubtitleList) {
    groupSubtitleContainer.classList.toggle('hidden', subtitleOpts.length === 0);
    subtitleOpts.forEach(opt => {
      groupSubtitleList.appendChild(createOptionItem(opt));
    });
  }
}

// Trigger Download for a specific option
function triggerDownloadForOption(opt) {
  if (!currentVideoData || !currentOriginalUrl) return;

  startTrackedDownload({
    url: currentOriginalUrl,
    format: opt.id,
    type: opt.type,
    title: currentVideoData.title,
    label: opt.label,
    ext: opt.ext,
    directToken: opt.directToken || null,
    isServerless: !!currentVideoData.isServerless
  });
}

// Download Process: Prepare on server, then stream/merge directly through the browser's Download Manager
async function startTrackedDownload({ url, format, type, title, label, ext, directToken }) {
  hideAlert();
  closeFormatDropdown();

  if (activePollTimer) {
    clearInterval(activePollTimer);
    activePollTimer = null;
  }

  primaryDownloadBtn.disabled = true;
  primaryDownloadBtn.querySelector('.btn-label').textContent = 'Preparing...';

  // Show Status Card
  progressSpinner.classList.remove('hidden');
  downloadProgressNote.classList.remove('hidden', 'completed');
  downloadProgressBar.style.width = '4%';
  downloadPercentBadge.textContent = '0%';
  downloadProgressText.textContent = `Preparing ${label} for download...`;
  downloadSizeInfo.textContent = type === 'subtitle' ? 'Fetching & formatting SRT captions...' : 'Analyzing & initializing stream...';
  downloadSpeedInfo.textContent = '';
  downloadProgressNote.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  try {
    const prepRes = await fetch('/api/prepare-download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, format, type, title, directToken })
    });

    const prepData = await prepRes.json();
    if (!prepRes.ok || !prepData.downloadUrl) {
      throw new Error(prepData.error || 'Could not prepare download stream.');
    }

    // Trigger browser's native Download Manager immediately (NO web-page Blob buffering!)
    const a = document.createElement('a');
    a.href = prepData.downloadUrl;
    if (prepData.filename) {
      a.setAttribute('download', prepData.filename);
    }
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 1500);

    // Re-enable download button shortly after handing off to browser
    setTimeout(() => {
      primaryDownloadBtn.disabled = false;
      primaryDownloadBtn.querySelector('.btn-label').textContent = 'Download';
    }, 1500);

    if (!prepData.ticketId) {
      progressSpinner.classList.add('hidden');
      downloadProgressNote.classList.add('completed');
      downloadProgressBar.style.width = '100%';
      downloadPercentBadge.textContent = 'Started';
      downloadProgressText.textContent = '⬇️ Downloading directly in your browser Downloads!';
      downloadSizeInfo.textContent = `Format: ${label}`;
      downloadSpeedInfo.textContent = 'Check your browser Downloads bar';
      return;
    }

    const ticketId = prepData.ticketId;
    const isMerge = prepData.mode === 'merge' || prepData.mode === 'mp3';
    const isSub = prepData.mode === 'subtitle';
    downloadProgressText.textContent = isSub
      ? '⬇️ Saving SRT subtitle file...'
      : (isMerge
        ? '⬇️ Merging & downloading in browser Downloads...'
        : '⬇️ Downloading directly in browser Downloads...');

    // Lightweight read-only observer of live bytes streamed into browser Downloader
    activePollTimer = setInterval(async () => {
      try {
        const stRes = await fetch(`/api/stream-status/${ticketId}`);
        if (!stRes.ok) return;
        const st = await stRes.json();

        const sent = st.bytesSent || 0;
        const expected = st.expectedBytes || prepData.expectedBytes || 0;
        const pct = expected > 0 ? Math.min(99, Math.round((sent / expected) * 100)) : (st.status === 'streaming' ? 15 : 4);

        if (st.status === 'streaming') {
          downloadProgressBar.style.width = `${Math.max(4, pct)}%`;
          downloadPercentBadge.textContent = expected > 0 ? `${pct}%` : 'Live';
          downloadProgressText.textContent = isMerge
            ? `⬇️ Merging & downloading... ${expected > 0 ? pct + '%' : ''}`
            : `⬇️ Downloading... ${expected > 0 ? pct + '%' : ''}`;
          downloadSizeInfo.textContent = expected > 0
            ? `${formatBytes(sent)} / ${formatBytes(expected)}`
            : `Streamed: ${formatBytes(sent)}`;
          const speedStr = st.speedBps > 0 ? `${formatBytes(st.speedBps)}/s` : 'Starting...';
          downloadSpeedInfo.textContent = `${speedStr} • Also visible in Chrome Downloads (Ctrl+J)`;
          if (expected > 0) document.title = `(${pct}%) Downloading — SnagVids`;
        } else if (st.status === 'completed') {
          clearInterval(activePollTimer);
          activePollTimer = null;
          document.title = defaultPageTitle;

          downloadProgressBar.style.width = '100%';
          downloadPercentBadge.textContent = '100%';
          progressSpinner.classList.add('hidden');
          downloadProgressNote.classList.add('completed');
          downloadProgressText.textContent = '✅ 100% Complete! File saved to your Downloads.';
          downloadSizeInfo.textContent = `Downloaded: ${formatBytes(sent || expected)}`;
          downloadSpeedInfo.textContent = 'Check your browser Downloads folder';
        } else if (st.status === 'cancelled') {
          clearInterval(activePollTimer);
          activePollTimer = null;
          document.title = defaultPageTitle;
          progressSpinner.classList.add('hidden');
          downloadProgressText.textContent = 'Download cancelled.';
          downloadSpeedInfo.textContent = '';
        } else if (st.status === 'error') {
          clearInterval(activePollTimer);
          activePollTimer = null;
          document.title = defaultPageTitle;
          downloadProgressNote.classList.add('hidden');
          showAlert(st.error || 'Stream error occurred. Please try another format.');
          primaryDownloadBtn.disabled = false;
          primaryDownloadBtn.querySelector('.btn-label').textContent = 'Download';
        }
      } catch {
        // Ignore transient poll errors
      }
    }, 300);
  } catch (err) {
    if (activePollTimer) clearInterval(activePollTimer);
    activePollTimer = null;
    document.title = defaultPageTitle;
    downloadProgressNote.classList.add('hidden');
    showAlert(err.message || 'Failed to start download.');
    primaryDownloadBtn.disabled = false;
    primaryDownloadBtn.querySelector('.btn-label').textContent = 'Download';
  }
}

syncInputActionButtons();
