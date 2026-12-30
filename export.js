const exportToggle = document.querySelector('#export-toggle');
const exportMenu = document.querySelector('#export-menu');
const exportIncludeDetails = document.querySelector('#export-include-details');
const exportIncludePinned = document.querySelector('#export-include-pinned');
const exportMarkdown = document.querySelector('#export-markdown');
const exportJson = document.querySelector('#export-json');

const EXPORT_PREF_DETAILS_KEY = 'exportIncludeDetails';
const EXPORT_PREF_PINNED_KEY = 'exportIncludePinnedComment';

chrome.storage?.local.get({
  [EXPORT_PREF_DETAILS_KEY]: false,
  [EXPORT_PREF_PINNED_KEY]: false
}).then(result => {
  exportIncludeDetails.checked = Boolean(result[EXPORT_PREF_DETAILS_KEY]);
  exportIncludePinned.checked = Boolean(result[EXPORT_PREF_PINNED_KEY]);
}).catch(() => {});

exportIncludeDetails.addEventListener('change', () => {
  chrome.storage?.local.set({ [EXPORT_PREF_DETAILS_KEY]: exportIncludeDetails.checked }).catch(() => {});
});

exportIncludePinned.addEventListener('change', () => {
  chrome.storage?.local.set({ [EXPORT_PREF_PINNED_KEY]: exportIncludePinned.checked }).catch(() => {});
});

let exporting = false;
let exportCloseTimer;
const transcriptPanel = document.querySelector('#transcript-panel');
const exportMenuOpen = () => exportMenu.dataset.open === 'true';

function closeExportMenu({ restoreFocus = false } = {}) {
  if (!exportMenuOpen()) return;
  exportMenu.dataset.open = 'false';
  exportMenu.inert = true;
  exportToggle.setAttribute('aria-expanded', 'false');
  if (reducedMotion()) exportMenu.hidden = true;
  else {
    const duration = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--menu-dur')) || 130;
    exportCloseTimer = setTimeout(() => { exportMenu.hidden = true; }, duration);
  }
  if (restoreFocus && !exportToggle.disabled) exportToggle.focus();
}

function openExportMenu() {
  if (exportToggle.disabled || !transcript?.lines?.length) return;
  clearTimeout(exportCloseTimer);
  exportMenu.hidden = false;
  exportMenu.inert = false;
  // Opens downward; on a very short panel the menu scrolls instead of being cut off.
  const space = transcriptPanel.getBoundingClientRect().bottom - exportToggle.getBoundingClientRect().bottom - 8;
  exportMenu.style.maxHeight = `${Math.max(96, space)}px`;
  void exportMenu.offsetWidth;
  exportMenu.dataset.open = 'true';
  exportToggle.setAttribute('aria-expanded', 'true');
}
transcriptPanel.addEventListener('panelhidden', () => closeExportMenu());

function exportLoading() {
  exporting = false;
  closeExportMenu();
  exportToggle.disabled = true;
}

function exportReady() {
  exportToggle.disabled = !transcript?.lines?.length;
}

// Injected into the YouTube watch tab only when the user exports with pinned comment enabled.
async function extractPinnedOwnerComment(expectedVideoId, expectedChannelUrl) {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const normalizePath = value => {
    if (!value) return '';
    try {
      const url = new URL(value, location.origin);
      if (url.origin !== 'https://www.youtube.com') return '';
      return url.pathname.replace(/\/+$/, '').toLowerCase();
    } catch {
      return '';
    }
  };
  const isExpectedVideo = () => {
    try {
      const url = new URL(location.href);
      return url.hostname === 'www.youtube.com' && url.pathname === '/watch' && url.searchParams.get('v') === expectedVideoId;
    } catch {
      return false;
    }
  };
  if (!isExpectedVideo()) return null;

  const findFirstThread = () => document.querySelector('ytd-comments#comments ytd-comment-thread-renderer');
  let firstThread = findFirstThread();
  let scrolled = false;
  const savedScrollY = window.scrollY;

  try {
    if (!firstThread) {
      const commentsSection = document.querySelector('ytd-comments#comments');
      if (!commentsSection) return null;
      commentsSection.scrollIntoView({ block: 'start', behavior: 'instant' });
      scrolled = true;
      for (let i = 0; i < 20 && !firstThread; i++) {
        await wait(150);
        if (!isExpectedVideo()) return null;
        if (commentsSection.querySelector('ytd-message-renderer')) break;
        firstThread = findFirstThread();
      }
    }
    if (!firstThread || !isExpectedVideo()) return null;

    // 1. Must be pinned.
    const pinnedBadge = firstThread.querySelector('#pinned-comment-badge, ytd-pinned-comment-badge-renderer');
    if (!pinnedBadge || !pinnedBadge.textContent?.trim()) return null;

    // 2. Must belong to the video owner.
    const expectedPaths = new Set();
    const fromArg = normalizePath(expectedChannelUrl);
    if (fromArg) expectedPaths.add(fromArg);
    const ownerNode = document.querySelector('ytd-video-owner-renderer');
    if (ownerNode) {
      for (const link of ownerNode.querySelectorAll('#channel-name a[href], a[href^="/@"]')) {
        const path = normalizePath(link.href);
        if (path) expectedPaths.add(path);
      }
    }

    const authorLink = firstThread.querySelector('#author-text, a#author-text');
    const authorBadge = firstThread.querySelector('#author-comment-badge ytd-author-comment-badge-renderer, ytd-author-comment-badge-renderer[creator], ytd-author-comment-badge-renderer[is-creator]');
    const authorBadgeLink = authorBadge?.querySelector('a[href]');
    const authorPath = normalizePath(authorLink?.href || authorBadgeLink?.href || '');

    let isOwner = false;
    if (authorPath && expectedPaths.size > 0) {
      isOwner = expectedPaths.has(authorPath);
    } else if (authorBadge) {
      isOwner = true;
    }
    if (!isOwner) return null;

    // 3. Expand collapsed comment text if needed.
    const moreButton = firstThread.querySelector('#more, tp-yt-paper-button#more');
    if (moreButton && !moreButton.hidden && moreButton.getClientRects().length > 0) {
      moreButton.click();
      await wait(120);
      if (!isExpectedVideo()) return null;
    }

    const contentEl = firstThread.querySelector('#content-text');
    const text = (contentEl?.innerText || contentEl?.textContent || '').trim();
    if (!text) return null;

    const author = (authorLink?.textContent || authorBadge?.textContent || '').trim();
    return { author, text };
  } catch {
    return null;
  } finally {
    if (scrolled && isExpectedVideo()) {
      window.scrollTo({ top: savedScrollY, behavior: 'instant' });
    }
  }
}

async function resolvePinnedComment(data) {
  if (!data || data._pinnedChecked) return data?.pinnedComment || null;
  data._pinnedChecked = true;
  data.pinnedComment = null;
  if (!data.tabId || !data.videoId) return null;
  try {
    const result = await chrome.scripting.executeScript({
      target: { tabId: data.tabId },
      func: extractPinnedOwnerComment,
      args: [data.videoId, data.channelUrl || '']
    });
    const pinned = result?.[0]?.result || null;
    data.pinnedComment = pinned;
    return pinned;
  } catch {
    return null;
  }
}

function buildExportFilename(data, ext) {
  const rawTitle = (data.title || data.videoId || 'tsavy-altyazi').trim();
  const safe = rawTitle
    .replace(/[<>:"/\\|?*\u0000-\u001F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 80) || data.videoId || 'tsavy-altyazi';
  return `${safe}.${ext}`;
}

function buildMarkdownExport(data, includeDetails, pinnedComment) {
  const title = (data.title || data.videoId || 'Altyazılar').trim();
  const parts = [`# ${title}`];

  if (includeDetails) {
    const meta = [];
    if (data.channelName) {
      meta.push(data.channelUrl
        ? `- **Kanal:** [${data.channelName}](${data.channelUrl})`
        : `- **Kanal:** ${data.channelName}`);
    } else if (data.channelUrl) {
      meta.push(`- **Kanal:** ${data.channelUrl}`);
    }
    if (data.videoUrl) {
      meta.push(`- **Video:** ${data.videoUrl}`);
    }
    if (meta.length) {
      parts.push('', ...meta);
    }
    const description = (data.description || '').trim();
    if (description) {
      parts.push('', '## Açıklama', '', description);
    }
  }

  if (pinnedComment?.text) {
    const heading = pinnedComment.author
      ? `## Sabitli yorum (${pinnedComment.author})`
      : '## Sabitli yorum';
    parts.push('', heading, '', pinnedComment.text);
  }

  if (includeDetails || pinnedComment?.text) {
    parts.push('', '## Altyazılar');
  }

  const lines = data.lines.map(line => (
    line.time ? `- **${line.time}** ${line.text}` : `- ${line.text}`
  ));
  parts.push('', ...lines, '');
  return parts.join('\n');
}

function buildJsonExport(data, includeDetails, pinnedComment) {
  const payload = {
    title: data.title || '',
    videoId: data.videoId || '',
    videoUrl: data.videoUrl || ''
  };

  if (includeDetails) {
    payload.channelName = data.channelName || '';
    payload.channelUrl = data.channelUrl || '';
    payload.description = (data.description || '').trim();
  }

  if (pinnedComment?.text) {
    payload.pinnedComment = {
      author: pinnedComment.author || '',
      text: pinnedComment.text
    };
  }

  payload.lines = data.lines.map(line => ({
    time: line.time || '',
    text: line.text
  }));

  return `${JSON.stringify(payload, null, 2)}\n`;
}

function triggerFileDownload(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function downloadTranscript(format) {
  if (exporting || !transcript?.lines?.length) return;
  const target = transcript;
  const includeDetails = exportIncludeDetails.checked;
  const includePinned = exportIncludePinned.checked;
  exporting = true;
  exportMarkdown.disabled = true;
  exportJson.disabled = true;
  try {
    const pinnedComment = includePinned ? await resolvePinnedComment(target) : null;
    if (target !== transcript) return;
    if (format === 'markdown') {
      const content = buildMarkdownExport(target, includeDetails, pinnedComment);
      triggerFileDownload(content, buildExportFilename(target, 'md'), 'text/markdown;charset=utf-8');
    } else if (format === 'json') {
      const content = buildJsonExport(target, includeDetails, pinnedComment);
      triggerFileDownload(content, buildExportFilename(target, 'json'), 'application/json;charset=utf-8');
    }
    closeExportMenu({ restoreFocus: true });
  } finally {
    exporting = false;
    exportMarkdown.disabled = false;
    exportJson.disabled = false;
  }
}

exportToggle.addEventListener('click', event => {
  event.stopPropagation();
  if (exportMenuOpen()) closeExportMenu();
  else openExportMenu();
});

exportMarkdown.addEventListener('click', () => { void downloadTranscript('markdown'); });
exportJson.addEventListener('click', () => { void downloadTranscript('json'); });

document.addEventListener('click', event => {
  if (exportMenuOpen() && !event.target.closest('.export-control')) {
    closeExportMenu();
  }
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && exportMenuOpen()) {
    closeExportMenu({ restoreFocus: true });
  }
});
