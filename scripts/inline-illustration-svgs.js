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
 * `imageUrl` and no `svg`. Paths with `nan` coordinates are repaired (see repairNan). Safe to run again: entries that already have `svg` are skipped.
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
  return svg ? { svg: repairNan(svg), viewBox: viewBox.trim().replace(/\s+/g, ' ') } : null;
}

/**
 * Some source files (a few Flowbite and Bioicons exports) have paths with `nan` coordinates, e.g.
 * `L-nan -nan` or `C-nan -nan -nan -nan 402.7 135.4`. A browser stops drawing a path at the first bad number, so
 * the rest of that shape went missing (on motvin.com too, back when these were <img>). Repaired in place:
 * - a line to nan is dropped (it led nowhere);
 * - a curve whose control points are nan but whose end point is known is redrawn as a quarter arc between the two
 *   end points, bulging outward (these are the quarter circles of round shapes), or a straight line when the two
 *   points share an x or y.
 * Only absolute commands occur in the affected paths; anything else with nan left in it is dropped from the path.
 */
function repairNan(svg) {
  return svg.replace(/(\sd=")([^"]*)"/g, (match, lead, d) => (/nan/i.test(d) ? `${lead}${repairPath(d)}"` : match));
}

function repairPath(path) {
  // Marked first: the letters of "nan" would otherwise read as commands (the "a" as an arc).
  const d = path.replace(/-?nan/gi, '#');
  const commands = [...d.matchAll(/([MLHVCSQTAZ])([^MLHVCSQTAZ]*)/gi)].map(([, op, args]) => ({
    op,
    args: args.trim() ? args.trim().split(/[\s,]+|(?=-)(?<![eE])/).filter(Boolean) : [],
  }));
  // Each subpath's direction (clockwise or not, from its known points), so a rebuilt arc bulges outward.
  const subpaths = [];
  let points = [];
  let at = [0, 0];
  for (const command of commands) {
    const nums = command.args.map(Number);
    if (command.op === 'M') {
      if (points.length) subpaths.push(points);
      points = [];
    }
    if (/^[MLCSQTA]$/.test(command.op) && nums.length >= 2 && Number.isFinite(nums[nums.length - 2]) && Number.isFinite(nums[nums.length - 1])) {
      at = [nums[nums.length - 2], nums[nums.length - 1]];
    } else if (command.op === 'H' && Number.isFinite(nums[0])) at = [nums[0], at[1]];
    else if (command.op === 'V' && Number.isFinite(nums[0])) at = [at[0], nums[0]];
    points.push(at);
    command.subpath = subpaths.length;
  }
  subpaths.push(points);
  const clockwise = subpaths.map((pts) => {
    let area = 0;
    for (let i = 0; i < pts.length; i++) {
      const [x1, y1] = pts[i];
      const [x2, y2] = pts[(i + 1) % pts.length];
      area += x1 * y2 - x2 * y1;
    }
    return area >= 0; // y points down in SVG, so a positive area runs clockwise
  });

  const out = [];
  at = [0, 0];
  for (const command of commands) {
    const hasNan = command.args.some((arg) => arg.includes('#'));
    const nums = command.args.map(Number);
    if (!hasNan) {
      out.push(command.op + command.args.join(' '));
      if (/^[MLCSQTA]$/.test(command.op) && nums.length >= 2) at = [nums[nums.length - 2], nums[nums.length - 1]];
      else if (command.op === 'H') at = [nums[0], at[1]];
      else if (command.op === 'V') at = [at[0], nums[0]];
      continue;
    }
    const end = nums.slice(-2);
    if (command.op === 'C' && end.every(Number.isFinite)) {
      const rx = Math.round(Math.abs(end[0] - at[0]) * 1000) / 1000;
      const ry = Math.round(Math.abs(end[1] - at[1]) * 1000) / 1000;
      out.push(rx && ry ? `A${rx} ${ry} 0 0 ${clockwise[command.subpath] ? 1 : 0} ${end[0]} ${end[1]}` : `L${end[0]} ${end[1]}`);
      at = end;
    }
    // A line (or anything else) to nan: dropped.
  }
  return out.join('');
}

async function inlineCollection(file) {
  const items = JSON.parse(fs.readFileSync(file, 'utf8'));
  const todo = items.filter((item) => !item.svg && item.imageUrl);
  const name = path.basename(path.dirname(file));
  console.log(`${name}: ${items.length} entries, ${todo.length} to inline`);
  // Drawings stored before the nan repair existed get it too.
  let repaired = 0;
  for (const item of items) {
    if (!item.svg || !/\sd="[^"]*nan/i.test(item.svg)) continue;
    item.svg = repairNan(item.svg);
    repaired += 1;
  }
  if (repaired) console.log(`  repaired nan coordinates in ${repaired}`);
  if (!todo.length) {
    if (repaired) fs.writeFileSync(file, `${JSON.stringify(items, null, 2)}\n`);
    return 0;
  }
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
