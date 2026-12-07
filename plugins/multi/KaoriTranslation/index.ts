import { fetchApi } from '@libs/fetch';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';
import { NekoriBasePlugin } from '@nekori/plugin';
import { load as parseHTML } from 'cheerio';

import { Plugin } from '@/types/plugin';

const SITE = 'https://kaoritranslation.blogspot.com/';
const PAGE_SIZE = 25;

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
  return /^https?:\/\/kaoritranslation\.blogspot\.com\/20\d{2}\/\d{2}\//i.test(
    href,
  );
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

function isEnglishNovel(title: string): boolean {
  return /\[eng\]|english/i.test(title);
}

function isExcludedPage(title: string, path: string): boolean {
  if (!title.trim()) return true;
  if (/^\[manga\]/i.test(title.trim())) return true;
  if (EXCLUDED_PAGE_SLUGS.has(path.toLowerCase())) return true;
  return false;
}

class KaoriTranslationPlugin extends NekoriBasePlugin {
  id = 'kaoritranslation';
  name = 'Kaori Translation';
  icon = 'icon.png';
  site = SITE;
  version = '1.0.0';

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
      throw new Error(`Kaori Translation feed returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as BloggerFeedResponse;
    return data.feed?.entry ?? [];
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

  async popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const langFilter = options?.filters?.language?.value ?? 'all';
    const startIndex = (pageNo - 1) * PAGE_SIZE + 1;
    const entries = await this.fetchPagesFeed(startIndex, PAGE_SIZE);
    return this.mapFeedEntries(entries, langFilter);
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

    const rawTitle =
      $('h3.post-title, h1.post-title, .post-title').first().text().trim() ||
      $('meta[property="og:title"]').attr('content')?.trim() ||
      $('title').text().trim();
    const title = rawTitle.replace(/\s*[-|]\s*Kaori TL.*$/i, '').trim();

    const body = $('.post-body, .entry-content').first();
    const cover = extractFirstCover(body.html() ?? '');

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
          if (pEl.find('a').length > 0 && isChapterPostUrl(pEl.find('a').attr('href') ?? '')) {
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

    content
      .find(
        'script, style, noscript, iframe, ins, .adsbygoogle, .post-footer, .share-buttons, .sharedaddy, a[name="more"]',
      )
      .remove();

    return {
      state: 'ready',
      type: 'novel',
      html: content.html() ?? '',
    };
  }
}

export default new KaoriTranslationPlugin();
