import { fetchApi } from '@libs/fetch';
import { NovelStatus } from '@libs/novelStatus';
import { storage } from '@libs/storage';
import { NekoriBasePlugin } from '@nekori/plugin';
import { load as parseHTML } from 'cheerio';

import { Plugin } from '@/types/plugin';

const SITE = 'https://wntranslationsforfun.blogspot.com/';
const PAGE_SIZE = 25;
const FEED_CACHE_TTL_MS = 5 * 60 * 1000;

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
    entry?: BloggerEntry[];
  };
};

type CacheEntry<T> = {
  value: T;
  expiresAt: number;
};

function toRelativePath(url: string): string {
  try {
    const parsed = new URL(url, SITE);
    return parsed.pathname.replace(/^\/+/, '');
  } catch {
    return url.replace(SITE, '').replace(/^\/+/, '');
  }
}

function isChapterPostUrl(href: string): boolean {
  return /^https?:\/\/wntranslationsforfun\.blogspot\.com\/20\d{2}\/\d{2}\//i.test(
    href,
  );
}

function upgradeThumbnail(url?: string): string | undefined {
  if (!url || url.includes('transparent.gif')) return undefined;
  return url.replace(/\/s\d+(?:-c)?\//, '/s1600/');
}

function extractFirstCover(html: string): string | undefined {
  const $ = parseHTML(html);
  let cover: string | undefined;
  $('img').each((_, el) => {
    const src = $(el).attr('src') || $(el).attr('data-src');
    if (src && !src.includes('transparent.gif')) {
      cover = src;
      return false;
    }
  });
  return cover;
}

function dateFallbackFromPath(path: string): string | null {
  const match = path.match(/^(20\d{2})\/(\d{2})\//);
  return match ? `${match[1]}-${match[2]}-01` : null;
}

function cleanChapterHtml(rawHtml: string): string {
  const $ = parseHTML(`<div id="__root">${rawHtml}</div>`);
  const root = $('#__root');
  root
    .find(
      'script, style, noscript, iframe, ins, .adsbygoogle, .post-footer, .share-buttons, .sharedaddy, .meta-actions, a[name="more"]',
    )
    .remove();
  return root.html() ?? '';
}

class WNTranslationsForFunPlugin extends NekoriBasePlugin {
  id = 'wntranslationsforfun';
  name = 'WN Translations For Fun';
  icon = 'icon.png';
  site = SITE;
  version = '1.0.1';
  webStorageUtilized = true;

  pluginSettings: Plugin.PluginSettings = {
    useFeedApi: {
      value: true,
      label: 'Fast JSON Feed mode (skip theme HTML)',
      type: 'Switch',
    },
    fetchReleaseDates: {
      value: true,
      label: 'Fetch exact chapter release dates',
      type: 'Switch',
    },
  };

  private pagesSummaryCache?: CacheEntry<BloggerEntry[]>;
  private labelDatesCache = new Map<string, CacheEntry<Map<string, string>>>();
  private inFlight = new Map<string, Promise<unknown>>();

  private getSetting(key: string, fallback: boolean): boolean {
    const val = storage.get(key);
    return typeof val === 'boolean' ? val : fallback;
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
      throw new Error(
        `WN Translations For Fun feed returned HTTP ${res.status}`,
      );
    }
    return (await res.json()) as T;
  }

  private async getAllPagesSummary(): Promise<BloggerEntry[]> {
    const now = Date.now();
    if (this.pagesSummaryCache && this.pagesSummaryCache.expiresAt > now) {
      return this.pagesSummaryCache.value;
    }
    return this.coalesce('pages:summary', async () => {
      const data = await this.fetchJson<BloggerFeedResponse>(
        `${SITE}feeds/pages/summary?alt=json&max-results=150`,
      );
      const entries = data.feed?.entry ?? [];
      this.pagesSummaryCache = {
        value: entries,
        expiresAt: Date.now() + FEED_CACHE_TTL_MS,
      };
      return entries;
    });
  }

  private async getChapterReleaseMap(
    firstChapterPath: string,
  ): Promise<Map<string, string>> {
    const lookup = await this.fetchJson<BloggerFeedResponse>(
      `${SITE}feeds/posts/summary?alt=json&path=/${encodeURIComponent(firstChapterPath).replace(/%2F/g, '/')}`,
    ).catch(() => null);

    const label = lookup?.feed?.entry?.[0]?.category?.[0]?.term;
    if (!label) return new Map();

    const now = Date.now();
    const cached = this.labelDatesCache.get(label);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }

    return this.coalesce(`label:${label}`, async () => {
      const map = new Map<string, string>();
      const encodedLabel = encodeURIComponent(label);
      let startIndex = 1;
      let totalResults = Infinity;

      while (startIndex <= totalResults && startIndex <= 451) {
        const data = await this.fetchJson<BloggerFeedResponse>(
          `${SITE}feeds/posts/summary/-/${encodedLabel}?alt=json&max-results=150&start-index=${startIndex}`,
        );
        const entries = data.feed?.entry ?? [];
        const parsedTotal = Number(data.feed?.openSearch$totalResults?.$t);
        if (Number.isFinite(parsedTotal)) totalResults = parsedTotal;
        if (entries.length === 0) break;

        for (const entry of entries) {
          const alt = entry.link?.find(l => l.rel === 'alternate')?.href;
          const pub = entry.published?.$t || entry.updated?.$t;
          if (alt && pub) {
            map.set(toRelativePath(alt), pub);
          }
        }
        if (entries.length < 150) break;
        startIndex += entries.length;
      }

      this.labelDatesCache.set(label, {
        value: map,
        expiresAt: Date.now() + FEED_CACHE_TTL_MS,
      });
      return map;
    });
  }

  private mapFeedEntries(entries: BloggerEntry[]): Plugin.NovelItem[] {
    const novels: Plugin.NovelItem[] = [];
    for (const entry of entries) {
      const title = (entry.title?.$t ?? '').trim();
      const altLink = entry.link?.find(l => l.rel === 'alternate')?.href;
      if (!title || !altLink) continue;

      const path = toRelativePath(altLink);
      const cover =
        upgradeThumbnail(entry.media$thumbnail?.url) ||
        (entry.content?.$t ? extractFirstCover(entry.content.$t) : undefined);

      novels.push({
        name: title,
        path,
        ...(cover ? { cover } : {}),
      });
    }
    return novels;
  }

  async popularNovels(pageNo: number): Promise<Plugin.NovelItem[]> {
    const allEntries = await this.getAllPagesSummary();
    const mapped = this.mapFeedEntries(allEntries);
    const start = (pageNo - 1) * PAGE_SIZE;
    return mapped.slice(start, start + PAGE_SIZE);
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const query = searchTerm.trim().toLowerCase();
    if (!query) return [];

    const allEntries = await this.getAllPagesSummary();
    const matched = this.mapFeedEntries(
      allEntries.filter(e =>
        (e.title?.$t ?? '').toLowerCase().includes(query),
      ),
    );
    const start = (pageNo - 1) * PAGE_SIZE;
    return matched.slice(start, start + PAGE_SIZE);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const cleanPath = novelPath.replace(/^\/+/, '');
    const useFeed = this.getSetting('useFeedApi', true);

    let title = '';
    let bodyHtml = '';

    if (useFeed && cleanPath.startsWith('p/')) {
      const feedData = await this.fetchJson<BloggerFeedResponse>(
        `${SITE}feeds/pages/default?alt=json&path=/${encodeURIComponent(cleanPath).replace(/%2F/g, '/')}`,
      ).catch(() => null);
      const entry = feedData?.feed?.entry?.[0];
      if (entry?.content?.$t) {
        title = (entry.title?.$t ?? '').trim();
        bodyHtml = entry.content.$t;
      }
    }

    if (!bodyHtml) {
      const res = await fetchApi(`${SITE}${cleanPath}`);
      if (!res.ok) {
        throw new Error(`Failed to load novel page: HTTP ${res.status}`);
      }
      const html = await res.text();
      const $page = parseHTML(html);
      title =
        $page('h1.post-title, h3.post-title, .post-title')
          .first()
          .text()
          .trim() ||
        $page('meta[property="og:title"]').attr('content')?.trim() ||
        $page('title')
          .text()
          .replace(/\s*[-|]\s*JP Translations for fun.*$/i, '')
          .trim();
      bodyHtml =
        $page('#reader-content, .post-body, .entry-content').first().html() ??
        '';
    }

    const $ = parseHTML(`<div id="__body">${bodyHtml}</div>`);
    const body = $('#__body');
    const cover = extractFirstCover(bodyHtml);

    let summary = body
      .find('blockquote')
      .first()
      .text()
      .replace(/^synopsis\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!summary) {
      const paragraphs: string[] = [];
      body.find('p').each((_, el) => {
        const p = $(el);
        if (
          p.find('a[href]').length > 0 &&
          isChapterPostUrl(p.find('a').attr('href') ?? '')
        ) {
          return false;
        }
        const txt = p.text().replace(/\u00a0/g, ' ').trim();
        if (txt && !/^synopsis$/i.test(txt)) {
          paragraphs.push(txt);
        }
      });
      summary = paragraphs.slice(0, 5).join('\n\n');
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
        chapterNumber: chapters.length + 1,
      });
    });

    if (chapters.length > 0 && this.getSetting('fetchReleaseDates', true)) {
      const releaseMap = await this.getChapterReleaseMap(chapters[0].path);
      for (const ch of chapters) {
        ch.releaseTime = releaseMap.get(ch.path) ?? dateFallbackFromPath(ch.path);
      }
    } else {
      for (const ch of chapters) {
        ch.releaseTime = dateFallbackFromPath(ch.path);
      }
    }

    return {
      name: title,
      path: cleanPath,
      ...(cover ? { cover } : {}),
      ...(summary ? { summary } : {}),
      status: NovelStatus.Ongoing,
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<Plugin.ChapterContent> {
    const cleanPath = chapterPath.replace(/^\/+/, '');
    const useFeed = this.getSetting('useFeedApi', true);

    if (useFeed) {
      const feedData = await this.fetchJson<BloggerFeedResponse>(
        `${SITE}feeds/posts/default?alt=json&path=/${encodeURIComponent(cleanPath).replace(/%2F/g, '/')}`,
      ).catch(() => null);
      const rawHtml = feedData?.feed?.entry?.[0]?.content?.$t;
      if (rawHtml) {
        return {
          state: 'ready',
          type: 'novel',
          html: cleanChapterHtml(rawHtml),
        };
      }
    }

    const res = await fetchApi(`${SITE}${cleanPath}`);
    if (!res.ok) {
      throw new Error(`Failed to load chapter: HTTP ${res.status}`);
    }
    const html = await res.text();
    const $ = parseHTML(html);

    const content = $('#reader-content, .post-body, .entry-content').first();
    if (!content.length) {
      throw new Error('Could not find chapter content container');
    }

    return {
      state: 'ready',
      type: 'novel',
      html: cleanChapterHtml(content.html() ?? ''),
    };
  }
}

export default new WNTranslationsForFunPlugin();
