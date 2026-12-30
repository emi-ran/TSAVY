const status = document.querySelector('#status');
const segments = document.querySelector('#segments');
const videoTitle = document.querySelector('#video-title');
const videoChannel = document.querySelector('#video-channel');
const refresh = document.querySelector('#refresh');
const lineCount = document.querySelector('#line-count');
const transcriptEmpty = document.querySelector('#transcript-empty');
const transcriptSkeleton = document.querySelector('#transcript-skeleton');
let generation = 0;
let transcript = null;
let summaryRequest = null;
let cancelShorts = null;
let segmentsOwner = null;
const temporaryTabs = new Set();

function getYouTubeVideoId(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'www.youtube.com') return null;
    const id = url.pathname === '/watch' ? url.searchParams.get('v') : /^\/shorts\/([^/]+)\/?$/.exec(url.pathname)?.[1];
    return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  } catch (_) {
    return null;
  }
}

function loadShortsTranscript(videoId, windowId) {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: 'shorts-transcript' });
    let settled = false;
    const cancel = () => finish(new Error('Transcript request cancelled'));
    const finish = (error, data) => {
      if (settled) return;
      settled = true;
      if (cancelShorts === cancel) cancelShorts = null;
      port.disconnect();
      if (error) reject(error); else resolve(data);
    };
    cancelShorts = cancel;
    port.onMessage.addListener(message => {
      if (message.tabId !== undefined) temporaryTabs.add(message.tabId);
      else finish(message.error ? new Error('Transcript unavailable') : null, message.data);
    });
    port.onDisconnect.addListener(() => finish(new Error('Transcript request disconnected')));
    port.postMessage({ videoId, windowId });
  });
}

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

// Sets a status line's text together with its state: '', 'pending', 'error' or 'success'.
function setState(element, message, state = '') {
  element.textContent = message;
  element.dataset.state = message ? state : '';
}

const tabList = document.querySelector('.tabs');
const tabs = [...tabList.querySelectorAll('[role="tab"]')];
const panels = tabs.map(tab => document.getElementById(tab.getAttribute('aria-controls')));
const panelScroll = new Map();
let activeTab = 0;

function selectTab(index) {
  if (index === activeTab) return;
  const previous = panels[activeTab];
  const next = panels[index];
  panelScroll.set(previous, previous.scrollTop);
  previous.hidden = true;
  previous.dispatchEvent(new Event('panelhidden'));
  tabs.forEach((tab, position) => {
    tab.setAttribute('aria-selected', String(position === index));
    tab.tabIndex = position === index ? 0 : -1;
  });
  tabList.style.setProperty('--tab', index);
  panels.forEach(panel => delete panel.dataset.enter);
  next.hidden = false;
  if (!reducedMotion()) {
    void next.offsetWidth;
    next.dataset.enter = index > activeTab ? 'right' : 'left';
  }
  activeTab = index;
  next.dispatchEvent(new Event('panelshown'));
  next.scrollTop = panelScroll.get(next) || 0;
}

function scrollPanelToEnd(panel) {
  // A hidden panel cannot scroll; remember the request until it is shown.
  if (panel.hidden) panelScroll.set(panel, Number.MAX_SAFE_INTEGER);
  else panel.scrollTop = panel.scrollHeight;
}

function resetPanelScroll() {
  panelScroll.clear();
  panels.forEach(panel => { panel.scrollTop = 0; });
}

tabs.forEach((tab, index) => tab.addEventListener('click', () => selectTab(index)));
tabList.addEventListener('keydown', event => {
  const last = tabs.length - 1;
  const index = {
    ArrowLeft: activeTab ? activeTab - 1 : last,
    ArrowRight: activeTab === last ? 0 : activeTab + 1,
    Home: 0,
    End: last
  }[event.key];
  if (index === undefined) return;
  event.preventDefault();
  selectTab(index);
  tabs[index].focus();
});

const TIME_PATTERN = /^(?:\d{1,3}:)?\d{1,3}:[0-5]\d$/;

function createTimeButton(time) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'timestamp';
  button.textContent = time;
  button.setAttribute('aria-label', `${time} zamanına git`);
  return button;
}

function clearSeekError() {
  document.querySelector('.seek-error')?.remove();
}

function showSeekError(button, message) {
  clearSeekError();
  if (!button.isConnected) return;
  const error = document.createElement('span');
  error.className = 'state-line seek-error';
  error.setAttribute('role', 'alert');
  setState(error, message, 'error');
  button.closest('.segment, li, p').append(error);
}

async function seekToTime(current, button) {
  const label = button.textContent;
  try {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (transcript !== current || active?.id !== current.tabId || getYouTubeVideoId(active?.url) !== current.videoId) throw new Error('Video değişti. Altyazıları yeniden yükle.');
    const seconds = label.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: current.tabId },
      func: (expectedUrl, time) => {
        if (location.href !== expectedUrl) return false;
        let url;
        try {
          url = new URL(location.href);
        } catch {
          return false;
        }
        if (url.hostname !== 'www.youtube.com') return false;
        const isShorts = /^\/shorts\/[a-zA-Z0-9_-]{11}(?:\/|$)/.test(url.pathname);
        const isWatch = /^\/watch\/?$/.test(url.pathname) && /^[a-zA-Z0-9_-]{11}$/.test(url.searchParams.get('v') || '');
        if (!isShorts && !isWatch) return false;
        const player = document.querySelector(isShorts ? '#shorts-player' : '#movie_player');
        if (!player) return false;
        if (player.classList.contains('ad-showing') || player.querySelector('.ad-showing')) return false;
        const video = player.querySelector('video.html5-main-video');
        if (!video || video.readyState < 1 || !Number.isFinite(video.duration) || video.duration <= 0) return false;
        if (typeof time !== 'number' || !Number.isFinite(time) || time < 0 || time > video.duration) return false;
        video.currentTime = time;
        return true;
      },
      args: [active.url, seconds]
    });
    if (!result?.result) throw new Error('Videoda bu zamana gidilemedi. Reklam oynuyorsa bitmesini bekle.');
    clearSeekError();
  } catch (error) {
    showSeekError(button, error.message || 'Videoda bu zamana gidilemedi.');
  }
}

// One delegated listener per container; long videos have thousands of lines.
function listenForSeek(container, getOwner) {
  container.addEventListener('click', event => {
    const button = event.target.closest('button.timestamp');
    if (button) void seekToTime(getOwner(), button);
  });
}
listenForSeek(segments, () => segmentsOwner);

async function readTranscript() {
  const myGeneration = ++generation;
  cancelShorts?.();
  chatLoading();
  exportLoading();
  resetSummary();
  resetPanelScroll();
  segments.replaceChildren();
  segmentsOwner = null;
  lineCount.textContent = '';
  transcriptEmpty.hidden = true;
  transcriptSkeleton.hidden = false;
  videoTitle.textContent = 'Video bekleniyor';
  videoTitle.title = '';
  videoChannel.hidden = true;
  videoChannel.textContent = '';
  setState(status, 'Altyazılar aranıyor…', 'pending');
  refresh.disabled = true;
  refresh.classList.add('is-loading');
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (myGeneration !== generation) return;
    const videoId = getYouTubeVideoId(tab?.url);
    chatSetVideo(videoId ? `${tab.id}:${videoId}` : null);
    if (!videoId) {
      setState(status, 'Başlamak için bir YouTube videosu aç.');
      return;
    }
    setState(status, 'Altyazı isteği okunuyor…', 'pending');
    let data;
    try {
      data = (await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: extractPlayerCaptions, args: [videoId] }))[0]?.result;
    } catch (_) {}
    if (myGeneration !== generation) return;
    if (!data?.lines?.length) {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (myGeneration !== generation) return;
      if (active?.id !== tab.id || active.url !== tab.url) return void readTranscript();
      if (new URL(tab.url).pathname === '/watch') {
        setState(status, 'YouTube transkripti okunuyor…', 'pending');
        data = (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: extractTranscript, args: [videoId] }))[0]?.result;
      } else {
        setState(status, 'Transkript TSAVY grubunda hazırlanıyor…', 'pending');
        data = await loadShortsTranscript(videoId, tab.windowId);
      }
    }
    if (myGeneration !== generation) return;
    const [current] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (myGeneration !== generation) return;
    if (current?.id !== tab.id || current.url !== tab.url) return void readTranscript();
    if (!data?.lines?.length) {
      setState(status, data?.error || 'Bu videoda erişilebilir bir transkript bulunamadı.', 'error');
      return;
    }
    transcript = { ...data, tabId: tab.id, videoId };
    restoreSummary(transcript);
    chatReady();
    exportReady();
    summarize.disabled = resummarize.disabled = false;
    videoTitle.textContent = data.title;
    videoTitle.title = data.title;
    const handle = /^https:\/\/www\.youtube\.com\/(\@[^/?#]+)\/?$/.exec(data.channelUrl || '')?.[1];
    videoChannel.textContent = [data.channelName, handle && handle.toLowerCase() !== data.channelName?.toLowerCase() ? handle : ''].filter(Boolean).join(' · ');
    videoChannel.hidden = !videoChannel.textContent;
    setState(status, '');
    const fragment = document.createDocumentFragment();
    for (const line of data.lines) {
      const row = document.createElement('div');
      row.className = 'segment';
      let time;
      if (TIME_PATTERN.test(line.time)) time = createTimeButton(line.time);
      else {
        time = document.createElement('span');
        time.textContent = line.time;
      }
      const text = document.createElement('p');
      text.textContent = line.text;
      row.append(time, text);
      fragment.append(row);
    }
    segments.append(fragment);
    segmentsOwner = transcript;
    lineCount.textContent = `${data.lines.length.toLocaleString('tr-TR')} satır`;
  } catch (error) {
    if (myGeneration === generation) setState(status, 'Altyazılar alınamadı. Sayfayı yenileyip tekrar dene.', 'error');
  } finally {
    if (myGeneration === generation) {
      refresh.disabled = false;
      refresh.classList.remove('is-loading');
      transcriptSkeleton.hidden = true;
      transcriptEmpty.hidden = segments.childElementCount > 0;
    }
  }
}


refresh.addEventListener('click', readTranscript);
chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (!temporaryTabs.has(tabId)) readTranscript();
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!temporaryTabs.has(tabId) && tab.active && (changeInfo.url || changeInfo.status === 'complete')) readTranscript();
});
chrome.tabs.onRemoved.addListener(tabId => temporaryTabs.delete(tabId));
