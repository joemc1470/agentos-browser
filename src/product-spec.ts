/**
 * Product Spec Scraper — extract structured product data from vendor pages.
 *
 * Given a vendor product URL, pulls out: name, SKU, price, dimensions,
 * materials, specs, images, and description. Designed for flooring industry
 * vendors (hardwood, LVP, tile, carpet) but works on any e-commerce product
 * page that uses standard schema.org or OpenGraph markup.
 *
 * Strategy:
 *   1. JSON-LD schema.org Product (most structured, most reliable)
 *   2. OpenGraph product metadata
 *   3. Microdata/RDFa product markup
 *   4. Heuristic extraction from DOM (last resort)
 */

import * as cheerio from 'cheerio';
import type { PageResult } from './types.js';
import { fetchPage } from './fetcher.js';

export interface ProductSpec {
  url: string;
  source: 'json-ld' | 'opengraph' | 'microdata' | 'heuristic';
  name: string;
  sku?: string;
  brand?: string;
  price?: number;
  currency?: string;
  priceUnit?: string; // "/sf", "/box", "/ea"
  description?: string;
  category?: string;
  images: string[];
  specs: Record<string, string>; // dimensions, material, color, etc.
  availability?: string;
  confidence: number; // 0.0 - 1.0
}

// ── JSON-LD extractor (most reliable) ────────────────────────────────────────

interface JsonLdProduct {
  '@type'?: string | string[];
  name?: string;
  description?: string;
  sku?: string;
  mpn?: string;
  image?: string | string[] | { url?: string }[];
  brand?: string | { name?: string };
  category?: string;
  offers?: {
    '@type'?: string;
    price?: number | string;
    priceCurrency?: string;
    priceSpecification?: {
      unitCode?: string;
      price?: number | string;
    };
    availability?: string;
  };
  additionalProperty?: Array<{ name?: string; value?: string | number }>;
  [key: string]: unknown;
}

function findJsonLdProducts(html: string): JsonLdProduct[] {
  const $ = cheerio.load(html);
  const products: JsonLdProduct[] = [];

  $('script[type="application/ld+json"]').each((_i, el) => {
    const raw = $(el).html();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        // Flatten @graph if present
        const candidates = Array.isArray(item['@graph']) ? item['@graph'] : [item];
        for (const c of candidates) {
          const types = Array.isArray(c['@type']) ? c['@type'] : [c['@type']];
          if (types.some((t: string) => t && t.toLowerCase() === 'product')) {
            products.push(c);
          }
        }
      }
    } catch {
      // malformed JSON-LD, skip
    }
  });

  return products;
}

function extractFromJsonLd(product: JsonLdProduct, url: string): ProductSpec {
  const name = product.name ?? '';

  // Brand can be string or object
  let brand: string | undefined;
  if (typeof product.brand === 'string') brand = product.brand;
  else if (product.brand && typeof product.brand === 'object') brand = product.brand.name;

  // Images can be string, string[], or object[]
  const images: string[] = [];
  if (typeof product.image === 'string') images.push(product.image);
  else if (Array.isArray(product.image)) {
    for (const img of product.image) {
      if (typeof img === 'string') images.push(img);
      else if (img && typeof img === 'object' && img.url) images.push(img.url);
    }
  }

  // Price from offers
  let price: number | undefined;
  let currency: string | undefined;
  let availability: string | undefined;
  if (product.offers) {
    const offer = product.offers;
    const rawPrice = offer.price ?? offer.priceSpecification?.price;
    if (rawPrice !== undefined) {
      price = typeof rawPrice === 'number' ? rawPrice : parseFloat(String(rawPrice));
      if (Number.isNaN(price)) price = undefined;
    }
    currency = offer.priceCurrency;
    availability = offer.availability?.replace('http://schema.org/', '').replace('https://schema.org/', '');
  }

  // Specs from additionalProperty
  const specs: Record<string, string> = {};
  if (Array.isArray(product.additionalProperty)) {
    for (const prop of product.additionalProperty) {
      if (prop.name && prop.value !== undefined) {
        specs[prop.name] = String(prop.value);
      }
    }
  }

  return {
    url,
    source: 'json-ld',
    name,
    sku: product.sku ?? product.mpn,
    brand,
    price,
    currency,
    description: product.description,
    category: product.category,
    images,
    specs,
    availability,
    confidence: 0.95,
  };
}

// ── OpenGraph extractor ──────────────────────────────────────────────────────

function extractFromOpenGraph(html: string, url: string): ProductSpec | null {
  const $ = cheerio.load(html);
  const meta = (prop: string) => $(`meta[property="${prop}"]`).attr('content');

  const name = meta('og:title') ?? meta('product:name') ?? '';
  if (!name) return null;

  const description = meta('og:description') ?? meta('product:description');
  const image = meta('og:image');
  const brand = meta('product:brand') ?? meta('og:brand');

  const priceAmount = meta('product:price:amount') ?? meta('og:price:amount');
  const price = priceAmount ? parseFloat(priceAmount) : undefined;
  const currency = meta('product:price:currency') ?? meta('og:price:currency');

  const availability = meta('product:availability') ?? meta('og:availability');

  return {
    url,
    source: 'opengraph',
    name,
    brand,
    price: Number.isNaN(price) ? undefined : price,
    currency,
    description,
    images: image ? [image] : [],
    specs: {},
    availability,
    confidence: 0.7,
  };
}

// ── Heuristic DOM extractor (last resort) ────────────────────────────────────

function extractHeuristic(html: string, url: string): ProductSpec {
  const $ = cheerio.load(html);

  // Try title-like selectors
  const titleSelectors = [
    'h1.product-title',
    'h1.product-name',
    'h1[itemprop="name"]',
    '.product-title',
    '.product-name',
    'h1',
  ];
  let name = '';
  for (const sel of titleSelectors) {
    const t = $(sel).first().text().trim();
    if (t) { name = t; break; }
  }

  // Try price-like selectors
  const priceSelectors = [
    '[itemprop="price"]',
    '.product-price',
    '.price',
    '[class*="price"]',
  ];
  let price: number | undefined;
  let currency: string | undefined;
  for (const sel of priceSelectors) {
    const text = $(sel).first().text().trim();
    if (text) {
      const match = text.match(/([$£€])?\s*([\d,]+\.?\d*)/);
      if (match) {
        const symbol = match[1];
        const num = parseFloat(match[2].replace(/,/g, ''));
        if (!Number.isNaN(num)) {
          price = num;
          currency = symbol === '$' ? 'USD' : symbol === '£' ? 'GBP' : symbol === '€' ? 'EUR' : undefined;
          break;
        }
      }
    }
  }

  // Try description
  const description =
    $('[itemprop="description"]').first().text().trim() ||
    $('.product-description').first().text().trim() ||
    $('meta[name="description"]').attr('content') ||
    undefined;

  // Images
  const images: string[] = [];
  $('img[itemprop="image"], .product-image img, .product-gallery img').each((_i, el) => {
    const src = $(el).attr('src') ?? $(el).attr('data-src');
    if (src) images.push(src);
  });

  // Specs from definition lists / spec tables
  const specs: Record<string, string> = {};
  $('dl dt').each((_i, dt) => {
    const key = $(dt).text().trim();
    const value = $(dt).next('dd').text().trim();
    if (key && value && key.length < 50) specs[key] = value;
  });
  $('table.specs tr, .product-specs tr').each((_i, row) => {
    const cells = $(row).find('td, th').map((_j, c) => $(c).text().trim()).get();
    if (cells.length === 2 && cells[0] && cells[1]) {
      specs[cells[0]] = cells[1];
    }
  });

  return {
    url,
    source: 'heuristic',
    name,
    price,
    currency,
    description: description ? description.slice(0, 500) : undefined,
    images: images.slice(0, 5),
    specs,
    confidence: 0.4,
  };
}

// ── Main entry point ─────────────────────────────────────────────────────────

/**
 * Extract structured product data from a vendor URL.
 * Tries JSON-LD → OpenGraph → heuristic in order.
 * Merges results from multiple sources to fill gaps.
 */
export async function extractProductSpec(url: string, opts: { debug?: boolean } = {}): Promise<ProductSpec> {
  const page = await fetchPage(url, { debug: opts.debug, query: 'product price specifications' });
  return extractFromPage(page);
}

/**
 * Extract from an already-fetched page (for tests or batch operations).
 */
export function extractFromPage(page: PageResult): ProductSpec {
  const html = page.html;
  const url = page.url;

  // 1. Try JSON-LD first (most reliable)
  const jsonLdProducts = findJsonLdProducts(html);
  if (jsonLdProducts.length > 0) {
    const primary = extractFromJsonLd(jsonLdProducts[0], url);
    // If we got a name and price, that's enough
    if (primary.name && primary.price !== undefined) {
      return primary;
    }
    // Otherwise try to fill gaps from OpenGraph
    const og = extractFromOpenGraph(html, url);
    if (og) {
      return mergeSpecs(primary, og);
    }
    return primary;
  }

  // 2. Try OpenGraph
  const og = extractFromOpenGraph(html, url);
  if (og && og.name && og.price !== undefined) {
    return og;
  }

  // 3. Heuristic fallback
  const heuristic = extractHeuristic(html, url);
  if (og) return mergeSpecs(og, heuristic);
  return heuristic;
}

function mergeSpecs(primary: ProductSpec, secondary: ProductSpec): ProductSpec {
  return {
    url: primary.url,
    source: primary.source,
    name: primary.name || secondary.name,
    sku: primary.sku ?? secondary.sku,
    brand: primary.brand ?? secondary.brand,
    price: primary.price ?? secondary.price,
    currency: primary.currency ?? secondary.currency,
    priceUnit: primary.priceUnit ?? secondary.priceUnit,
    description: primary.description ?? secondary.description,
    category: primary.category ?? secondary.category,
    images: [...new Set([...primary.images, ...secondary.images])],
    specs: { ...secondary.specs, ...primary.specs },
    availability: primary.availability ?? secondary.availability,
    confidence: Math.max(primary.confidence, secondary.confidence * 0.8),
  };
}
