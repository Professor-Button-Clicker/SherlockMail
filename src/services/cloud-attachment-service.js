import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';

const LINK_PATTERNS = [
  { provider: 'google_drive', pattern: /https?:\/\/drive\.google\.com\/(?:a\/[^/\s"<>]+\/)?(?:file\/(?:u\/\d+\/)?d\/|open\?(?:[^\s"<>#]*?&)?id=|uc\?(?:[^\s"<>#]*?&)?id=|drive\/(?:u\/\d+\/)?folders\/)([a-zA-Z0-9_-]+)[^\s"<>]*/gi, label: 'Google Drive' },
  { provider: 'google_docs', pattern: /https?:\/\/docs\.google\.com\/(?:a\/[^/\s"<>]+\/)?(?:document|spreadsheets|presentation|drawings|file)\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]+)[^\s"<>]*/gi, label: 'Google Docs' },
  { provider: 'onedrive', pattern: /https?:\/\/(?:1drv\.ms|onedrive\.live\.com)\/[^\s"<>]+/gi, label: 'OneDrive' },
  { provider: 'sharepoint', pattern: /https?:\/\/[a-z0-9-]+\.sharepoint(?:-df)?\.(?:com|us|de|cn)\/[^\s"<>]+/gi, label: 'SharePoint' },
  { provider: 'dropbox', pattern: /https?:\/\/(?:(?:www\.)?dropbox\.com\/(?:s|sh|scl)|dl\.dropboxusercontent\.com\/(?:s|scl))\/[^\s"<>]+/gi, label: 'Dropbox' },
  { provider: 'box', pattern: /https?:\/\/(?:[a-z0-9-]+\.)*box\.com\/(?:s|shared\/static)\/[a-zA-Z0-9.]+/gi, label: 'Box' },
];

// Mail security services rewrite links so that the address in the message is the service's own, with the
// real one packed inside it. The real address is unpacked so the linked file is still found.
const V3_RUNS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function proofpointV3(url, encoded) {
  let bytes;
  try { bytes = Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); } catch { return null; }
  let out = '';
  let n = 0;
  for (let i = 0; i < url.length; i++) {
    if (url[i] !== '*') { out += url[i]; continue; }
    if (url[i + 1] === '*') {
      const run = V3_RUNS.indexOf(url[i + 2]) + 2;
      if (run < 2) return null;
      out += bytes.slice(n, n + run); n += run; i += 2;
    } else {
      out += bytes[n++] ?? '';
    }
  }
  return out.replace(/^([a-z0-9+.-]+:\/)([^/])/i, '$1/$2');
}
const WRAPPERS = [
  { by: 'Microsoft Safe Links', pattern: /https?:\/\/[a-z0-9.-]*safelinks\.protection\.outlook\.com\/[^\s"<>]*?[?&]url=([^&\s"<>#]+)/gi, unwrap: m => decodeURIComponent(m[1]) },
  { by: 'a Google redirect', pattern: /https?:\/\/(?:www\.)?google\.com\/url\?(?:[^\s"<>#]*?&)?q=([^&\s"<>#]+)/gi, unwrap: m => decodeURIComponent(m[1]) },
  { by: 'Proofpoint URL Defense', pattern: /https?:\/\/urldefense(?:\.proofpoint)?\.com\/v[12]\/url\?(?:[^\s"<>#]*?&)?u=([^&\s"<>#]+)/gi, unwrap: m => decodeURIComponent(m[1].replace(/_/g, '/').replace(/-([0-9A-F]{2})/g, '%$1')) },
  { by: 'Proofpoint URL Defense', pattern: /https?:\/\/urldefense\.com\/v3\/__(.+?)__;([A-Za-z0-9_-]*)!/g, unwrap: m => proofpointV3(m[1], m[2]) },
];

/** The real addresses packed inside rewritten links in a text: [{ url, by }]. */
export function unwrapLinks(text) {
  const found = [];
  for (const { by, pattern, unwrap } of WRAPPERS) {
    const regex = new RegExp(pattern.source, pattern.flags);
    let m;
    while ((m = regex.exec(text)) !== null) {
      let url = null;
      try { url = unwrap(m); } catch { /* not a link this service wrote */ }
      if (url && /^https?:\/\//i.test(url)) found.push({ url, by, index: m.index, length: m[0].length });
    }
  }
  return found;
}

export class CloudAttachmentService {

  static scanMessages(messages) {
    const allLinks = [];
    const stats = { google_drive: 0, google_docs: 0, onedrive: 0, sharepoint: 0, dropbox: 0, box: 0 };

    for (const msg of messages) {
      const text = [
        msg.body_text || msg.bodyText || '',
        msg.body_html || msg.bodyHtml || '',
      ].join(' ');

      const links = this.detectLinks(text);
      for (const link of links) {
        stats[link.provider] = (stats[link.provider] || 0) + 1;
        allLinks.push({
          id: uuidv4(),
          messageId: msg.id,
          messageSubject: msg.subject,
          messageFrom: msg.from_address || msg.fromAddress,
          messageDate: msg.date,
          ...link,
        });
      }
    }

    const totalProviders = Object.values(stats).filter(v => v > 0).length;

    return {
      totalLinks: allLinks.length,
      totalProviders,
      messagesWithLinks: new Set(allLinks.map(l => l.messageId)).size,
      byProvider: stats,
      links: allLinks,
      forensicNote: allLinks.length > 0
        ? 'Cloud-hosted attachments exist outside the mailbox. These links reference files stored on third-party platforms that are not captured by email collection alone. Consider separate preservation of linked cloud files.'
        : 'No cloud attachment links detected in collected messages.',
    };
  }

  static detectLinks(text) {
    const links = [];
    const seen = new Set();
    const scan = (source, wrappedBy) => {
      for (const { provider, pattern, label } of LINK_PATTERNS) {
        const regex = new RegExp(pattern.source, pattern.flags);
        let match;
        while ((match = regex.exec(source)) !== null) {
          const url = match[0];
          if (seen.has(url)) continue;
          seen.add(url);
          links.push({
            provider,
            providerLabel: label,
            url,
            fileId: match[1] || null,
            ...(wrappedBy ? { wrappedBy } : {}),
            status: 'detected',
            detectedAt: new Date().toISOString(),
          });
        }
      }
    };
    // A rewritten link is read from the address packed inside it, never from its own text.
    const wrapped = unwrapLinks(text);
    let plain = text;
    for (const w of wrapped) plain = plain.slice(0, w.index) + ' '.repeat(w.length) + plain.slice(w.index + w.length);
    scan(plain, null);
    for (const w of wrapped) scan(w.url, w.by);
    return links;
  }

  static getProviderInfo() {
    return {
      google_drive: {
        name: 'Google Drive',
        preservationMethod: 'Google Vault or Takeout export, or direct API download with Drive API scope',
        forensicConsiderations: [
          'Version history may contain relevant earlier versions',
          'Sharing permissions show who had access',
          'Activity log shows view/edit/download events',
          'Files may be owned by a different user than the email sender',
        ],
      },
      onedrive: {
        name: 'OneDrive / SharePoint',
        preservationMethod: 'Microsoft Purview eDiscovery or Graph API download',
        forensicConsiderations: [
          'Modern attachments in O365 are OneDrive links by default',
          'Version history preserved in SharePoint',
          'Shared links may expire or be revoked',
          'Sensitivity labels may restrict download',
        ],
      },
      dropbox: {
        name: 'Dropbox',
        preservationMethod: 'Dropbox Business admin export or API download',
        forensicConsiderations: [
          'Shared links may have password protection',
          'File may have been deleted after sharing',
          'Event log shows access history',
        ],
      },
      box: {
        name: 'Box',
        preservationMethod: 'Box admin export or Content API download',
        forensicConsiderations: [
          'Box watermarking may be enabled',
          'Access statistics available for shared links',
          'Retention policies may auto-delete content',
        ],
      },
    };
  }
}
