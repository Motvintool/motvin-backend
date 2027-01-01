import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { LoaderService } from "./loader.service";
import { CacheService } from "./cache.service";
import { LRUCache } from 'lru-cache';
const MiniSearch = require('minisearch');

// The order the style chips appear in, used to group search results the same
// way. Anything unrecognised sorts last rather than jumping to the front.
const STYLE_ORDER = ['outline', 'solid', 'duotone', 'thin', '3d'];

function styleRank(style?: string): number {
  const i = STYLE_ORDER.indexOf(String(style || '').toLowerCase());
  return i === -1 ? STYLE_ORDER.length : i;
}

// Thin holds true hairlines and heavier light weights side by side (Phosphor
// ships both under the same names). Hairlines are listed first so the grid
// reads evenly. lineWeight comes from scripts/reclassify-icon-styles.js:
// hairline sets measure 0.01-0.24, light weights 0.45+.
const HAIRLINE_MAX_WEIGHT = 0.33;

function weightBand(result: any): number {
  if (result.style !== 'thin') return 0;
  const weight = typeof result.lineWeight === 'number' ? result.lineWeight : 1;
  return weight <= HAIRLINE_MAX_WEIGHT ? 0 : 1;
}

interface Icon {
  id: string;
  name: string;
  category: string;
  tags: string[];
  style: string;
  viewBox: string;
  svg: string;
  body?: string;
}

interface IconOptions {
  limit?: number;
  offset?: number;
  category?: string;
  style?: string;
  search?: string;
}

interface SearchOptions {
  collection?: string[];
  category?: string;
  style?: string;
  license?: string;
  ids?: string[];
  /** Order over the whole result set: name-asc, name-desc or trending; anything else keeps the curated order. */
  sort?: string;
  limit?: number;
  offset?: number;
}

interface SVGOptions {
  color?: string;
  size?: number;
  stroke?: number;
}

@Injectable()
export class IconsService implements OnModuleInit {
  private readonly logger = new Logger(IconsService.name);
  private searchCache = new LRUCache({ max: 500, ttl: 1000 * 60 * 5 }); // 5 minutes cache
  private miniSearch: any;
  private allIconsMetadata: any[] = [];
  private searchIndexReady = false;

  constructor(
    private readonly loaderService: LoaderService,
    private readonly cacheService: CacheService,
  ) {}

  async onModuleInit() {
    this.logger.log('Initializing MiniSearch index in the background...');
    this.miniSearch = new MiniSearch({
      idField: 'uid',
      fields: ['name', 'tags'],
      storeFields: ['id', 'name', 'collection', 'collectionName', 'category', 'style', 'viewBox', 'license', 'isEditableStroke', 'lineWeight', 'imageUrl', 'source', 'sourceName', 'author', 'licenseUrl']
    });
    
    // We don't await this so the server starts immediately. The search will wait or fallback until ready.
    this.buildSearchIndex().catch(err => this.logger.error('Failed to build search index', err));
  }

  private async buildSearchIndex() {
    const collectionsData = await this.loaderService.getCollectionsList();
    let totalIndexed = 0;
    
    for (const c of collectionsData.collections) {
      const collectionId = c.id;
      const icons = await this.loaderService.getCollection(collectionId);
      if (!icons) continue;

      const metadata = await this.loaderService.getMetadata(collectionId);
      const collectionLicense = await this.loaderService.getCollectionLicense(collectionId);

      const docs = icons.map(icon => {
        const { svg, body, tags, ...rest } = icon as any;
        const rawSvg = svg || body || '';
        // Prefer the flag the reclassify pass persisted. The fallback looks for
        // stroked geometry rather than a literal stroke-width attribute: plenty
        // of stroked icons omit it and inherit the width the renderer injects,
        // and they are still stroke-adjustable.
        const isEditableStroke =
          typeof (icon as any).isEditableStroke === 'boolean'
            ? (icon as any).isEditableStroke
            : /stroke\s*=\s*"(?!none)/i.test(rawSvg);
        const doc = {
          ...rest,
          uid: `${collectionId}_${icon.id}`,
          tags: (tags || []).join(' '),
          collection: collectionId,
          collectionName: metadata?.name || collectionId,
          license: collectionLicense,
          isEditableStroke,
        };
        this.allIconsMetadata.push(doc);
        return doc;
      });

      this.miniSearch.addAll(docs);
      totalIndexed += docs.length;
    }
    this.searchIndexReady = true;
    this.logger.log(`MiniSearch index built successfully. Indexed ${totalIndexed} icons.`);
  }

  async getAllCollections() {
    return this.loaderService.getCollectionsList();
  }

  async getCollectionMetadata(collectionId: string) {
    return this.loaderService.getMetadata(collectionId);
  }

  async getIcons(collectionId: string, options: IconOptions) {
    const icons = await this.loaderService.getCollection(collectionId);

    if (!icons) {
      return null;
    }

    // Filter icons
    let filtered = icons;

    if (options.category) {
      filtered = filtered.filter(
        (icon) =>
          icon.category.toLowerCase() === options.category.toLowerCase(),
      );
    }

    if (options.style) {
      filtered = filtered.filter(
        (icon) => icon.style.toLowerCase() === options.style.toLowerCase(),
      );
    }

    if (options.search) {
      const searchLower = options.search.toLowerCase();
      filtered = filtered.filter(
        (icon) =>
          icon.name.toLowerCase().includes(searchLower) ||
          (icon.tags || []).some((tag) =>
            tag.toLowerCase().includes(searchLower),
          ),
      );
    }

    // Pagination
    const offset = options.offset || 0;
    const limit = options.limit || 50;
    const paginated = filtered.slice(offset, offset + limit);

    // Remove SVG content from list (too large)
    const withoutSVG = paginated.map(({ svg, ...rest }) => rest);

    return {
      collection: collectionId,
      total: filtered.length,
      returned: withoutSVG.length,
      icons: withoutSVG,
      pagination: {
        limit,
        offset,
        hasMore: offset + limit < filtered.length,
      },
    };
  }

  async generateSVG(
    collectionId: string,
    iconName: string,
    options: SVGOptions = {},
  ): Promise<string | null> {
    // Check cache first
    const cacheKey = `${collectionId}:${iconName}`;
    const cached = this.cacheService.getIcon(cacheKey);

    let icon: Icon;

    if (cached) {
      icon = cached;
    } else {
      // Load from collection
      const icons = await this.loaderService.getCollection(collectionId);
      if (!icons) return null;

      icon = icons.find((i) => i.name === iconName);
      if (!icon) return null;

      // Cache the icon
      this.cacheService.setIcon(cacheKey, icon);
    }

    // Generate SVG with options
    const color = options.color
      ? `#${options.color.replace("#", "")}`
      : "currentColor";
    const size = options.size || 24;
    const stroke = options.stroke || 2;

    // Replace color and stroke in SVG
    const rawSvg = icon.svg || icon.body || "";
    let svg = rawSvg
      .replace(/currentColor/g, color)
      .replace(/stroke-width="[^"]*"/g, `stroke-width="${stroke}"`);

    // Wrap in SVG element
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${icon.viewBox}">${svg}</svg>`;
  }

  async searchIcons(query: string, options: SearchOptions) {
    if (!this.searchIndexReady) {
      this.logger.warn('Search index is still building. Search might be temporarily unavailable.');
      return { query, total: 0, returned: 0, results: [] };
    }

    const cacheKey = JSON.stringify({ query, options });
    const cachedResult = this.searchCache.get(cacheKey);
    if (cachedResult) {
      return cachedResult;
    }

    const isEmptyQuery = !query || query.trim() === "";

    // Build filter helpers
    const collectionsToSearch = options.collection && options.collection.length > 0 ? options.collection : null;
    const categoryFilter = options.category ? options.category.split(",") : null;
    const styleFilter = options.style ? options.style.split(",") : null;
    const licenseFilter = options.license ? options.license.split(",") : null;
    const idsFilter = options.ids && options.ids.length > 0 ? options.ids : null;

    const filterFn = (result: any) => {
      if (collectionsToSearch && !collectionsToSearch.includes(result.collection)) return false;
      if (categoryFilter && !categoryFilter.includes(result.category)) return false;
      if (styleFilter && !styleFilter.includes(result.style)) return false;
      
      // Filter out non-editable strokes when Outline style is requested
      const hasOutlineFilter = styleFilter && styleFilter.some((s: string) => s.toLowerCase() === 'outline');
      if (hasOutlineFilter && result.style && result.style.toLowerCase() === 'outline' && !result.isEditableStroke) {
        return false;
      }
      
      if (licenseFilter && !licenseFilter.includes(result.license)) return false;
      if (idsFilter && !idsFilter.includes(result.id)) return false;
      return true;
    };

    let results: any[] = [];
    
    if (isEmptyQuery) {
      // Just filter the full metadata array
      const hasFilters = collectionsToSearch || categoryFilter || styleFilter || licenseFilter || idsFilter;
      results = hasFilters ? this.allIconsMetadata.filter(filterFn) : this.allIconsMetadata;
      results = results.map(r => ({ ...r, relevance: 0.5 }));

      // Browsing Thin: hairlines first, then the heavier light weights. The
      // sort is stable, so each band keeps the curated collection order.
      if (styleFilter && styleFilter.length === 1 && styleFilter[0] === 'thin') {
        results.sort((a, b) => weightBand(a) - weightBand(b));
      }
    } else {
      // Use MiniSearch
      const searchResults = this.miniSearch.search(query, {
        prefix: true, // allows matching partial words like 'hom'
        combineWith: 'AND',
        filter: filterFn,
      });
      results = searchResults.map(r => ({ ...r, relevance: r.score }));

      // Group search hits by style instead of interleaving them, so "edit"
      // returns every Outline match, then Solid, and so on. Relevance still
      // orders icons within a style, and the sort is stable so equally scored
      // hits keep MiniSearch's order.
      //
      // Deliberately not applied to the empty query: browsing with no search
      // renders collections in their curated order (Phosphor first), and
      // regrouping that by style would change the default view.
      // Within Thin, every hairline hit comes before the heavier light
      // weights, matching the browse order; relevance orders each group.
      results.sort(
        (a, b) =>
          styleRank(a.style) - styleRank(b.style) ||
          weightBand(a) - weightBand(b) ||
          b.relevance - a.relevance,
      );
    }

    // The sort menu's orders, over every hit rather than the page the client got (name within each weight band, so
    // hairlines stay ahead of heavier light weights, as the client's own re-sort keeps them).
    if (options.sort === 'name-asc' || options.sort === 'name-desc') {
      const dir = options.sort === 'name-asc' ? 1 : -1;
      results.sort((a, b) => weightBand(a) - weightBand(b) || dir * String(a.name).localeCompare(String(b.name)));
    } else if (options.sort === 'trending') {
      // The client's deterministic shuffle, keyed on the id, so the pages agree with each other.
      const seed = (x: any) => Math.sin(String(x.id).length) * (1000 - (x.position ?? 0));
      results = results.map((r, i) => ({ ...r, position: i }));
      results.sort((a, b) => weightBand(a) - weightBand(b) || seed(b) - seed(a));
      results = results.map(({ position: _p, ...r }) => r);
    }

    // Pagination
    const requestedOffset = Number(options.offset) || 0;
    const requestedLimit = Number(options.limit) || 50;
    const paginated = results.slice(requestedOffset, requestedOffset + requestedLimit);

    // Fetch full SVG payloads only for the paginated items
    for (const item of paginated) {
      // Lets the client keep hairlines ahead when it re-sorts a page by name.
      item.weightBand = weightBand(item);
      const colIcons = await this.loaderService.getCollection(item.collection);
      if (colIcons) {
        const fullIcon = colIcons.find((i: any) => i.id === item.id);
        if (fullIcon) {
          item.svg = fullIcon.svg || fullIcon.body || "";
          item.tags = fullIcon.tags || []; // restore tags array
        }
      }
    }

    const finalResult = {
      query,
      total: results.length,
      returned: paginated.length,
      results: paginated,
    };
    
    this.searchCache.set(cacheKey, finalResult);
    return finalResult;
  }

  async getStats() {
    const cacheKey = "stats:global";
    const cached = this.cacheService.getCollection(cacheKey);

    if (cached) {
      this.logger.debug("Cache HIT for stats");
      return cached;
    }

    this.logger.debug("Cache MISS for stats - calculating");
    const stats = await this.loaderService.calculateStats();

    // Cache with 1 hour TTL (stats don't change often)
    this.cacheService.setCollection(cacheKey, stats);

    return stats;
  }
}
