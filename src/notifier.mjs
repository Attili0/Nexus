/**
 * Native OS notifications (Windows toast, Linux notify-send, macOS osascript) with
 * zero dependencies. Only the daemon sends them, to avoid duplicates.
 */
import { spawn } from 'node:child_process';

const WINDOWS_APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

/**
 * Escape text for XML content/attributes AND for a single-quoted PowerShell literal.
 * `$` and backtick become numeric references so no PowerShell syntax survives in the script.
 */
function toastXmlLiteral(raw) {
  return String(raw ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\$/g, '&#36;')
    .replace(/`/g, '&#96;')
    .replace(/'/g, "''")
    .slice(0, 900);
}

function appleScriptString(raw) {
  return `"${String(raw ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n+/g, ' ')}"`;
}

/**
 * Build the command that shows one native notification. Returns null on unsupported platforms.
 */
export function buildOsNotifyCommand(platform, { title, text, url }) {
  if (platform === 'win32') {
    const xml = `<toast activationType="protocol" launch="${toastXmlLiteral(url)}">`
      + `<visual><binding template="ToastGeneric"><text>${toastXmlLiteral(title)}</text>`
      + `<text>${toastXmlLiteral(text)}</text></binding></visual></toast>`;
    const script = [
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
      '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
      '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
      `$xml.LoadXml('${xml}')`,
      '$toast = New-Object Windows.UI.Notifications.ToastNotification $xml',
      `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${WINDOWS_APP_ID}').Show($toast)`,
    ].join('\n');
    return {
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    };
  }
  if (platform === 'linux') {
    return { file: 'notify-send', args: [String(title ?? ''), String(text ?? '')] };
  }
  if (platform === 'darwin') {
    return { file: 'osascript', args: ['-e', `display notification ${appleScriptString(text)} with title ${appleScriptString(title)}`] };
  }
  return null;
}

function defaultSend({ title, text, url }) {
  if (process.env.AGY_BRIDGE_OS_NOTIFY === '0') return;
  const cmd = buildOsNotifyCommand(process.platform, { title, text, url });
  if (!cmd) return;
  try {
    const child = spawn(cmd.file, cmd.args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => { /* notifier missing: ignore */ });
    child.unref();
  } catch {
    // never let a toast failure affect the broker
  }
}

/**
 * Queue of notifications turned into at most one toast per `minIntervalMs`;
 * bursts collapse into "<n> novas notificações".
 */
export class NotificationDispatcher {
  constructor({ send = defaultSend, minIntervalMs = 5000, now = Date.now, port = 7899 } = {}) {
    this.send = send;
    this.minIntervalMs = minIntervalMs;
    this.now = now;
    this.port = port;
    this.queue = [];
    this.lastSentAt = -Infinity;
  }

  enqueue(notification) {
    if (notification) this.queue.push(notification);
  }

  /** Send what is queued if the interval allows. Returns the number of toasts sent (0 or 1). */
  flush() {
    if (this.queue.length === 0) return 0;
    const t = this.now();
    if (t - this.lastSentAt < this.minIntervalMs) return 0;
    const base = `http://127.0.0.1:${this.port}/dashboard`;
    const items = this.queue.splice(0);
    const toast = items.length > 1
      ? { title: 'Nexus', text: `${items.length} novas notificações`, url: base }
      : { title: `Nexus · ${items[0].from_team || 'sistema'}`, text: items[0].summary || '', url: `${base}#n=${items[0].id}` };
    this.lastSentAt = t;
    try { this.send(toast); } catch { /* ignore */ }
    return 1;
  }
}
