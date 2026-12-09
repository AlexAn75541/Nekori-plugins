import { fetchApi } from '@libs/fetch';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';
import { storage } from '@libs/storage';
import { NekoriBasePlugin } from '@nekori/plugin';
import { load as parseHTML } from 'cheerio';

import { Plugin } from '@/types/plugin';

const SITE = 'https://kaoritranslation.blogspot.com/';
const PAGE_SIZE = 25;
const CATALOG_CACHE_KEY = '__cache_catalog_v3';
const LABELS_CACHE_KEY = '__cache_labels_v2';
const STALE_FALLBACK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MISSING_COVER_TIMEOUT_MS = 2500;

const EXCLUDED_PAGE_SLUGS = new Set([
  'p/pasang-iklan.html',
  'p/jasa-terjemahan.html',
  'p/disclaimer.html',
  'p/sitemap.html',
  'p/bookmark.html',
  'p/privacy-policy.html',
  'p/drop.html',
  'p/completed-project.html',
  'p/on-going-project.html',
  'p/list-novel.html',
  'p/english-projects.html',
  'p/donasi.html',
  'p/testimoni-jasa-terjemahaan-hinagizawa.html',
]);

const GENERIC_LABELS = new Set([
  'wn',
  'ln',
  'light novel',
  'web novel',
  'novel',
  'manga',
  'ongoing',
  'completed',
  'complete',
  'hiatus',
  'drop',
  'dropped',
  'english',
  'eng',
  'indonesia',
  'indo',
  'id',
  'project',
  'projects',
]);

const IMAGE_FORMAT_TOKENS = {
  'webp-q95': 's0-rw-lo-l95-e365',
  'webp-lossless': 's0-rw-e365',
  raw: 's0-e365',
} as const;

type ImageFormat = keyof typeof IMAGE_FORMAT_TOKENS;
type ChapterDiscovery = 'dynamic' | 'feed' | 'static';

type BloggerEntry = {
  title?: { $t?: string };
  content?: { $t?: string };
  summary?: { $t?: string };
  published?: { $t?: string };
  updated?: { $t?: string };
  media$thumbnail?: { url?: string };
  category?: { term?: string }[];
  link?: { rel?: string; href?: string }[];
};

type BloggerFeedResponse = {
  feed?: {
    openSearch$totalResults?: { $t?: string };
    category?: { term?: string }[];
    entry?: BloggerEntry[];
  };
};

type CacheEntry<T> = {
  value: T;
  expiresAt: number;
};

type CatalogEntry = {
  name: string;
  path: string;
  rawCover?: string;
  coverChecked?: boolean;
  updatedMs: number;
};

type StoredCatalog = {
  entries: CatalogEntry[];
  fetchedAt: number;
};

type CleanChapterOptions = {
  imageFormat: ImageFormat;
  loadImages: boolean;
  cleanStyles: boolean;
};

const chapterSuffix =
  /\s+(?:vol(?:ume)?\.?\s*\d|ch(?:apter)?\.?\s*\d|v\d+c\d|prologue\b|epilogue\b|afterword\b|illustrations?\b|interlude\b|extra\b).*$/i;

function toRelativePath(url: string): string {
  return url
    .replace(/^https?:\/\/[^/?#]+/i, '')
    .split(/[?#]/)[0]
    .replace(/^\/+/, '');
}

function isChapterPostUrl(href: string): boolean {
  return /^https?:\/\/kaoritranslation\.blogspot\.com\/20\d{2}\/\d{2}\//i.test(
    href,
  );
}

function seriesKey(title: string): string {
  return parseHTML(title, null, false)
    .text()
    .toLowerCase()
    .replace(
      /\[(?:ln|wn|eng|id)\]|\[manga\]|\((?:ln|wn|light novel|web novel)\)/gi,
      '',
    )
    .replace(/[’']/g, '')
    .replace(/\b([a-z]{3,}[a-rt-z])s\b/g, '$1')
    .replace(/[\s~_.:;!?–—,/-]+/g, '');
}

function isBloggerCdnHost(hostname: string): boolean {
  return (
    hostname === 'blogger.googleusercontent.com' ||
    /(?:^|\.)bp\.blogspot\.com$/i.test(hostname) ||
    /^lh\d+\.googleusercontent\.com$/i.test(hostname)
  );
}

function resolveHttpUrl(raw: string, pageUrl: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let resolved: string;
  if (/^https?:\/\//i.test(trimmed)) {
    resolved = trimmed;
  } else if (trimmed.startsWith('//')) {
    resolved = `https:${trimmed}`;
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return undefined;
  } else {
    const baseMatch = pageUrl.match(/^(https?:\/\/[^/?#]+)(\/[^?#]*)?/i);
    if (!baseMatch) return undefined;
    const origin = baseMatch[1];
    const basePath = baseMatch[2] || '/';
    const suffixMatch = trimmed.match(/^([^?#]*)(.*)$/);
    const relPath = suffixMatch?.[1] ?? '';
    const suffix = suffixMatch?.[2] ?? '';
    const joined = relPath.startsWith('/')
      ? relPath
      : `${basePath.replace(/[^/]*$/, '')}${relPath}`;
    const segs: string[] = [];
    for (const part of joined.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') segs.pop();
      else segs.push(part);
    }
    resolved = `${origin}/${segs.join('/')}${suffix}`;
  }
  if (/^https?:\/\/[^/?#]*@/i.test(resolved)) return undefined;
  return resolved;
}

function optimizeImageUrl(
  value: string | undefined,
  pageUrl: string,
  format: ImageFormat,
): string | undefined {
  if (!value?.trim()) return undefined;
  const resolved = resolveHttpUrl(value, pageUrl);
  if (!resolved) return undefined;
  const parts = resolved.match(/^(https?:\/\/)([^/?#]+)(\/[^?#]*)?(.*)$/i);
  if (!parts) return undefined;
  const [, proto, host, pathname = '', rest = ''] = parts;
  if (
    /\/transparent\.gif$/i.test(pathname) ||
    resolved.includes('kaoritranslation-Sharable-Profile')
  ) {
    return undefined;
  }
  const hostname = host.replace(/:\d+$/, '').toLowerCase();
  if (isBloggerCdnHost(hostname)) {
    const token = IMAGE_FORMAT_TOKENS[format];
    const nextPath = pathname
      .replace(
        /\/(?:s\d+(?:-w\d+-h\d+)?|w\d+-h\d+)(?:-[a-z0-9]+)*(?=\/[^/]+$)/i,
        `/${token}`,
      )
      .replace(
        /^(\/img\/a\/[^/=]+)(?:=[sw]\d+(?:-[a-z0-9]+)*)?$/i,
        `$1=${token}`,
      )
      .replace(
        /=(?:s\d+(?:-w\d+-h\d+)?|w\d+-h\d+)(?:-[a-z0-9]+)*$/i,
        `=${token}`,
      );
    return `${proto}${host}${nextPath}${rest}`;
  }
  return resolved;
}

function decodeHtmlAttr(val: string): string {
  return val
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function extractAttr(tag: string, attr: string): string | undefined {
  const re = new RegExp(
    `\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    'i',
  );
  const m = tag.match(re);
  const raw = m?.[1] ?? m?.[2] ?? m?.[3];
  return raw ? decodeHtmlAttr(raw.trim()) : undefined;
}

function extractFirstImgSrcFromHtml(
  html: string,
  pageUrl: string,
  format: ImageFormat,
): string | undefined {
  const imgRe = /<img\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = imgRe.exec(html)) !== null) {
    const tag = match[0];
    const candidate =
      extractAttr(tag, 'data-src') ??
      extractAttr(tag, 'data-original') ??
      extractAttr(tag, 'src');
    const url = optimizeImageUrl(candidate, pageUrl, format);
    if (url) return url;
  }
  return undefined;
}

function extractFirstCover(
  $: ReturnType<typeof parseHTML>,
  pageUrl: string,
  format: ImageFormat,
): string | undefined {
  let cover: string | undefined;
  $('img').each((_, el) => {
    const img = $(el);
    cover =
      optimizeImageUrl(img.attr('data-src'), pageUrl, format) ??
      optimizeImageUrl(img.attr('data-original'), pageUrl, format) ??
      optimizeImageUrl(img.attr('src'), pageUrl, format);
    if (cover) return false;
  });
  return cover;
}

function dateFallbackFromPath(path: string): string | null {
  const match = path.match(/^(20\d{2})\/(\d{2})\//);
  return match ? `${match[1]}-${match[2]}-01` : null;
}

function isEnglishNovel(title: string): boolean {
  return /\[eng\]|english/i.test(title);
}

function isExcludedPage(title: string, path: string): boolean {
  if (!title.trim()) return true;
  if (/^\[manga\]/i.test(title.trim())) return true;
  return EXCLUDED_PAGE_SLUGS.has(path.toLowerCase());
}

function isImageHref(href: string): boolean {
  if (/\.(?:png|jpe?g|webp|gif)(?:[?#].*)?$/i.test(href)) return true;
  const hostMatch = href.match(/^(?:https?:)?\/\/([^/?#]+)/i);
  return hostMatch
    ? isBloggerCdnHost(hostMatch[1].replace(/:\d+$/, '').toLowerCase())
    : false;
}

function pickSeriesLabel(
  categories: { term?: string }[] | undefined,
  titleKey: string,
  shortKey: string,
): string | undefined {
  const terms = (categories ?? [])
    .map(c => c.term?.trim() ?? '')
    .filter(t => t && !GENERIC_LABELS.has(t.toLowerCase()));
  if (!terms.length) return undefined;
  return (
    terms.find(t => {
      const k = seriesKey(t);
      return k === titleKey || k === shortKey;
    }) ?? terms[0]
  );
}

function cleanChapterHtml(
  rawHtml: string,
  pageUrl: string,
  opts: CleanChapterOptions,
): string {
  const $ = parseHTML(`<div id="__root">${rawHtml}</div>`);
  const root = $('#__root');
  root
    .find(
      'script, style, noscript, iframe, ins, .adsbygoogle, .post-footer, .share-buttons, .sharedaddy, .meta-actions, a[name="more"]',
    )
    .remove();

  if (!opts.loadImages) {
    root.find('img, figure').remove();
    root.find('.separator').each((_, el) => {
      const sep = $(el);
      if (
        !sep.children().length &&
        !sep
          .text()
          .replace(/\u00a0/g, '')
          .trim()
      ) {
        sep.remove();
      }
    });
  } else {
    root.find('img').each((_, el) => {
      const img = $(el);
      const raw =
        img.attr('data-src') || img.attr('data-original') || img.attr('src');
      const opt = optimizeImageUrl(raw, pageUrl, opts.imageFormat);
      if (!opt) {
        img.remove();
        return;
      }
      img.attr('src', opt);
      img.attr('decoding', 'async');
      img.attr('loading', 'eager');
      img.removeAttr('data-src');
      img.removeAttr('data-original');
      img.removeAttr('srcset');
      img.removeAttr('border');
      img.removeAttr('width');
      img.removeAttr('height');
      img.removeAttr('data-original-width');
      img.removeAttr('data-original-height');

      const parent = img.parent();
      if (
        parent.is('a') &&
        parent.children().length === 1 &&
        !parent.text().trim() &&
        isImageHref(parent.attr('href') ?? '')
      ) {
        parent.replaceWith(img);
      }
    });
  }

  if (opts.cleanStyles) {
    root.find('span, font').each((_, el) => {
      const node = $(el);
      const style = node.attr('style') ?? '';
      const isItalic = /font-style\s*:\s*italic/i.test(style);
      const isBold = /font-weight\s*:\s*(?:bold|[6-9]00)/i.test(style);
      if (isItalic) node.wrapInner('<em></em>');
      if (isBold) node.wrapInner('<strong></strong>');
      node
        .removeAttr('style')
        .removeAttr('class')
        .removeAttr('id')
        .removeAttr('dir')
        .removeAttr('face')
        .removeAttr('size')
        .removeAttr('color');
      const attribs = (el as unknown as { attribs?: Record<string, string> })
        .attribs;
      if (!attribs || Object.keys(attribs).length === 0) {
        node.replaceWith(node.contents());
      }
    });

    root
      .find('p, div, blockquote, li, h1, h2, h3, h4, h5, h6')
      .each((_, el) => {
        const node = $(el);
        const id = node.attr('id');
        if (id?.startsWith('docs-internal-guid-')) node.removeAttr('id');
        node.removeAttr('dir');
        const style = node.attr('style') ?? '';
        if (/text-align\s*:\s*center/i.test(style)) {
          node.attr('style', 'text-align:center');
        } else {
          node.removeAttr('style');
        }
      });

    root.find('p, div').each((_, el) => {
      const node = $(el);
      if (
        node.find('img, br, hr').length === 0 &&
        !node
          .text()
          .replace(/\u00a0/g, '')
          .trim()
      ) {
        node.remove();
      }
    });
  }

  return root.html() ?? '';
}

class KaoriTranslationPlugin extends NekoriBasePlugin {
  id = 'kaoritranslation';
  name = 'Kaori Translation';
  icon = 'icon.png';
  site = SITE;
  version = '1.3.2';
  webStorageUtilized = true;
  imageRequestInit: Plugin.ImageRequestInit = {
    headers: {
      Accept: 'image/webp,image/*,*/*;q=0.8',
    },
  };

  pluginSettings: Plugin.PluginSettings = {
    fetchMode: {
      value: 'feed',
      label: 'Fetch mode',
      type: 'Select',
      options: [
        { label: 'Fast JSON Feed (Recommended)', value: 'feed' },
        { label: 'Direct HTML Page', value: 'html' },
      ],
    },
    chapterDiscovery: {
      value: 'dynamic',
      label: 'Chapter list parsing',
      type: 'Select',
      options: [
        { label: 'Dynamic (TOC + Live Feed updates)', value: 'dynamic' },
        { label: 'Live Feed only (Fastest, always latest)', value: 'feed' },
        { label: 'Static TOC only (Minimal requests)', value: 'static' },
      ],
    },
    imageFormat: {
      value: 'webp-q95',
      label: 'Full-resolution image format (Blogger CDN)',
      type: 'Select',
      options: [
        {
          label: 'WebP Q95 — Fast Full-Res (Recommended)',
          value: 'webp-q95',
        },
        { label: 'Lossless WebP — Full-Res', value: 'webp-lossless' },
        { label: 'Raw Uncompressed Original', value: 'raw' },
      ],
    },
    loadChapterImages: {
      value: true,
      label: 'Load illustrations inside chapters',
      type: 'Switch',
    },
    cleanChapterStyles: {
      value: true,
      label: 'Clean inline fonts & styles (faster, respects reader theme)',
      type: 'Switch',
    },
    fetchReleaseDates: {
      value: true,
      label: 'Fetch exact chapter release dates',
      type: 'Switch',
    },
    cacheTtlMinutes: {
      value: '15',
      label: 'Catalog & feed cache duration',
      type: 'Select',
      options: [
        { label: 'Off (Always fetch fresh)', value: '0' },
        { label: '5 minutes', value: '5' },
        { label: '15 minutes (Recommended)', value: '15' },
        { label: '1 hour', value: '60' },
      ],
    },
  };

  filters = {
    language: {
      type: FilterTypes.Picker,
      label: 'Language',
      value: 'all',
      options: [
        { label: 'All', value: 'all' },
        { label: 'English', value: 'eng' },
        { label: 'Indonesian', value: 'id' },
      ],
    },
  } satisfies Filters;

  private catalogCache?: StoredCatalog;
  private labelsCache?: CacheEntry<string[]>;
  private postsCache = new Map<string, CacheEntry<BloggerEntry[]>>();
  private inFlight = new Map<string, Promise<unknown>>();

  private readStorage(key: string): unknown {
    try {
      return storage.get(key);
    } catch {
      return undefined;
    }
  }

  private writeStorage(key: string, value: unknown, expiresAt: number): void {
    try {
      (
        storage as {
          set?: (k: string, v: unknown, expires?: number) => void;
        }
      ).set?.(key, value, expiresAt);
    } catch {
      // Ignore storage write errors in restricted/mock environments.
    }
  }

  private getBoolSetting(key: string, fallback: boolean): boolean {
    const val = this.readStorage(key);
    return typeof val === 'boolean' ? val : fallback;
  }

  private getStringSetting(key: string, fallback: string): string {
    const val = this.readStorage(key);
    return typeof val === 'string' && val ? val : fallback;
  }

  private useFeedMode(): boolean {
    const mode = this.getStringSetting('fetchMode', '');
    if (mode === 'html') return false;
    if (mode === 'feed') return true;
    return this.getBoolSetting('useFeedApi', true);
  }

  private getChapterDiscovery(): ChapterDiscovery {
    const val = this.getStringSetting('chapterDiscovery', 'dynamic');
    return val === 'feed' || val === 'static' ? val : 'dynamic';
  }

  private getImageFormat(): ImageFormat {
    const fmt = this.getStringSetting('imageFormat', '');
    if (fmt === 'webp-q95' || fmt === 'webp-lossless' || fmt === 'raw') {
      return fmt;
    }
    if (this.readStorage('webpImages') === false) return 'raw';
    return 'webp-q95';
  }

  private getCacheTtlMs(): number {
    const raw = this.readStorage('cacheTtlMinutes');
    const mins = Number(raw ?? '15');
    return Number.isFinite(mins) && mins >= 0 ? mins * 60_000 : 15 * 60_000;
  }

  private async coalesce<T>(key: string, loader: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    const promise = loader().finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  private async fetchJson<T>(url: string): Promise<T> {
    const res = await fetchApi(url);
    if (!res.ok) {
      throw new Error(`Kaori Translation feed returned HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }

  private async fetchAllPagesSummary(): Promise<CatalogEntry[]> {
    const first = await this.fetchJson<BloggerFeedResponse>(
      `${SITE}feeds/pages/summary?alt=json&max-results=150&start-index=1`,
    );
    const allEntries: BloggerEntry[] = [...(first.feed?.entry ?? [])];
    const total = Number(first.feed?.openSearch$totalResults?.$t);

    if (
      Number.isFinite(total) &&
      total > allEntries.length &&
      allEntries.length > 0
    ) {
      const starts: number[] = [];
      for (
        let idx = 1 + allEntries.length;
        idx <= total && starts.length < 10;
        idx += 150
      ) {
        starts.push(idx);
      }
      for (let i = 0; i < starts.length; i += 4) {
        const batch = await Promise.all(
          starts
            .slice(i, i + 4)
            .map(startIdx =>
              this.fetchJson<BloggerFeedResponse>(
                `${SITE}feeds/pages/summary?alt=json&max-results=150&start-index=${startIdx}`,
              ).catch(() => null),
            ),
        );
        for (const page of batch) {
          if (page?.feed?.entry?.length) {
            allEntries.push(...page.feed.entry);
          }
        }
      }
    }

    const catalog: CatalogEntry[] = [];
    for (const entry of allEntries) {
      const name = (entry.title?.$t ?? '').trim();
      const altLink = entry.link?.find(l => l.rel === 'alternate')?.href;
      if (!name || !altLink) continue;
      const path = toRelativePath(altLink);
      if (isExcludedPage(name, path)) continue;
      const updatedMs =
        Date.parse(entry.updated?.$t ?? entry.published?.$t ?? '') || 0;
      catalog.push({
        name,
        path,
        ...(entry.media$thumbnail?.url
          ? { rawCover: entry.media$thumbnail.url }
          : {}),
        updatedMs,
      });
    }
    return catalog;
  }

  private persistCatalog(ttl: number): void {
    if (ttl <= 0 || !this.catalogCache) return;
    this.writeStorage(
      CATALOG_CACHE_KEY,
      this.catalogCache,
      Date.now() + STALE_FALLBACK_MAX_AGE_MS,
    );
  }

  private async refreshCatalog(ttl: number): Promise<CatalogEntry[]> {
    return this.coalesce('catalog', async () => {
      const entries = await this.fetchAllPagesSummary();
      const prevByPath = new Map(
        (this.catalogCache?.entries ?? []).map(e => [e.path, e]),
      );
      for (const entry of entries) {
        const prev = prevByPath.get(entry.path);
        if (prev) {
          if (!entry.rawCover && prev.rawCover) entry.rawCover = prev.rawCover;
          if (prev.coverChecked) entry.coverChecked = true;
        }
      }
      if (ttl > 0) {
        this.catalogCache = { entries, fetchedAt: Date.now() };
        this.persistCatalog(ttl);
      }
      return entries;
    });
  }

  private async getCatalog(): Promise<CatalogEntry[]> {
    const ttl = this.getCacheTtlMs();
    let cached: StoredCatalog | undefined;
    if (ttl > 0) {
      cached = this.catalogCache;
      if (!cached) {
        const stored = this.readStorage(CATALOG_CACHE_KEY) as
          | Partial<StoredCatalog>
          | undefined;
        if (
          stored &&
          Array.isArray(stored.entries) &&
          stored.entries.length > 0 &&
          typeof stored.fetchedAt === 'number'
        ) {
          cached = {
            entries: stored.entries,
            fetchedAt: stored.fetchedAt,
          };
          this.catalogCache = cached;
        }
      }
      if (cached && Date.now() - cached.fetchedAt <= ttl) {
        return cached.entries;
      }
    }

    try {
      return await this.refreshCatalog(ttl);
    } catch (error) {
      if (cached) return cached.entries;
      throw error;
    }
  }

  private async getSiteLabels(): Promise<string[]> {
    const ttl = this.getCacheTtlMs();
    const now = Date.now();
    if (ttl > 0) {
      if (this.labelsCache && this.labelsCache.expiresAt > now) {
        return this.labelsCache.value;
      }
      const stored = this.readStorage(LABELS_CACHE_KEY);
      if (Array.isArray(stored) && stored.length > 0) {
        const labels = stored as string[];
        this.labelsCache = { value: labels, expiresAt: now + ttl };
        return labels;
      }
    }

    return this.coalesce('labels', async () => {
      const data = await this.fetchJson<BloggerFeedResponse>(
        `${SITE}feeds/posts/summary?alt=json&max-results=1`,
      ).catch(() => null);
      const labels =
        data?.feed?.category?.flatMap(c => (c.term ? [c.term] : [])) ?? [];
      if (ttl > 0 && labels.length > 0) {
        const expiresAt = Date.now() + ttl;
        this.labelsCache = { value: labels, expiresAt };
        this.writeStorage(LABELS_CACHE_KEY, labels, expiresAt);
      }
      return labels;
    });
  }

  private async getPostEntries(suffix: string): Promise<BloggerEntry[]> {
    const ttl = this.getCacheTtlMs();
    if (ttl > 0) {
      const cached = this.postsCache.get(suffix);
      if (cached && cached.expiresAt > Date.now()) return cached.value;
    }

    return this.coalesce(`posts:${suffix}`, async () => {
      const first = await this.fetchJson<BloggerFeedResponse>(
        `${SITE}feeds/posts/summary${suffix}&max-results=150&start-index=1`,
      ).catch(() => null);
      if (!first) return [];

      const posts: BloggerEntry[] = [...(first.feed?.entry ?? [])];
      if (!posts.length) {
        if (ttl > 0) {
          this.postsCache.set(suffix, {
            value: posts,
            expiresAt: Date.now() + ttl,
          });
        }
        return posts;
      }

      const total = Number(first.feed?.openSearch$totalResults?.$t);
      const hasMore = Number.isFinite(total)
        ? posts.length < total
        : posts.length === 150;

      if (hasMore) {
        if (posts.length === 150) {
          const maxTotal = Number.isFinite(total) ? total : 25 * 150;
          const starts: number[] = [];
          for (
            let idx = 151;
            idx <= maxTotal && starts.length < 24;
            idx += 150
          ) {
            starts.push(idx);
          }
          for (let i = 0; i < starts.length; i += 4) {
            const batch = await Promise.all(
              starts
                .slice(i, i + 4)
                .map(startIdx =>
                  this.fetchJson<BloggerFeedResponse>(
                    `${SITE}feeds/posts/summary${suffix}&max-results=150&start-index=${startIdx}`,
                  ).catch(() => null),
                ),
            );
            for (const page of batch) {
              if (!page) return posts; // Don't cache partial/failed fetch.
              const entries = page.feed?.entry ?? [];
              posts.push(...entries);
              if (entries.length < 150) break;
            }
          }
        } else {
          // Sequential fallback when Blogger returns a short first page.
          let startIndex = 1 + posts.length;
          for (let page = 1; page < 25; page++) {
            const data = await this.fetchJson<BloggerFeedResponse>(
              `${SITE}feeds/posts/summary${suffix}&max-results=150&start-index=${startIndex}`,
            ).catch(() => null);
            if (!data) return posts;
            const entries = data.feed?.entry ?? [];
            if (!entries.length) break;
            posts.push(...entries);
            startIndex += entries.length;
            const pageTotal = Number(data.feed?.openSearch$totalResults?.$t);
            if (
              Number.isFinite(pageTotal)
                ? startIndex > pageTotal
                : entries.length < 150
            ) {
              break;
            }
          }
        }
      }

      if (ttl > 0) {
        this.postsCache.set(suffix, {
          value: posts,
          expiresAt: Date.now() + ttl,
        });
      }
      return posts;
    });
  }

  private getPostsByLabel(label: string): Promise<BloggerEntry[]> {
    return this.getPostEntries(`/-/${encodeURIComponent(label)}?alt=json`);
  }

  private async getSeriesPosts(
    title: string,
    explicitLabel: string | undefined,
    firstChapterPath: string | undefined,
    discovery: ChapterDiscovery,
    staticCount: number,
  ): Promise<BloggerEntry[]> {
    const key = seriesKey(title);
    const shortKey = seriesKey(title.split(/:\s|~/)[0]);
    if (!key) return [];

    const matchesTitle = (entry: BloggerEntry) => {
      const name = entry.title?.$t ?? '';
      const match = seriesKey(name.replace(chapterSuffix, ''));
      const href = entry.link?.find(l => l.rel === 'alternate')?.href;
      return (
        !!href &&
        isChapterPostUrl(href) &&
        (match === key || match === shortKey)
      );
    };

    let label = explicitLabel;
    let inferredFromChapter = false;

    if (!label && firstChapterPath) {
      const lookup = await this.fetchJson<BloggerFeedResponse>(
        `${SITE}feeds/posts/summary?alt=json&path=/${encodeURIComponent(firstChapterPath).replace(/%2F/g, '/')}`,
      ).catch(() => null);
      label = pickSeriesLabel(
        lookup?.feed?.entry?.[0]?.category,
        key,
        shortKey,
      );
      if (label) inferredFromChapter = true;
    }

    if (!label) {
      const labels = await this.getSiteLabels();
      const nonGeneric = labels.filter(
        t => !GENERIC_LABELS.has(t.toLowerCase()),
      );
      const exact = nonGeneric.filter(t => seriesKey(t) === key);
      const matches = exact.length
        ? exact
        : nonGeneric.filter(t => seriesKey(t) === shortKey);
      if (matches.length === 1) label = matches[0];
    }

    if (label) {
      const raw = (await this.getPostsByLabel(label).catch(() => [])).filter(
        e => {
          const href = e.link?.find(l => l.rel === 'alternate')?.href;
          return !!href && isChapterPostUrl(href);
        },
      );
      if (raw.length) {
        if (explicitLabel || inferredFromChapter) {
          const titleMatched = raw.filter(matchesTitle);
          return titleMatched.length > 0 ? titleMatched : raw;
        }
        const titleMatched = raw.filter(matchesTitle);
        if (titleMatched.length > 0) return titleMatched;
      }
    }

    if (discovery === 'feed' || staticCount < 2) {
      const query = title
        .replace(/\[[^\]]+\]/g, ' ')
        .trim()
        .split(/\s+/)
        .slice(0, 5)
        .join(' ');
      if (query.length < 4) return [];
      const entries = await this.getPostEntries(
        `?alt=json&q=${encodeURIComponent(query)}`,
      ).catch(() => []);
      return entries.filter(matchesTitle);
    }

    return [];
  }

  private async resolveMissingCovers(slice: CatalogEntry[]): Promise<void> {
    const missing = slice
      .filter(
        item =>
          !item.rawCover && !item.coverChecked && item.path.startsWith('p/'),
      )
      .slice(0, 6);
    if (!missing.length) return;

    let changed = false;
    const work = Promise.all(
      missing.map(item =>
        this.coalesce(`cover:${item.path}`, async () => {
          const data = await this.fetchJson<BloggerFeedResponse>(
            `${SITE}feeds/pages/default?alt=json&path=/${encodeURIComponent(item.path).replace(/%2F/g, '/')}`,
          ).catch(() => null);
          if (!data) return;
          item.coverChecked = true;
          changed = true;
          const html = data.feed?.entry?.[0]?.content?.$t;
          if (html) {
            const found = extractFirstImgSrcFromHtml(
              html,
              SITE + item.path,
              'raw',
            );
            if (found) item.rawCover = found;
          }
        }),
      ),
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      work.finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      }),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, MISSING_COVER_TIMEOUT_MS);
      }),
    ]);
    if (changed) {
      this.persistCatalog(this.getCacheTtlMs());
    }
    void work.catch(() => undefined);
  }

  private toNovelItems(entries: CatalogEntry[]): Plugin.NovelItem[] {
    const format = this.getImageFormat();
    return entries.map(entry => {
      const cover = optimizeImageUrl(entry.rawCover, SITE + entry.path, format);
      return {
        name: entry.name,
        path: entry.path,
        ...(cover ? { cover } : {}),
      };
    });
  }

  private filterCatalog(
    entries: CatalogEntry[],
    langFilter: string,
  ): CatalogEntry[] {
    if (langFilter === 'eng') {
      return entries.filter(e => isEnglishNovel(e.name));
    }
    if (langFilter === 'id') {
      return entries.filter(e => !isEnglishNovel(e.name));
    }
    return entries;
  }

  async popularNovels(
    pageNo: number,
    options?: Plugin.PopularNovelsOptions<Filters>,
  ): Promise<Plugin.NovelItem[]> {
    const langFilter =
      (options?.filters?.language?.value as string | undefined) ?? 'all';
    const start = (pageNo - 1) * PAGE_SIZE;

    if (options?.showLatestNovels) {
      const postStart = (pageNo - 1) * 60 + 1;
      const [recentFeed, catalog] = await Promise.all([
        this.fetchJson<BloggerFeedResponse>(
          `${SITE}feeds/posts/summary?alt=json&max-results=60&start-index=${postStart}`,
        ).catch(() => null),
        this.getCatalog(),
      ]);

      const filtered = this.filterCatalog(catalog, langFilter);
      const byKey = new Map<string, CatalogEntry>();
      for (const item of filtered) {
        const k1 = seriesKey(item.name);
        if (k1 && !byKey.has(k1)) byKey.set(k1, item);
        const k2 = seriesKey(item.name.split(/:\s|~/)[0]);
        if (k2 && !byKey.has(k2)) byKey.set(k2, item);
      }

      const matched: CatalogEntry[] = [];
      const seenPaths = new Set<string>();
      for (const post of recentFeed?.feed?.entry ?? []) {
        let hit: CatalogEntry | undefined;
        for (const cat of post.category ?? []) {
          const term = cat.term?.trim();
          if (!term || GENERIC_LABELS.has(term.toLowerCase())) continue;
          hit = byKey.get(seriesKey(term));
          if (hit) break;
        }
        if (!hit && post.title?.$t) {
          hit = byKey.get(seriesKey(post.title.$t.replace(chapterSuffix, '')));
        }
        if (hit && !seenPaths.has(hit.path)) {
          seenPaths.add(hit.path);
          matched.push(hit);
          if (matched.length >= PAGE_SIZE) break;
        }
      }

      if (matched.length > 0) {
        await this.resolveMissingCovers(matched);
        return this.toNovelItems(matched);
      }
      if (pageNo > 1) return [];
    }

    const catalog = this.filterCatalog(await this.getCatalog(), langFilter);
    const slice = catalog.slice(start, start + PAGE_SIZE);
    await this.resolveMissingCovers(slice);
    return this.toNovelItems(slice);
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const query = searchTerm.trim().toLowerCase();
    if (!query) return [];

    const catalog = await this.getCatalog();
    const matched = catalog.filter(item =>
      item.name.toLowerCase().includes(query),
    );
    const start = (pageNo - 1) * PAGE_SIZE;
    const slice = matched.slice(start, start + PAGE_SIZE);
    await this.resolveMissingCovers(slice);
    return this.toNovelItems(slice);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const cleanPath = novelPath.replace(/^\/+/, '');
    const pageUrl = SITE + cleanPath;
    const useFeed = this.useFeedMode();
    const format = this.getImageFormat();

    let title = '';
    let bodyHtml = '';
    let thumbnail: string | undefined;

    if (useFeed && cleanPath.startsWith('p/')) {
      const feedData = await this.fetchJson<BloggerFeedResponse>(
        `${SITE}feeds/pages/default?alt=json&path=/${encodeURIComponent(cleanPath).replace(/%2F/g, '/')}`,
      ).catch(() => null);
      const entry = feedData?.feed?.entry?.[0];
      thumbnail = entry?.media$thumbnail?.url;
      if (entry?.content?.$t) {
        title = (entry.title?.$t ?? '').trim();
        bodyHtml = entry.content.$t;
      }
    }

    if (!bodyHtml) {
      const res = await fetchApi(pageUrl);
      if (!res.ok) {
        throw new Error(`Failed to load novel page: HTTP ${res.status}`);
      }
      const html = await res.text();
      const $page = parseHTML(html);
      const rawTitle =
        $page('h3.post-title, h1.post-title, .post-title')
          .first()
          .text()
          .trim() ||
        $page('meta[property="og:title"]').attr('content')?.trim() ||
        $page('title').text().trim();
      title = rawTitle.replace(/\s*[-|]\s*Kaori TL.*$/i, '').trim();
      bodyHtml = $page('.post-body, .entry-content').first().html() ?? '';
    }

    const $ = parseHTML(`<div id="__body">${bodyHtml}</div>`);
    const body = $('#__body');
    const cover =
      extractFirstCover($, pageUrl, format) ??
      optimizeImageUrl(thumbnail, pageUrl, format);
    const cachedEntry = this.catalogCache?.entries.find(
      e => e.path === cleanPath,
    );
    if (
      cachedEntry &&
      (!cachedEntry.coverChecked || (!cachedEntry.rawCover && cover))
    ) {
      if (cover && !cachedEntry.rawCover) cachedEntry.rawCover = cover;
      cachedEntry.coverChecked = true;
      this.persistCatalog(this.getCacheTtlMs());
    }

    let author: string | undefined;
    let artist: string | undefined;
    let genres: string | undefined;
    let statusText = '';
    const summaryParts: string[] = [];

    const paragraphs = body.find('p').toArray();
    for (let i = 0; i < paragraphs.length; i++) {
      const label = $(paragraphs[i])
        .text()
        .replace(/\u00a0/g, ' ')
        .trim();
      const nextText =
        i + 1 < paragraphs.length
          ? $(paragraphs[i + 1])
              .text()
              .replace(/\u00a0/g, ' ')
              .trim()
          : '';

      const genreMatch = label.match(/^genres?\s*:\s*(.*)$/i);
      const authorMatch = label.match(/^author\s*:\s*(.*)$/i);
      const artistMatch = label.match(/^artist\s*:\s*(.*)$/i);
      const statusMatch = label.match(/^status(?:\s+in\s+coo)?\s*:\s*(.*)$/i);
      const synopsisMatch = label.match(/^synopsis\s*:\s*(.*)$/i);

      if (genreMatch) {
        const val = genreMatch[1].trim() || nextText;
        if (val) {
          genres = val
            .split(',')
            .map(g => g.trim())
            .filter(Boolean)
            .join(', ');
        }
      } else if (authorMatch) {
        const val = authorMatch[1].trim() || nextText;
        if (val) author = val;
      } else if (artistMatch) {
        const val = artistMatch[1].trim() || nextText;
        if (val) artist = val;
      } else if (statusMatch) {
        const val = statusMatch[1].trim() || nextText;
        if (val) statusText = val;
      } else if (synopsisMatch) {
        if (synopsisMatch[1].trim()) summaryParts.push(synopsisMatch[1].trim());
        for (let j = i + 1; j < paragraphs.length; j++) {
          const pEl = $(paragraphs[j]);
          if (
            pEl.find('a').length > 0 &&
            isChapterPostUrl(pEl.find('a').attr('href') ?? '')
          ) {
            break;
          }
          const txt = pEl
            .text()
            .replace(/\u00a0/g, ' ')
            .trim();
          if (/^(chapter|volume|arc|prologue|illustrations?)/i.test(txt)) {
            break;
          }
          if (txt) summaryParts.push(txt);
        }
      }
    }

    let status: string = NovelStatus.Ongoing;
    if (/complete|tamat|end/i.test(statusText)) {
      status = NovelStatus.Completed;
    } else if (/hiatus/i.test(statusText)) {
      status = NovelStatus.OnHiatus;
    } else if (/drop|cancel/i.test(statusText)) {
      status = NovelStatus.Cancelled;
    }

    const seenPaths = new Set<string>();
    const chapters: Plugin.ChapterItem[] = [];

    body.find('a[href]').each((_, el) => {
      const href = $(el).attr('href')?.trim();
      if (!href || !isChapterPostUrl(href)) return;

      const chPath = toRelativePath(href);
      if (!chPath || seenPaths.has(chPath)) return;
      seenPaths.add(chPath);

      const chName =
        $(el).text().replace(/\s+/g, ' ').trim() ||
        `Chapter ${chapters.length + 1}`;
      chapters.push({
        name: chName,
        path: chPath,
      });
    });

    const discovery = this.getChapterDiscovery();
    const exactDates = this.getBoolSetting('fetchReleaseDates', true);
    const explicitLabel = body
      .find('[data-series-label]')
      .first()
      .attr('data-series-label')
      ?.trim();
    const authoredCount = chapters.length;
    const releaseMap = new Map<string, string>();

    if (discovery === 'static') {
      if (exactDates && authoredCount > 0) {
        const lookup = await this.fetchJson<BloggerFeedResponse>(
          `${SITE}feeds/posts/summary?alt=json&path=/${encodeURIComponent(chapters[0].path).replace(/%2F/g, '/')}`,
        ).catch(() => null);
        const label = pickSeriesLabel(
          lookup?.feed?.entry?.[0]?.category,
          seriesKey(title),
          seriesKey(title.split(/:\s|~/)[0]),
        );
        if (label) {
          const entries = await this.getPostsByLabel(label).catch(() => []);
          for (const entry of entries) {
            const href = entry.link?.find(l => l.rel === 'alternate')?.href;
            const time = entry.published?.$t || entry.updated?.$t;
            if (href && isChapterPostUrl(href) && time) {
              releaseMap.set(toRelativePath(href), time);
            }
          }
        }
      }
    } else {
      const posts = cleanPath.startsWith('p/')
        ? await this.getSeriesPosts(
            title,
            explicitLabel,
            chapters[0]?.path,
            discovery,
            authoredCount,
          )
        : [];

      const feedChapters: Plugin.ChapterItem[] = [];
      const feedSeen = new Set<string>();
      for (const entry of [...posts].reverse()) {
        const href = entry.link?.find(l => l.rel === 'alternate')?.href;
        if (!href || !isChapterPostUrl(href)) continue;
        const chPath = toRelativePath(href);
        const time = entry.published?.$t || entry.updated?.$t;
        if (time && Number.isFinite(Date.parse(time))) {
          releaseMap.set(chPath, time);
        }
        const chName =
          parseHTML(entry.title?.$t ?? '', null, false)
            .text()
            .trim() || `Chapter ${feedChapters.length + 1}`;

        if (!feedSeen.has(chPath)) {
          feedSeen.add(chPath);
          feedChapters.push({ name: chName, path: chPath });
        }
        if (!seenPaths.has(chPath)) {
          seenPaths.add(chPath);
          chapters.push({ name: chName, path: chPath });
        }
      }

      const orderTime = (p: string) =>
        Date.parse(releaseMap.get(p) ?? '') ||
        Date.parse(dateFallbackFromPath(p) ?? '') ||
        0;

      if (discovery === 'feed' && feedChapters.length > 0) {
        feedChapters.sort((a, b) => orderTime(a.path) - orderTime(b.path));
        chapters.splice(0, chapters.length, ...feedChapters);
      } else if (chapters.length > authoredCount && authoredCount < 2) {
        chapters.sort((a, b) => orderTime(a.path) - orderTime(b.path));
      }
    }

    for (const [index, ch] of chapters.entries()) {
      ch.chapterNumber = index + 1;
      ch.releaseTime =
        (exactDates ? releaseMap.get(ch.path) : undefined) ??
        dateFallbackFromPath(ch.path);
    }

    return {
      name: title,
      path: cleanPath,
      ...(cover ? { cover } : {}),
      ...(author ? { author } : {}),
      ...(artist ? { artist } : {}),
      ...(genres ? { genres } : {}),
      ...(summaryParts.length > 0
        ? { summary: summaryParts.join('\n\n') }
        : {}),
      status,
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<Plugin.ChapterContent> {
    const cleanPath = chapterPath.replace(/^\/+/, '');
    const pageUrl = SITE + cleanPath;
    const useFeed = this.useFeedMode();
    const cleanOpts: CleanChapterOptions = {
      imageFormat: this.getImageFormat(),
      loadImages: this.getBoolSetting('loadChapterImages', true),
      cleanStyles: this.getBoolSetting('cleanChapterStyles', true),
    };

    if (useFeed) {
      const feedData = await this.fetchJson<BloggerFeedResponse>(
        `${SITE}feeds/posts/default?alt=json&path=/${encodeURIComponent(cleanPath).replace(/%2F/g, '/')}`,
      ).catch(() => null);
      const rawHtml = feedData?.feed?.entry?.[0]?.content?.$t;
      if (rawHtml) {
        return {
          state: 'ready',
          type: 'novel',
          html: cleanChapterHtml(rawHtml, pageUrl, cleanOpts),
        };
      }
    }

    const res = await fetchApi(pageUrl);
    if (!res.ok) {
      throw new Error(`Failed to load chapter: HTTP ${res.status}`);
    }
    const html = await res.text();
    const $ = parseHTML(html);

    const content = $('.post-body, .entry-content').first();
    if (!content.length) {
      throw new Error('Could not find chapter content container');
    }

    return {
      state: 'ready',
      type: 'novel',
      html: cleanChapterHtml(content.html() ?? '', pageUrl, cleanOpts),
    };
  }
}

export default new KaoriTranslationPlugin();
