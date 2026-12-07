import { fetchApi } from '@libs/fetch';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';
import { storage } from '@libs/storage';
import { NekoriBasePlugin } from '@nekori/plugin';
import { load as parseHTML } from 'cheerio';

import { Plugin } from '@/types/plugin';

const SITE = 'https://kaoritranslation.blogspot.com/';
const PAGE_SIZE = 25;
const FEED_CACHE_TTL_MS = 5 * 60 * 1000;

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
  return /^https?:\/\/kaoritranslation\.blogspot\.com\/20\d{2}\/\d{2}\//i.test(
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
    if (
      src &&
      !src.includes('transparent.gif') &&
      !src.includes('kaoritranslation-Sharable-Profile')
    ) {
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

function isEnglishNovel(title: string): boolean {
  return /\[eng\]|english/i.test(title);
}

function isExcludedPage(title: string, path: string): boolean {
  if (!title.trim()) return true;
  if (/^\[manga\]/i.test(title.trim())) return true;
  return EXCLUDED_PAGE_SLUGS.has(path.toLowerCase());
}

function cleanChapterHtml(rawHtml: string): string {
  const $ = parseHTML(`<div id="__root">${rawHtml}</div>`);
  const root = $('#__root');
  root
    .find(
      'script, style, noscript, iframe, ins, .adsbygoogle, .post-footer, .share-buttons, .sharedaddy, a[name="more"]',
    )
    .remove();
  return root.html() ?? '';
}

class KaoriTranslationPlugin extends NekoriBasePlugin {
  id = 'kaoritranslation';
  name = 'Kaori Translation';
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
      throw new Error(`Kaori Translation feed returned HTTP ${res.status}`);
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

  private mapFeedEntries(
    entries: BloggerEntry[],
    langFilter = 'all',
  ): Plugin.NovelItem[] {
    const novels: Plugin.NovelItem[] = [];
    for (const entry of entries) {
      const title = (entry.title?.$t ?? '').trim();
      const altLink = entry.link?.find(l => l.rel === 'alternate')?.href;
      if (!altLink) continue;

      const path = toRelativePath(altLink);
      if (isExcludedPage(title, path)) continue;

      if (langFilter === 'eng' && !isEnglishNovel(title)) continue;
      if (langFilter === 'id' && isEnglishNovel(title)) continue;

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

  async popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const langFilter = options?.filters?.language?.value ?? 'all';
    const allEntries = await this.getAllPagesSummary();
    const mapped = this.mapFeedEntries(allEntries, langFilter);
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
    const cover = extractFirstCover(bodyHtml);

    let author: string | undefined;
    let artist: string | undefined;
    let genres: string | undefined;
    let statusText = '';
    const summaryParts: string[] = [];

    const paragraphs = body.find('p').toArray();
    for (let i = 0; i < paragraphs.length; i++) {
      const label = $(paragraphs[i]).text().replace(/\u00a0/g, ' ').trim();
      const nextText =
        i + 1 < paragraphs.length
          ? $(paragraphs[i + 1])
              .text()
              .replace(/\u00a0/g, ' ')
              .trim()
          : '';

      if (/^genre\s*:/i.test(label) && nextText) {
        genres = nextText
          .split(',')
          .map(g => g.trim())
          .filter(Boolean)
          .join(', ');
      } else if (/^author\s*:/i.test(label) && nextText) {
        author = nextText;
      } else if (/^artist\s*:/i.test(label) && nextText) {
        artist = nextText;
      } else if (/^status(\s+in\s+coo)?\s*:/i.test(label) && nextText) {
        statusText = nextText;
      } else if (/^synopsis\s*:/i.test(label)) {
        for (let j = i + 1; j < paragraphs.length; j++) {
          const pEl = $(paragraphs[j]);
          if (
            pEl.find('a').length > 0 &&
            isChapterPostUrl(pEl.find('a').attr('href') ?? '')
          ) {
            break;
          }
          const txt = pEl.text().replace(/\u00a0/g, ' ').trim();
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

    const content = $('.post-body, .entry-content').first();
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

export default new KaoriTranslationPlugin();
