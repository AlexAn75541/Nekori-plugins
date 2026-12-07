import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['plugins/english/WNTranslationsForFun/index.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  packages: 'external',
  external: ['@libs/*'],
  alias: { '@nekori/plugin': './src/nekori/plugin.ts' },
});
const require = createRequire(import.meta.url);
const site = 'https://wntranslationsforfun.blogspot.com/';
const postPath = id => `2026/01/${id}.html`;
const post = (title, id, day, origin = site) => ({
  title: { $t: title },
  link: [{ rel: 'alternate', href: origin + postPath(id) }],
  published: { $t: `2026-01-0${day}T00:00:00Z` },
});
const feed = (entry, total = entry.length, category) => ({
  feed: { entry, 'openSearch$totalResults': { $t: String(total) }, category },
});

async function parse({
  title,
  html,
  useFeedApi = true,
  fetchReleaseDates = true,
  responses,
  thumbnail,
  list = false,
}) {
  const module = { exports: {} };
  const requests = [];
  const fetchApi = async value => {
    const url = new URL(value);
    assert.equal(url.origin + '/', site);
    const path = url.pathname.slice(1);
    const start = url.searchParams.get('start-index');
    const key = url.searchParams.has('q')
      ? 'search'
      : start
        ? `${decodeURIComponent(path)}:${start}`
        : path;
    requests.push(key);
    if (path === 'feeds/pages/default') {
      return Response.json(
        feed([
          {
            title: { $t: title },
            content: { $t: html },
            link: [{ rel: 'alternate', href: `${site}p/series.html` }],
            media$thumbnail: { url: thumbnail },
          },
        ]),
      );
    }
    if (path === 'p/series.html') {
      return new Response(
        `<h1 class="post-title">${title}</h1><div id="reader-content">${html}</div>`,
      );
    }
    return responses[key]
      ? Response.json(responses[key])
      : new Response(null, { status: 404 });
  };
  Function(
    'require',
    'module',
    'exports',
    outputFiles[0].text,
  )(
    name => {
      if (name === '@libs/fetch') return { fetchApi };
      if (name === '@libs/storage')
        return {
          storage: { get: key => ({ useFeedApi, fetchReleaseDates })[key] },
        };
      if (name === '@libs/novelStatus')
        return { NovelStatus: { Ongoing: 'Ongoing' } };
      return require(name);
    },
    module,
    module.exports,
  );
  const plugin = module.exports.default;
  if (list) {
    const [popular, search] = await Promise.all([
      plugin.popularNovels(1),
      plugin.searchNovels(title, 1),
    ]);
    return { popular, search, requests };
  }
  const { chapters, cover } = await plugin.parseNovel('p/series.html');
  return { chapters, cover, requests };
}

const categories = 'feeds/posts/summary';
const assassin = `${categories}/-/Assassin pride`;
const prologue = post('Assassins Pride Volume 1 Prologue', 'prologue', 1);
const later = post('Assassin Pride Volume 1 Chapter 2', 'ch2', 2);
const { chapters, requests } = await parse({
  title: 'Assassin Pride',
  html: '<p>Synopsis</p>',
  responses: {
    [categories]: feed([], 0, [{ term: 'Assassin pride' }]),
    [`${assassin}:1`]: feed([later], 4),
    [`${assassin}:2`]: feed(
      [prologue, later, post('Some Other Novel Chapter 8', 'other', 3)],
      4,
    ),
  },
});
assert.deepEqual(requests, [
  'feeds/pages/default',
  categories,
  `${assassin}:1`,
  `${assassin}:2`,
]);
assert.deepEqual(
  chapters.map(ch => [ch.path, ch.chapterNumber, ch.releaseTime]),
  [
    [postPath('prologue'), 1, prologue.published.$t],
    [postPath('ch2'), 2, later.published.$t],
  ],
);

const link = (name, id) => `<a href="${site}${postPath(id)}">${name}</a>`;
const sparse = await parse({
  title: 'Example Tale: A Subtitle (WN)',
  html: link('Chapter 1', 'one'),
  useFeedApi: false,
  fetchReleaseDates: false,
  responses: {
    [categories]: feed([], 0, [{ term: '[WN] Example Tale' }]),
    [`${categories}/-/[WN] Example Tale:1`]: feed([
      post('Example Tale: A Subtitle Chapter 2', 'two', 2),
      post('Example Tale: A Subtitle Chapter 1', 'one', 1),
    ]),
  },
});
assert.deepEqual(
  sparse.chapters.map(ch => [ch.path, ch.releaseTime]),
  [
    [postPath('one'), '2026-01-01'],
    [postPath('two'), '2026-01-01'],
  ],
);

const search = await parse({
  title: 'The Long Example Title',
  html: '',
  responses: {
    search: feed([
      post('The Long Example Title v1c1', 'search', 1),
      post('The Long Example Title v1c2', 'foreign', 2, 'https://example.com/'),
      post('A Different Example v1c1', 'wrong', 3),
    ]),
  },
});
assert.deepEqual(
  search.chapters.map(ch => ch.path),
  [postPath('search')],
);

const staticToc = await parse({
  title: 'Complete TOC',
  html: link('First', 'first') + link('Second', 'second'),
  fetchReleaseDates: false,
  responses: {},
});
assert.deepEqual(staticToc.requests, ['feeds/pages/default']);
assert.deepEqual(
  staticToc.chapters.map(ch => ch.name),
  ['First', 'Second'],
);

const explicit = await parse({
  title: 'Example Tale',
  html: `<div data-series-label="Alias"></div>${link('Second', 'second')}${link('First', 'first')}`,
  responses: {
    [`${categories}/-/Alias:1`]: feed(
      [post('Example Tale Chapter 3', 'third', 3)],
      2,
    ),
  },
});
assert.deepEqual(explicit.requests, [
  'feeds/pages/default',
  `${categories}/-/Alias:1`,
  `${categories}/-/Alias:2`,
]);
assert.deepEqual(
  explicit.chapters.map(ch => ch.path),
  ['second', 'first', 'third'].map(postPath),
);
const cdn = 'https://blogger.googleusercontent.com';
for (const [thumbnail, html, cover] of [
  [`${cdn}/img/a/id=s72-c`, '<p>Synopsis</p>', `${cdn}/img/a/id=s1600`],
  [
    `${cdn}/img/b/id/s72-w434-h640-c/cover.jpg`,
    `<a href="${cdn}/img/b/id/s1200/cover.jpg"><img src="${cdn}/img/b/id/w434-h640/cover.jpg"></a>`,
    `${cdn}/img/b/id/s1600/cover.jpg`,
  ],
  [
    undefined,
    '<img src="/transparent.gif" data-src="//example.com/s72/cover.jpg?w=721">',
    'https://example.com/s72/cover.jpg?w=721',
  ],
  [
    `${cdn}/img/a/different=s72-c`,
    '<img src="../covers/actual.jpg">',
    `${site}covers/actual.jpg`,
  ],
  [
    undefined,
    '<img src="data:image/gif;base64,R0lGODlh"><p>No cover</p>',
    undefined,
  ],
]) {
  const fixture = {
    title: 'Cover Fixture',
    html: html + link('First', 'first') + link('Second', 'second'),
    thumbnail,
    fetchReleaseDates: false,
    responses: {},
  };
  assert.equal((await parse(fixture)).cover, cover);
  if (!thumbnail || html.includes('<img')) {
    assert.equal((await parse({ ...fixture, useFeedApi: false })).cover, cover);
  }
  const { popular, search, requests } = await parse({ ...fixture, list: true });
  assert.equal(popular[0]?.name, fixture.title);
  assert.equal(popular[0]?.cover, cover?.replace(/([/=])s1600\b/, '$1s800'));
  assert.deepEqual(search, popular);
  assert.deepEqual(requests, ['feeds/pages/default']);
}

console.log('WN Translations chapter-list and cover regressions passed.');
