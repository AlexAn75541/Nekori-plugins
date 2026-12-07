import { fetchApi } from '@libs/fetch';
import { NovelStatus } from '@libs/novelStatus';
import { NekoriBasePlugin } from '@nekori/plugin';
import { load as parseHTML } from 'cheerio';

import { Plugin } from '@/types/plugin';

const SITE = 'https://wntranslationsforfun.blogspot.com/';
const PAGE_SIZE = 25;

type BloggerEntry = {
  title?: { $t?: string };
  content?: { $t?: string };
  summary?: { $t?: string };
  link?: { rel?: string; href?: string }[];
};

type BloggerFeedResponse = {
  feed?: {
    entry?: BloggerEntry[];
  };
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

class WNTranslationsForFunPlugin extends NekoriBasePlugin {
  id = 'wntranslationsforfun';
  name = 'WN Translations For Fun';
  icon = 'icon.png';
  site = SITE;
  version = '1.0.0';

  private async fetchPagesFeed(
    startIndex: number,
    maxResults: number,
  ): Promise<BloggerEntry[]> {
    const params = new URLSearchParams({
      alt: 'json',
      'max-results': String(maxResults),
      'start-index': String(startIndex),
    });
    const res = await fetchApi(
      `${SITE}feeds/pages/default?${params.toString()}`,
    );
    if (!res.ok) {
      throw new Error(
        `WN Translations For Fun feed returned HTTP ${res.status}`,
      );
    }
    const data = (await res.json()) as BloggerFeedResponse;
    return data.feed?.entry ?? [];
  }

  private mapFeedEntries(entries: BloggerEntry[]): Plugin.NovelItem[] {
    const novels: Plugin.NovelItem[] = [];
    for (const entry of entries) {
      const title = (entry.title?.$t ?? '').trim();
      const altLink = entry.link?.find(l => l.rel === 'alternate')?.href;
      if (!title || !altLink) continue;

      const path = toRelativePath(altLink);
      const bodyHtml = entry.content?.$t ?? entry.summary?.$t ?? '';
      const cover = extractFirstCover(bodyHtml);

      novels.push({
        name: title,
        path,
        ...(cover ? { cover } : {}),
      });
    }
    return novels;
  }

  async popularNovels(pageNo: number): Promise<Plugin.NovelItem[]> {
    const startIndex = (pageNo - 1) * PAGE_SIZE + 1;
    const entries = await this.fetchPagesFeed(startIndex, PAGE_SIZE);
    return this.mapFeedEntries(entries);
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const query = searchTerm.trim().toLowerCase();
    if (!query) return [];

    // Blogger's pages feed ignores `q=`, so fetch pages and filter locally.
    const allEntries = await this.fetchPagesFeed(1, 150);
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
    const res = await fetchApi(`${SITE}${cleanPath}`);
    if (!res.ok) {
      throw new Error(`Failed to load novel page: HTTP ${res.status}`);
    }
    const html = await res.text();
    const $ = parseHTML(html);

    const title =
      $('h1.post-title, h3.post-title, .post-title').first().text().trim() ||
      $('meta[property="og:title"]').attr('content')?.trim() ||
      $('title')
        .text()
        .replace(/\s*[-|]\s*JP Translations for fun.*$/i, '')
        .trim();

    const body = $('#reader-content, .post-body, .entry-content').first();
    const cover = extractFirstCover(body.html() ?? '');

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
        if (p.find('a[href]').length > 0 && isChapterPostUrl(p.find('a').attr('href') ?? '')) {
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

    content
      .find(
        'script, style, noscript, iframe, ins, .adsbygoogle, .post-footer, .share-buttons, .sharedaddy, .meta-actions, a[name="more"]',
      )
      .remove();

    return {
      state: 'ready',
      type: 'novel',
      html: content.html() ?? '',
    };
  }
}

export default new WNTranslationsForFunPlugin();
