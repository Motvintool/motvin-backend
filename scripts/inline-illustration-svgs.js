#!/usr/bin/env node
/**
 * Stores link-only illustrations' artwork inline, like Open Doodles and Fluent Emoji.
 *
 * Bioicons and Flowbite entries were imported with only an `imageUrl` (the SVG file on GitHub) and no `svg`, so every
 * client had to fetch the file itself: the website showed them as <img> and fetched them before copying, and the Figma
 * plugin drew them blank until it learnt to fetch them too. For every collection under data/illustrations/, this
 * fetches each such file once and writes its body as `svg` and its own `viewBox` into that collection's icons.json,
 * then clears `imageUrl`, so the API serves them like everything else.
 *
 * Editor leftovers are dropped on the way in: Inkscape/Sodipodi tags and attributes (and -inkscape-* style
 * properties), <metadata>, <title>, scripts and event handlers. Files over MAX_BYTES (none by default) keep their
 * `imageUrl` and no `svg`. Safe to run again: entries that already have `svg` are skipped.
 *
 * Usage: node scripts/inline-illustration-svgs.js   (then restart the backend so it reloads data/)
 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.join(__dirname, '..', 'data', 'illustrations');
const CONCURRENCY = 8;
/**
 * Files bigger than this keep their link instead. No limit: every Bioicons file is stored inline, even the few that
 * are several MB (photos embedded as base64), so no client has to fetch from GitHub. Set a number of bytes here to
 * keep very large files as a link.
 */
const MAX_BYTES = Infinity;

function fetchText(url, redirects = 3) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'User-Agent': 'motvin-data-import' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
          res.resume();
          return resolve(fetchText(new URL(res.headers.location, url).toString(), redirects - 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve(body));
      })
      .on('error', reject);
  });
}

/** The file's body (inside its outer <svg>) and viewBox, cleaned of editor leftovers. */
function inlineParts(file) {
  const start = file.search(/<svg[\s>]/i);
  const end = file.lastIndexOf('</svg>');
  if (start === -1 || end === -1) return null;
  const tagEnd = file.indexOf('>', start);
  const tag = file.slice(start, tagEnd + 1);
  const attr = (name) => tag.match(new RegExp(`\\s${name}=["']([^"']+)["']`, 'i'))?.[1];
  const number = (value) => parseFloat(String(value ?? '').replace(/[a-z%]+$/i, ''));
  const viewBox = attr('viewBox') || `0 0 ${number(attr('width')) || 64} ${number(attr('height')) || 64}`;
  const svg = file
    .slice(tagEnd + 1, end)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(metadata|title|script|foreignObject)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(\w+):(\w+)\b[^>]*\/>/g, '')
    .replace(/<(\w+):(\w+)\b[^>]*>[\s\S]*?<\/\1:\2>/g, '')
    .replace(/\sxlink:href=/g, ' href=')
    .replace(/\s(?:inkscape|sodipodi|xml|xmlns)(?::[\w-]+)?=("[^"]*"|'[^']*')/g, '')
    .replace(/\son\w+=("[^"]*"|'[^']*')/gi, '')
    .replace(/-inkscape-[\w-]+:[^;"']*;?/g, '')
    .replace(/\n\s*\n/g, '\n')
    .trim();
  return svg ? { svg, viewBox: viewBox.trim().replace(/\s+/g, ' ') } : null;
}

async function inlineCollection(file) {
  const items = JSON.parse(fs.readFileSync(file, 'utf8'));
  const todo = items.filter((item) => !item.svg && item.imageUrl);
  const name = path.basename(path.dirname(file));
  console.log(`${name}: ${items.length} entries, ${todo.length} to inline`);
  if (!todo.length) return 0;
  const failed = [];
  const tooBig = [];
  let done = 0;
  const work = async () => {
    for (let item = todo.shift(); item; item = todo.shift()) {
      try {
        const parts = inlineParts(await fetchText(item.imageUrl));
        if (!parts) throw new Error('no <svg> in file');
        if (Buffer.byteLength(parts.svg) > MAX_BYTES) {
          tooBig.push(`${item.name} (${Math.round(Buffer.byteLength(parts.svg) / 1024)} KB)`);
          continue;
        }
        item.svg = parts.svg;
        item.viewBox = parts.viewBox;
        item.imageUrl = null;
        done += 1;
      } catch (error) {
        failed.push(`${item.id}: ${error.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, work));
  fs.writeFileSync(file, `${JSON.stringify(items, null, 2)}\n`);
  console.log(`  inlined ${done}, kept as a link (over MAX_BYTES) ${tooBig.length}, failed ${failed.length}`);
  for (const line of tooBig) console.log(`  link: ${line}`);
  for (const line of failed) console.log(`  ${line}`);
  return failed.length;
}

async function main() {
  let failed = 0;
  for (const dir of fs.readdirSync(ROOT).sort()) {
    const file = path.join(ROOT, dir, 'icons.json');
    if (fs.existsSync(file)) failed += await inlineCollection(file);
  }
  if (failed) process.exitCode = 1;
}

main();
