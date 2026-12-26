import type { NamingStyle } from '../types.ts';

export const DEFAULT_PREFIX = 'efayda';
export const SAMPLE_FILENAME = 'Getawu Desie Reta.pdf';
export const MAX_TELEGRAM_FILE_BYTES = 20 * 1024 * 1024; // 20 MB Telegram Bot API download limit

export interface StyleOption {
  id: NamingStyle;
  label: string;
  amharicLabel: string;
  description: string;
}

export const NAMING_STYLE_OPTIONS: StyleOption[] = [
  {
    id: 'space',
    label: 'Space Separated',
    amharicLabel: 'በክፍተት የተለየ',
    description: 'Keeps original casing with a space after prefix.',
  },
  {
    id: 'snake',
    label: 'Snake Case',
    amharicLabel: 'በታችኛው መስመር',
    description: 'Lowercase words joined with underscores (default).',
  },
  {
    id: 'prefix_space',
    label: 'Prefix + Original',
    amharicLabel: 'ቅድመ ቅጥያ + ዋናው ስም',
    description: 'Adds underscore after prefix and keeps original name.',
  },
];

function stripControlAndUnsafeChars(input: string): string {
  // Remove path separators, Windows/OS reserved filename characters, and control characters
  return input
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[\/\\:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function sanitizePrefix(rawPrefix?: string): string {
  const cleaned = stripControlAndUnsafeChars(rawPrefix || DEFAULT_PREFIX)
    .replace(/\.+$/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 32);
  return cleaned || DEFAULT_PREFIX;
}

export function stripPdfExtension(filename: string): string {
  return filename.trim().replace(/\.pdf$/i, '').trim();
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripExistingPrefix(baseName: string, prefix: string): string {
  const pattern = new RegExp(`^${escapeRegex(prefix)}[\\s_-]+`, 'i');
  return baseName.replace(pattern, '').trim();
}

export function formatRenamedFilename(
  originalName: string,
  style: NamingStyle = 'snake',
  customCaption?: string,
  rawPrefix: string = DEFAULT_PREFIX
): string {
  const prefix = sanitizePrefix(rawPrefix);
  const candidate = customCaption && customCaption.trim().length > 0 ? customCaption.trim() : originalName;
  let base = stripPdfExtension(stripControlAndUnsafeChars(candidate));

  // Prevent accidentally renaming "efayda_name.pdf" into "efayda_efayda_name.pdf"
  const stripped = stripExistingPrefix(base, prefix);
  if (stripped.length > 0) {
    base = stripped;
  }

  // Fallback name if input was empty or only symbols
  if (!base || /^\.+$/.test(base)) {
    base = 'document';
  }

  // Remove trailing dots and prevent hidden dotfiles
  base = base.replace(/^\.+/, '').replace(/\.+$/, '').trim() || 'document';

  let formattedBase: string;
  if (style === 'space') {
    const cleanPrefix = prefix.replace(/_+$/, '');
    formattedBase = `${cleanPrefix} ${base.replace(/\s+/g, ' ').trim()}`;
  } else if (style === 'prefix_space') {
    const cleanPrefix = prefix.replace(/_+$/, '');
    formattedBase = `${cleanPrefix}_${base.replace(/\s+/g, ' ').trim()}`;
  } else {
    // snake: lowercase words separated by single underscores
    const snakePrefix = prefix.toLowerCase().replace(/[\s-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
    const snakeBase = base
      .toLowerCase()
      .replace(/[\s-]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '');
    formattedBase = snakeBase ? `${snakePrefix}_${snakeBase}` : snakePrefix;
  }

  // Keep total filename safe across Telegram, Windows, macOS, and Linux
  const safeBase = formattedBase.slice(0, 180).replace(/[\s._-]+$/, '') || prefix;
  return `${safeBase}.pdf`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

export function shouldUseCaptionAsName(
  caption?: string,
  isForwarded = false
): boolean {
  if (!caption) return false;
  if (isForwarded) return false;

  const trimmed = caption.trim();
  if (!trimmed || trimmed.length > 80) return false;

  // Reject multiline captions (typical for bot-generated messages)
  if (/[\r\n]/.test(trimmed)) return false;

  // Reject bot handles, links, or status emojis
  if (/@|https?:\/\/|t\.me\//i.test(trimmed)) return false;
  if (/[✅✔❌⚠📄📊📥📤🎉🚀🔥]/u.test(trimmed)) return false;

  // Reject common bot-generated English/Amharic caption phrases
  if (
    /your\s+pdf\s+is\s+ready|pdf\s+is\s+ready|sent\s+successfully|converted\s+by|renamed\s+by|powered\s+by|የእርስዎ|ዝግጁ\s*ነው/i.test(
      trimmed
    )
  ) {
    return false;
  }

  return true;
}

export function isValidPdfFileName(filename: string, mimeType?: string): boolean {
  const lowerName = filename.toLowerCase().trim();
  const lowerMime = (mimeType || '').toLowerCase().trim();
  return lowerName.endsWith('.pdf') || lowerMime === 'application/pdf';
}
