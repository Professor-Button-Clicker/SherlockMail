// Files linked from collected mail (Google Drive / Docs, OneDrive, SharePoint, Dropbox, Box), whatever kind
// of mailbox the mail came from. A Google link is opened with the Google account signed in to SherlockMail
// and a OneDrive or SharePoint link with the Microsoft account; a link no sign-in can open is tried as a
// public link, without a sign-in. Every link found is recorded: downloaded files are hashed while written
// and checked against the provider's checksum where it publishes one, and every link that is not
// downloaded says why.
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { v4 as uuidv4 } from 'uuid';
import { CloudAttachmentService } from './cloud-attachment-service.js';
import { getAuthStatus as googleAuthStatus, getGoogleAccessToken, isInvalidGrant, markSignInExpired, GOOGLE_SIGNIN_EXPIRED } from './google-oauth.js';
import { getAccessToken as msGetAccessToken, getAuthStatus as msAuthStatus } from './microsoft-oauth.js';
import {
  GRAPH, REQUEST_TIMEOUT_MS, GOOGLE_EXPORTS, GOOGLE_FOLDER, googleClient, downloadGoogle, graphJson,
  writeVerified, verify, safeSegment, uniquePath, transient,
} from './drive-collector.js';
import { withRetry } from './collection-engine.js';

export const LINKED_FOLDER_NAME = 'Linked Cloud Files';
const WORKERS = 3;
const FOLDERS = { google_drive: 'Google Drive', google_docs: 'Google Drive', onedrive: 'OneDrive', sharepoint: 'SharePoint', dropbox: 'Dropbox', box: 'Box' };
const isGoogle = l => l.provider === 'google_drive' || l.provider === 'google_docs';
const isMicrosoft = l => l.provider === 'onedrive' || l.provider === 'sharepoint';
const LABELS = { google_drive: 'Google Drive', google_docs: 'Google Drive', onedrive: 'OneDrive', sharepoint: 'SharePoint', dropbox: 'Dropbox', box: 'Box' };

const decodeEntities = s => s.replace(/&amp;/gi, '&').replace(/&#x2F;/gi, '/').replace(/&#47;/g, '/').replace(/&quot;/gi, '"');
// A link's last character is often sentence punctuation or a closing bracket, not part of the URL.
const trimUrl = u => u.replace(/[.,;:!?'")\]}>]+$/, '');

// One linked file, however its link is written: a Google file by its id, any other by its address.
export function linkKey(provider, url, fileId) {
  return (provider === 'google_drive' || provider === 'google_docs') && fileId ? `google:${fileId}` : `${provider}:${String(url).toLowerCase()}`;
}

/** The key of a link as it was saved by an earlier run (provider and address only). */
export function storedLinkKey(provider, url) {
  const again = CloudAttachmentService.detectLinks(String(url || '')).find(l => l.provider === provider);
  return linkKey(provider, trimUrl(String(url || '')), again?.fileId || null);
}

/**
 * The cloud links in a set of messages, one entry per linked file, each listing the messages that link
 * to it. messages: rows with id, subject, folder, body_text/body_html (or bodyText/bodyHtml).
 */
export function findCloudLinks(messages) {
  const byKey = new Map();
  for (const m of messages) {
    const text = decodeEntities(`${m.body_text || m.bodyText || ''} ${m.body_html || m.bodyHtml || ''}`);
    for (const link of CloudAttachmentService.detectLinks(text)) {
      const url = trimUrl(link.url);
      const key = linkKey(link.provider, url, link.fileId);
      let entry = byKey.get(key);
      if (!entry) {
        entry = { id: uuidv4(), key, provider: link.provider, providerLabel: LABELS[link.provider] || link.providerLabel, url, fileId: link.fileId || null, isFolderLink: /\/drive\/(?:u\/\d+\/)?folders\//.test(url), wrappedBy: link.wrappedBy || null, messages: [] };
        byKey.set(key, entry);
      }
      if (!entry.messages.some(x => x.id === m.id)) {
        entry.messages.push({ id: m.id, subject: m.subject || '', folder: m.folder || '', messageId: m.message_id || m.messageId || '', emlPath: m.eml_path || m.emlPath || '' });
      }
    }
  }
  return [...byKey.values()];
}

const statusOf = err => Number(err?.status ?? err?.response?.status ?? err?.code) || null;

// ── Google ──

async function googleAccount(drive, signal) {
  try {
    const r = await drive.about.get({ fields: 'user(emailAddress)' }, { signal });
    return r.data.user?.emailAddress || 'the signed-in Google account';
  } catch {
    return 'the signed-in Google account';
  }
}

// Files shared before Google's 2021 security update open only with the resource key carried in the link.
const resourceKeyOf = url => /[?&]resourcekey=([\w-]+)/i.exec(url)?.[1] || null;

async function fetchGoogle(ctx, link, signal) {
  const { drive, account, root, used } = ctx;
  const rk = resourceKeyOf(link.url);
  const headers = rk ? { 'X-Goog-Drive-Resource-Keys': `${link.fileId}/${rk}` } : undefined;
  let meta;
  try {
    meta = (await withRetry(() => drive.files.get({
      fileId: link.fileId, supportsAllDrives: true,
      fields: 'id,name,mimeType,size,md5Checksum,sha256Checksum,createdTime,modifiedTime,owners(emailAddress),webViewLink,trashed',
    }, { signal, headers }).catch(err => { throw transient(err); }), { attempts: 3 })).data;
  } catch (err) {
    const status = statusOf(err);
    if (status === 404) return { status: 'not_downloaded', reason: `Not found, or not shared with ${account}` };
    if (status === 403) return { status: 'not_downloaded', reason: `${account} is not allowed to open this file` };
    if (isInvalidGrant(err)) { markSignInExpired(); return { status: 'failed', reason: GOOGLE_SIGNIN_EXPIRED, signInProblem: true }; }
    if (status === 401) return { status: 'failed', reason: 'The Google sign-in has expired; sign in again in Collect step 1', signInProblem: true };
    return { status: 'failed', reason: `Google Drive could not be reached: ${err.message}` };
  }
  const info = { name: meta.name, mimeType: meta.mimeType, owner: meta.owners?.[0]?.emailAddress || null, modifiedTime: meta.modifiedTime, remoteId: meta.id, account };
  if (meta.mimeType === GOOGLE_FOLDER) {
    return { ...info, status: 'not_downloaded', reason: 'Folder link: linked folders are not downloaded (collect the Drive / Cloud scope for the account that owns it)' };
  }
  const native = meta.mimeType.startsWith('application/vnd.google-apps.');
  const exp = native ? GOOGLE_EXPORTS[meta.mimeType] || null : null;
  if (native && !exp) {
    return { ...info, status: 'not_downloaded', reason: `Google ${meta.mimeType.replace('application/vnd.google-apps.', '')} files cannot be downloaded or exported` };
  }
  const item = { remoteId: meta.id, export: exp, mimeType: meta.mimeType, requestHeaders: headers, serverHashes: { md5: meta.md5Checksum || null, sha256: meta.sha256Checksum || null } };
  const name = safeSegment(exp && !meta.name.toLowerCase().endsWith(exp.ext) ? `${meta.name}${exp.ext}` : meta.name);
  const target = uniquePath(used, path.join(root, 'Google Drive'), name, meta.id);
  const hashes = await withRetry(() => downloadGoogle(drive, item, target, signal).catch(err => { throw transient(err); }), { attempts: 4 });
  return { ...info, ...finished(item, hashes, target), exportedAs: exp?.mime || null };
}

// ── OneDrive / SharePoint, through the Graph sharing-link API ──

const shareId = url => `u!${Buffer.from(url, 'utf8').toString('base64').replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-')}`;

// Microsoft's web servers refuse a URL segment longer than 260 characters, so Graph's sharing API cannot
// open a link whose encoded form is longer; long SharePoint links usually are.
const MAX_SHARE_ID = 260;

// A link that is the file's own address (https://host/sites/Site/Library/Folder/file.ext, possibly after
// /:x:/r/) also opens by path: the site, then the document library the path starts with, then the file.
export function directPathOf(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  let parts = u.pathname.split('/').filter(Boolean);
  if (/^:[a-z]+:$/i.test(parts[0] || '') && parts[1] === 'r') parts = parts.slice(2);
  if (!['sites', 'teams', 'personal'].includes((parts[0] || '').toLowerCase()) || parts.length < 4) return null;
  try {
    return { host: u.hostname, site: parts.slice(0, 2).map(decodeURIComponent), rest: parts.slice(2).map(decodeURIComponent) };
  } catch { return null; }
}

async function itemByPath(url, signal) {
  const p = directPathOf(url);
  if (!p) return null;
  const enc = segs => segs.map(encodeURIComponent).join('/');
  const site = await withRetry(() => graphJson(`/sites/${p.host}:/${enc(p.site)}?$select=id`, signal), { attempts: 3 });
  const drives = (await withRetry(() => graphJson(`/sites/${site.id}/drives?$select=id,name,webUrl`, signal), { attempts: 3 })).value || [];
  const full = [...p.site, ...p.rest];
  // The library is the drive whose own address the link's path starts with (the longest such, for nested ones).
  let best = null;
  for (const d of drives) {
    let segs;
    try { segs = new URL(d.webUrl).pathname.split('/').filter(Boolean).map(decodeURIComponent); } catch { continue; }
    const starts = segs.length < full.length && segs.every((x, i) => x.toLowerCase() === full[i].toLowerCase());
    if (starts && (!best || segs.length > best.depth)) best = { drive: d, depth: segs.length };
  }
  if (!best) return null;
  const itemPath = enc(full.slice(best.depth));
  const meta = await withRetry(() => graphJson(`/drives/${best.drive.id}/root:/${itemPath}?$select=id,name,size,file,folder,package,parentReference,lastModifiedDateTime,createdBy,webUrl`, signal), { attempts: 3 });
  return { meta, contentPath: `/drives/${best.drive.id}/items/${encodeURIComponent(meta.id)}/content` };
}

async function microsoftAccount(signal) {
  try {
    const me = await graphJson('/me?$select=userPrincipalName,mail', signal);
    return me.mail || me.userPrincipalName || 'the signed-in Microsoft account';
  } catch {
    return 'the signed-in Microsoft account';
  }
}

async function fetchMicrosoft(ctx, link, signal) {
  const { account, root, used } = ctx;
  const sid = shareId(link.url);
  const redeem = { Prefer: 'redeemSharingLinkIfNecessary' };
  const tooLong = sid.length > MAX_SHARE_ID;
  if (tooLong && !directPathOf(link.url)) {
    return { status: 'failed', reason: `The link is too long for Microsoft Graph's sharing API (${sid.length} characters encoded; the limit is ${MAX_SHARE_ID}) and is not a plain file address that could be opened by path` };
  }
  let meta;
  let contentPath = `/shares/${sid}/driveItem/content`;
  const how = tooLong ? ' (opened by its path: the link is too long for the sharing API)' : '';
  try {
    if (tooLong) {
      const found = await itemByPath(link.url, signal);
      if (!found) return { status: 'not_downloaded', reason: `The file's site or document library was not found for ${account}${how}` };
      ({ meta, contentPath } = found);
    } else {
      meta = await withRetry(() => graphJson(`/shares/${sid}/driveItem?$select=id,name,size,file,folder,package,parentReference,lastModifiedDateTime,createdBy,webUrl`, signal, redeem), { attempts: 3 });
    }
  } catch (err) {
    const status = statusOf(err);
    if (status === 404) return { status: 'not_downloaded', tryPublic: true, reason: `The link no longer works, or the file was deleted${how}` };
    if (status === 403 || status === 400) return { status: 'not_downloaded', tryPublic: true, reason: `${account} is not allowed to open this link (if it was shared with this account, sign in again in Collect step 1 to grant access to shared files)${how}` };
    if (status === 401) return { status: 'failed', reason: 'The Microsoft sign-in has expired; sign in again in Collect step 1', signInProblem: true };
    if (status >= 300 && status < 400) return { status: 'failed', tryPublic: true, reason: `Microsoft Graph would not open this link for ${account}: ${err.message}` };
    return { status: 'failed', reason: `Microsoft Graph could not be reached: ${err.message}` };
  }
  const info = { name: meta.name, mimeType: meta.file?.mimeType || null, owner: meta.createdBy?.user?.email || meta.createdBy?.user?.displayName || null, modifiedTime: meta.lastModifiedDateTime, remoteId: meta.id, account };
  if (meta.folder || meta.package) {
    return { ...info, status: 'not_downloaded', reason: 'Folder link: linked folders are not downloaded (collect the Drive / Cloud scope for the account that owns it)' };
  }
  const item = {
    remoteId: meta.id, mimeType: info.mimeType,
    serverHashes: { sha256: meta.file?.hashes?.sha256Hash?.toLowerCase() || null, sha1: meta.file?.hashes?.sha1Hash?.toLowerCase() || null, quickxor: meta.file?.hashes?.quickXorHash || null },
  };
  const target = uniquePath(used, path.join(root, link.provider === 'sharepoint' ? 'SharePoint' : 'OneDrive'), safeSegment(meta.name), meta.id);
  const hashes = await withRetry(async () => {
    const token = await msGetAccessToken();
    const res = await fetch(`${GRAPH}${contentPath}`, {
      headers: { Authorization: `Bearer ${token}`, ...(tooLong ? {} : redeem) },
      redirect: 'follow',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok || !res.body) {
      const err = new Error(`Download failed (${res.status})`);
      err.status = res.status;
      err.retryAfter = res.headers.get('retry-after');
      throw transient(err);
    }
    return writeVerified(Readable.fromWeb(res.body), target, ['md5', 'sha1', 'sha256', 'quickxor']);
  }, { attempts: 4 });
  return { ...info, ...finished(item, hashes, target) };
}

function finished(item, hashes, target) {
  const v = verify(item, hashes);
  return {
    status: v.status === 'hash_mismatch' ? 'hash_mismatch' : 'downloaded',
    verification: v.status, reason: v.detail,
    localPath: target, size: hashes.size, md5: hashes.md5, sha1: hashes.sha1 || null, sha256: hashes.sha256,
    downloadedAt: new Date().toISOString(),
  };
}

// ── Public links, opened without a sign-in ──

export const PUBLIC_ACCOUNT = 'No sign-in (public link)';
// Test hook: public-link requests go to a stand-in, as <base>/<host>/<path>.
const PUBLIC_BASE = process.env.SHERLOCKMAIL_PUBLIC_LINK_BASE || null;
const publicAddress = url => (PUBLIC_BASE ? `${PUBLIC_BASE.replace(/\/$/, '')}/${url.replace(/^https?:\/\//i, '')}` : url);
const DOCS_EXPORTS = {
  document: { path: 'export?format=docx', ...GOOGLE_EXPORTS['application/vnd.google-apps.document'] },
  spreadsheets: { path: 'export?format=xlsx', ...GOOGLE_EXPORTS['application/vnd.google-apps.spreadsheet'] },
  presentation: { path: 'export/pptx', ...GOOGLE_EXPORTS['application/vnd.google-apps.presentation'] },
  drawings: { path: 'export/pdf', ...GOOGLE_EXPORTS['application/vnd.google-apps.drawing'] },
};
const FOLDER_LINK = 'Folder link: linked folders are not downloaded (collect the Drive / Cloud scope for the account that owns it)';

/**
 * Where a link's file can be asked for without a sign-in: { url, exported } , { folder: true } for a folder
 * link, or null when the provider has no such address.
 */
export function publicDownloadOf(link) {
  let u;
  try { u = new URL(link.url); } catch { return null; }
  if (isGoogle(link)) {
    if (!link.fileId) return null;
    if (link.isFolderLink) return { folder: true };
    const kind = link.provider === 'google_docs' ? /^\/(?:a\/[^/]+\/)?(\w+)\//.exec(u.pathname)?.[1] : null;
    if (kind && DOCS_EXPORTS[kind]) {
      const e = DOCS_EXPORTS[kind];
      return { url: `https://docs.google.com/${kind}/d/${link.fileId}/${e.path}`, exported: { mime: e.mime, ext: e.ext } };
    }
    const rk = resourceKeyOf(link.url);
    return { url: `https://drive.usercontent.google.com/download?id=${link.fileId}&export=download&confirm=t${rk ? `&resourcekey=${rk}` : ''}` };
  }
  if (isMicrosoft(link)) {
    if (/(^|\.)(1drv\.ms|onedrive\.live\.com)$/i.test(u.hostname)) return { url: `https://api.onedrive.com/v1.0/shares/${shareId(link.url)}/root/content` };
    u.searchParams.set('download', '1');
    return { url: u.toString() };
  }
  if (link.provider === 'dropbox') {
    if (/^\/(sh|scl\/fo)\//i.test(u.pathname)) return { folder: true };
    u.searchParams.set('dl', '1');
    return { url: u.toString() };
  }
  if (link.provider === 'box') {
    const id = /^\/s\/([a-zA-Z0-9]+)/.exec(u.pathname)?.[1];
    return { url: id ? `https://${u.hostname}/shared/static/${id}` : u.toString() };
  }
  return null;
}

// A provider answers a public file with "attachment" and its name. Anything else (a sign-in page, a preview
// page, an error page) is not the file and is never saved as one.
function attachmentName(res) {
  const cd = res.headers.get('content-disposition') || '';
  if (!/attachment/i.test(cd)) return null;
  const star = /filename\*\s*=\s*[\w-]*'[^']*'([^;]+)/i.exec(cd);
  if (star) { try { return decodeURIComponent(star[1].trim()); } catch { /* fall through to the plain name */ } }
  const plain = /filename\s*=\s*"([^"]*)"/i.exec(cd) || /filename\s*=\s*([^;]+)/i.exec(cd);
  return (plain?.[1] || '').trim() || 'download';
}

/** Downloads a link's file without a sign-in; null when the link is not public (or the provider has no public address for it). */
async function fetchPublic(ctx, link, signal) {
  const where = publicDownloadOf(link);
  if (!where?.url) return where?.folder ? { status: 'not_downloaded', reason: FOLDER_LINK } : null;
  const { root, used } = ctx;
  let saved = null;
  try {
    saved = await withRetry(async () => {
      const res = await fetch(publicAddress(where.url), {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SherlockMail)' }, redirect: 'follow',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const name = res.ok && res.body ? attachmentName(res) : null;
      const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!name || (type === 'text/html' && !/\.html?$/i.test(name))) {
        await res.body?.cancel().catch(() => {});
        if (res.status === 429 || res.status >= 500) { const err = new Error(`Download failed (${res.status})`); err.status = res.status; err.retryAfter = res.headers.get('retry-after'); throw transient(err); }
        return null;
      }
      const fileName = safeSegment(where.exported && !name.toLowerCase().endsWith(where.exported.ext) ? `${name}${where.exported.ext}` : name);
      const target = uniquePath(used, path.join(root, FOLDERS[link.provider]), fileName, link.fileId || link.id);
      const hashes = await writeVerified(Readable.fromWeb(res.body), target, ['md5', 'sha1', 'sha256']);
      const modified = new Date(res.headers.get('last-modified') || NaN);
      return { name, type, target, hashes, modifiedTime: isNaN(modified.getTime()) ? null : modified.toISOString() };
    }, { attempts: 3 });
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  }
  if (!saved) return null;
  const done = finished({ export: where.exported || null, serverHashes: {} }, saved.hashes, saved.target);
  return {
    name: saved.name, mimeType: where.exported?.mime || saved.type || null, owner: null, modifiedTime: saved.modifiedTime, remoteId: link.fileId || null,
    account: PUBLIC_ACCOUNT, publicLink: true, ...done, exportedAs: where.exported?.mime || null,
    reason: `Opened as a public link, without a sign-in. ${done.reason}`,
  };
}

// ── The sign-ins linked files are opened with ──

const SIGN_IN_AGAIN = 'sign in again under "Download linked cloud files" in Collect';

/**
 * Whether the saved Google and Microsoft sign-ins can open linked files right now. Each is
 * { state: 'ready' | 'expired' | 'problem' | 'not_signed_in' | 'not_configured', account, reason }.
 * With check, each sign-in is really used once (a new access token, the account's name).
 */
export async function linkedSignIns({ signal, check = true } = {}) {
  const out = {};
  const g = googleAuthStatus();
  if (!g.configured) out.google = { state: 'not_configured', reason: 'Google sign-in is not set up in SherlockMail (load the Google client file: Collect step 1, Gmail)' };
  else if (g.signInExpired) out.google = { state: 'expired', reason: g.reason || GOOGLE_SIGNIN_EXPIRED };
  else if (!g.authorized) out.google = { state: 'not_signed_in', reason: 'Not signed in to Google in SherlockMail' };
  else {
    out.google = { state: 'ready', account: null, expiresAt: g.signInExpiresAt || null };
    if (check) {
      try {
        await getGoogleAccessToken();
        out.google.account = await googleAccount(googleClient(), signal);
      } catch (err) {
        out.google = { state: googleAuthStatus().signInExpired ? 'expired' : 'problem', reason: err.message };
      }
    }
  }
  const m = msAuthStatus();
  if (!m.configured) out.microsoft = { state: 'not_configured', reason: 'Microsoft sign-in is not set up in SherlockMail' };
  else if (!m.authorized) out.microsoft = { state: 'not_signed_in', reason: 'Not signed in to Microsoft in SherlockMail' };
  else {
    out.microsoft = { state: 'ready', account: null };
    if (check) {
      try {
        await msGetAccessToken();
        out.microsoft.account = await microsoftAccount(signal);
      } catch (err) {
        const expired = /invalid_grant|AADSTS7000[0-9]|AADSTS50173|AADSTS700082|expired|revoked/i.test(err.message);
        out.microsoft = { state: expired ? 'expired' : 'problem', reason: expired ? `The Microsoft sign-in has expired or was revoked; ${SIGN_IN_AGAIN}` : `The Microsoft sign-in could not be used: ${err.message}` };
      }
    }
  }
  return out;
}

/** One line for the collection log: which account opens which provider's links. */
export function describeSignIns(s) {
  const one = (label, x) => (x.state === 'ready' ? `${label} links with ${x.account || `the signed-in ${label} account`}` : `${label}: ${x.reason} (public ${label} links are still downloaded)`);
  return `${one('Google', s.google)}; ${one('Microsoft', s.microsoft)}; Dropbox and Box: public links only`;
}

// Files already in the folder keep their names: a later run never writes over an earlier download.
function namesInUse(root) {
  const used = new Set();
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { return used; }
  for (const d of dirs) {
    try { for (const f of fs.readdirSync(path.join(root, d.name))) used.add(path.join(root, d.name, f).toLowerCase()); } catch { /* unreadable folder: nothing to protect */ }
  }
  return used;
}

/**
 * Finds the cloud links in `messages` and downloads every file that a signed-in account or a public link
 * opens into <outDir>/Linked Cloud Files. `already` (link key -> an earlier download's record) lists files
 * not to download again. Returns { records, stats, root, signIns }.
 */
export async function collectLinkedFiles({ messages, outDir, signal, log, progress, onRecord, already = null }) {
  const links = findCloudLinks(messages);
  const root = path.join(outDir, LINKED_FOLDER_NAME);
  const stats = { found: links.length, done: 0, downloaded: 0, verified: 0, mismatched: 0, notDownloaded: 0, failed: 0, bytes: 0, publicLinks: 0, earlier: 0, needsSignIn: { google: 0, microsoft: 0 }, accounts: {} };
  if (progress) progress.linkedFiles = stats;
  if (!links.length) {
    log?.('Linked cloud files: no Google Drive, OneDrive, SharePoint, Dropbox or Box links in the collected messages');
    return { records: [], stats, root, signIns: null };
  }
  const rewritten = links.filter(l => l.wrappedBy).length;
  log?.(`Linked cloud files: ${links.length} linked file(s) found in ${new Set(links.flatMap(l => l.messages.map(m => m.id))).size} message(s)${rewritten ? ` (${rewritten} read from inside links rewritten by a mail security service)` : ''}`);

  const used = namesInUse(root);
  const todo = links.filter(l => !already?.has(l.key));
  // Each sign-in is tried once before any link: one that has expired or was revoked would otherwise fail
  // every link the same way.
  const signIns = await linkedSignIns({ signal, check: todo.some(isGoogle) || todo.some(isMicrosoft) });
  const google = todo.some(isGoogle) && signIns.google.state === 'ready' ? { drive: googleClient(), root, used, account: signIns.google.account } : null;
  const microsoft = todo.some(isMicrosoft) && signIns.microsoft.state === 'ready' ? { root, used, account: signIns.microsoft.account } : null;
  if (google) stats.accounts.google = google.account;
  if (microsoft) stats.accounts.microsoft = microsoft.account;
  const shared = { root, used };
  // Without a usable sign-in a link can still be public; if it is not, this is the reason recorded.
  const noSignIn = (provider, label) => {
    const x = signIns[provider];
    const broken = x.state === 'expired' || x.state === 'problem';
    return { status: broken ? 'failed' : 'not_downloaded', needs: provider, signInProblem: broken, tryPublic: true, reason: `${String(x.reason).replace(/[.\s]+$/, '')}. The link is not public, so it needs a ${label} sign-in: ${SIGN_IN_AGAIN}, then try the links again` };
  };
  for (const [provider, label, wanted] of [['google', 'Google', todo.filter(isGoogle).length], ['microsoft', 'Microsoft', todo.filter(isMicrosoft).length]]) {
    if (wanted && signIns[provider].state !== 'ready') log?.(`Linked cloud files: ${wanted} ${label} link(s) have no working ${label} sign-in (${signIns[provider].reason}); each is tried as a public link`);
  }

  const records = [];
  const queue = links.slice();
  const work = async () => {
    for (let link = queue.shift(); link; link = queue.shift()) {
      if (signal?.aborted) return;
      const before = already?.get(link.key);
      if (before) {
        stats.done++; stats.earlier++;
        records.push({ ...link, ...before, status: 'downloaded', earlier: true, reason: 'Downloaded in an earlier run; not downloaded again' });
        continue;
      }
      let outcome;
      try {
        if (isGoogle(link)) {
          outcome = !link.fileId ? { status: 'not_downloaded', reason: 'The link does not name a Google Drive file' }
            : google ? await fetchGoogle(google, link, signal)
            : noSignIn('google', 'Google');
        } else if (isMicrosoft(link)) {
          outcome = microsoft ? await fetchMicrosoft(microsoft, link, signal) : noSignIn('microsoft', 'Microsoft');
        } else {
          outcome = { status: 'not_downloaded', tryPublic: true, reason: `The link is not public (or is password-protected, expired or a preview-only link), and SherlockMail has no ${link.providerLabel} sign-in; preserve this file through ${link.providerLabel} (an export by the account owner or administrator)` };
        }
        if (outcome.tryPublic) {
          const open = await fetchPublic(shared, link, signal);
          if (open) outcome = open;
        }
      } catch (err) {
        if (signal?.aborted) return;
        outcome = { status: 'failed', reason: err.message };
      }
      delete outcome.tryPublic;
      const record = { ...link, ...outcome };
      stats.done++;
      if (record.status === 'downloaded' || record.status === 'hash_mismatch') {
        stats.downloaded++;
        stats.bytes += record.size || 0;
        if (record.publicLink) stats.publicLinks++;
        if (record.verification === 'verified') stats.verified++;
        if (record.status === 'hash_mismatch') { stats.mismatched++; log?.(`Linked cloud files: HASH MISMATCH ${record.name}: ${record.reason}`); }
      } else {
        if (record.needs) stats.needsSignIn[record.needs]++;
        if (record.status === 'failed') {
          stats.failed++;
          // A sign-in that does not work is logged once, above, not once per link.
          if (!record.signInProblem) log?.(`Linked cloud files: failed ${record.url}: ${record.reason}`);
        } else {
          stats.notDownloaded++;
        }
      }
      if (progress) progress.statusDetail = `Downloading linked cloud files: ${stats.done} of ${stats.found}`;
      records.push(record);
      onRecord?.(record);
    }
  };
  await Promise.all(Array.from({ length: Math.min(WORKERS, links.length) }, work));
  for (const l of queue) records.push({ ...l, status: 'not_downloaded', reason: 'Collection stopped before this link was reached' });
  log?.(`Linked cloud files: ${stats.downloaded} downloaded (${stats.verified} verified against the provider's checksum, ${stats.mismatched} mismatched, ${stats.publicLinks} opened as public links without a sign-in)${stats.earlier ? `, ${stats.earlier} already downloaded earlier` : ''}, ${stats.notDownloaded} not downloaded, ${stats.failed} failed`);
  return { records, stats, root, signIns };
}

export function writeLinkedFilesManifest(logsDir, ts, result) {
  if (!result?.records?.length) return null;
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const hdr = 'Provider,Status,Verification,Reason,Link,FileName,SavedAs,Size,MD5,SHA256,Owner,Modified,OpenedWith,LinkedFromMessages,MessageSubjects,MessageFiles,LinkRewrittenBy';
  const rows = result.records.map(r => [
    r.providerLabel, r.status, r.verification || '', q(r.reason || ''), q(r.url), q(r.name || ''), q(r.localPath || ''),
    r.size || '', r.md5 || '', r.sha256 || '', q(r.owner || ''), r.modifiedTime || '', q(r.account || ''),
    r.messages.length, q(r.messages.map(m => m.subject).join(' | ')), q(r.messages.map(m => m.emlPath).join(' | ')), q(r.wrappedBy || ''),
  ].join(','));
  const file = path.join(logsDir, `linked_cloud_files_${ts}.csv`);
  fs.writeFileSync(file, [hdr, ...rows].join('\r\n') + '\r\n');
  return file;
}
