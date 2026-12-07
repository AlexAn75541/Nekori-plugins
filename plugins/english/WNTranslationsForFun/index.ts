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
    category?: { term?: string }[];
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

function seriesKey(title: string): string {
  return parseHTML(title, null, false)
    .text()
    .toLowerCase()
    .replace(/\[(?:ln|wn)\]|\((?:ln|wn|light novel|web novel)\)/g, '')
    .replace(/[’']/g, '')
    .replace(/\b([a-z]{3,}[a-rt-z])s\b/g, '$1')
    .replace(/[\s~_.:;!?–—,/-]+/g, '');
}

const chapterSuffix =
  /\s+(?:vol(?:ume)?\.?\s*\d|ch(?:apter)?\.?\s*\d|v\d+c\d|prologue\b|epilogue\b|afterword\b|illustrations?\b|interlude\b|extra\b).*$/i;

function coverUrl(
  value: string | undefined,
  pageUrl: string,
  size: number,
): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value.trim(), pageUrl);
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username ||
      url.password ||
      /\/transparent\.gif$/i.test(url.pathname)
    ) {
      return undefined;
    }

    if (url.hostname === 'blogger.googleusercontent.com') {
      // Blogger uses both path segments and =size suffixes for image variants.
      url.pathname = url.pathname
        .replace(
          /\/(?:s\d+(?:-w\d+-h\d+)?|w\d+-h\d+)(?:-c)?(?=\/[^/]+$)/,
          `/s${size}`,
        )
        .replace(
          /^(\/img\/a\/[^/=]+)(?:=[sw]\d+(?:-[wh]\d+)*(?:-c)?)?$/,
          `$1=s${size}`,
        );
    }
    return url.href;
  } catch {
    return undefined;
  }
}

function extractFirstCover(
  $: ReturnType<typeof parseHTML>,
  pageUrl: string,
  size: number,
): string | undefined {
  let cover: string | undefined;
  $('img').each((_, el) => {
    const img = $(el);
    cover =
      coverUrl(img.attr('data-src'), pageUrl, size) ??
      coverUrl(img.attr('src'), pageUrl, size);
    if (cover) return false;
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
  version = '1.0.3';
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

  private pagesCache?: CacheEntry<Plugin.NovelItem[]>;
  private postsCache = new Map<string, CacheEntry<BloggerEntry[]>>();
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

  private async getCatalog(): Promise<Plugin.NovelItem[]> {
    const now = Date.now();
    if (this.pagesCache && this.pagesCache.expiresAt > now) {
      return this.pagesCache.value;
    }
    return this.coalesce('pages', async () => {
      // Summary feeds omit externally hosted covers.
      const data = await this.fetchJson<BloggerFeedResponse>(
        `${SITE}feeds/pages/default?alt=json&max-results=150`,
      );
      const novels = this.mapFeedEntries(data.feed?.entry ?? []);
      this.pagesCache = {
        value: novels,
        expiresAt: Date.now() + FEED_CACHE_TTL_MS,
      };
      return novels;
    });
  }

  private async getChapterReleaseMap(
    firstChapterPath: string,
  ): Promise<Map<string, string>> {
    const lookup = await this.fetchJson<BloggerFeedResponse>(
      `${SITE}feeds/posts/summary?alt=json&path=/${encodeURIComponent(firstChapterPath).replace(/%2F/g, '/')}`,
    ).catch(() => null);

    const label = lookup?.feed?.entry?.[0]?.category?.[0]?.term;
    const map = new Map<string, string>();
    if (!label) return map;
    const entries = await this.getPostsByLabel(label).catch(() => []);
    for (const entry of entries) {
      const alt = entry.link?.find(l => l.rel === 'alternate')?.href;
      const pub = entry.published?.$t || entry.updated?.$t;
      if (alt && isChapterPostUrl(alt) && pub)
        map.set(toRelativePath(alt), pub);
    }
    return map;
  }

  private getPostsByLabel(label: string): Promise<BloggerEntry[]> {
    return this.getPostEntries(`/-/${encodeURIComponent(label)}?alt=json`);
  }

  private async getPostEntries(suffix: string): Promise<BloggerEntry[]> {
    const cached = this.postsCache.get(suffix);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    return this.coalesce(`posts:${suffix}`, async () => {
      const posts: BloggerEntry[] = [];
      let startIndex = 1;
      for (let page = 0; page < 25; page++) {
        const data = await this.fetchJson<BloggerFeedResponse>(
          `${SITE}feeds/posts/summary${suffix}&max-results=150&start-index=${startIndex}`,
        ).catch(() => null);
        if (!data) return posts; // Don't cache a failed or interrupted fetch.
        const { feed } = data;
        const entries = feed?.entry ?? [];
        if (!entries.length) break;
        posts.push(...entries);
        startIndex += entries.length;
        const total = Number(feed?.openSearch$totalResults?.$t);
        // Blogger can return a short page even when more posts are available.
        if (
          Number.isFinite(total) ? startIndex > total : entries.length < 150
        ) {
          break;
        }
      }
      this.postsCache.set(suffix, {
        value: posts,
        expiresAt: Date.now() + FEED_CACHE_TTL_MS,
      });
      return posts;
    });
  }

  private async getSeriesPosts(
    title: string,
    label?: string,
  ): Promise<BloggerEntry[]> {
    const key = seriesKey(title);
    const shortKey = seriesKey(title.split(/:\s/)[0]);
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

    if (!label) {
      const data = await this.fetchJson<BloggerFeedResponse>(
        `${SITE}feeds/posts/summary?alt=json&max-results=1`,
      ).catch(() => null);
      const labels =
        data?.feed?.category?.flatMap(c => (c.term ? [c.term] : [])) ?? [];
      const exact = labels.filter(term => seriesKey(term) === key);
      const matches = exact.length
        ? exact
        : labels.filter(term => seriesKey(term) === shortKey);
      if (matches.length === 1) label = matches[0];
    }

    if (label) {
      const entries = (
        await this.getPostsByLabel(label).catch(() => [])
      ).filter(matchesTitle);
      if (entries.length) return entries;
    }

    const query = title.trim().split(/\s+/).slice(0, 5).join(' ');
    if (query.length < 4) return [];
    const entries = await this.getPostEntries(
      `?alt=json&q=${encodeURIComponent(query)}`,
    ).catch(() => []);
    return entries.filter(matchesTitle);
  }

  private mapFeedEntries(entries: BloggerEntry[]): Plugin.NovelItem[] {
    const novels: Plugin.NovelItem[] = [];
    for (const entry of entries) {
      const title = (entry.title?.$t ?? '').trim();
      const altLink = entry.link?.find(l => l.rel === 'alternate')?.href;
      if (!title || !altLink) continue;

      const path = toRelativePath(altLink);
      const pageUrl = SITE + path;
      const cover =
        (entry.content?.$t
          ? extractFirstCover(parseHTML(entry.content.$t), pageUrl, 800)
          : undefined) ?? coverUrl(entry.media$thumbnail?.url, pageUrl, 800);

      novels.push({
        name: title,
        path,
        ...(cover ? { cover } : {}),
      });
    }
    return novels;
  }

  async popularNovels(pageNo: number): Promise<Plugin.NovelItem[]> {
    const catalog = await this.getCatalog();
    const start = (pageNo - 1) * PAGE_SIZE;
    return catalog.slice(start, start + PAGE_SIZE);
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const query = searchTerm.trim().toLowerCase();
    if (!query) return [];

    const catalog = await this.getCatalog();
    const matched = catalog.filter(novel =>
      novel.name.toLowerCase().includes(query),
    );
    const start = (pageNo - 1) * PAGE_SIZE;
    return matched.slice(start, start + PAGE_SIZE);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const cleanPath = novelPath.replace(/^\/+/, '');
    const useFeed = this.getSetting('useFeedApi', true);

    let title = '';
    let bodyHtml = '';
    let thumbnail: string | undefined;
    const pageUrl = SITE + cleanPath;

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
    const cover =
      extractFirstCover($, pageUrl, 1600) ?? coverUrl(thumbnail, pageUrl, 1600);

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
      });
    });

    const exactDates = this.getSetting('fetchReleaseDates', true);
    const label = body
      .find('[data-series-label]')
      .first()
      .attr('data-series-label')
      ?.trim();
    // ponytail: Keep multi-link TOCs unless the page explicitly declares a series label.
    const authoredCount = chapters.length;
    const posts =
      cleanPath.startsWith('p/') && (chapters.length < 2 || label)
        ? await this.getSeriesPosts(title, label)
        : [];
    const releaseMap =
      posts.length === 0 && exactDates && chapters.length > 0
        ? await this.getChapterReleaseMap(chapters[0].path)
        : new Map<string, string>();

    for (const entry of [...posts].reverse()) {
      const href = entry.link?.find(l => l.rel === 'alternate')?.href;
      if (!href) continue;
      const path = toRelativePath(href);
      const time = entry.published?.$t || entry.updated?.$t;
      if (time && Number.isFinite(Date.parse(time))) releaseMap.set(path, time);
      if (seenPaths.has(path)) continue;
      seenPaths.add(path);
      chapters.push({
        name: parseHTML(entry.title?.$t ?? '', null, false)
          .text()
          .trim(),
        path,
      });
    }

    if (chapters.length > authoredCount && authoredCount < 2) {
      const orderTime = (path: string) =>
        Date.parse(releaseMap.get(path) ?? '') ||
        Date.parse(dateFallbackFromPath(path) ?? '') ||
        0;
      chapters.sort((a, b) => orderTime(a.path) - orderTime(b.path));
    }
    for (const [index, chapter] of chapters.entries()) {
      chapter.chapterNumber = index + 1;
      chapter.releaseTime =
        (exactDates ? releaseMap.get(chapter.path) : undefined) ??
        dateFallbackFromPath(chapter.path);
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
