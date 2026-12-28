import { readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import * as ts from 'typescript';

/**
 * The guard for any feature, by shape — not by name. It reads every controller in every module (a new one, like a
 * Motion library, included) and finds each GET answer that holds a list. Such an answer must send a batch
 * (`limit`, with `offset`) or the things asked for by id (`ids`) — or be named below, with why it may send all of
 * something (a menu of choices, one app's own data, the sitemap). A new answer that sends a whole list fails the
 * build (`npm run build` runs this first) until it pages, or someone names it here on purpose.
 *
 * An answer written straight to the reply (`@Res()`) can't be read this way, so each of those must be named too.
 */
const WHOLE_ON_PURPOSE: Record<string, string> = {
  'guide search-box': 'one small answer; its lists are capped (BOX_LIMITS) and Apps pages through /app-list',
  'inspirations/admin state': 'the admin panel’s own state (signed-in admin only)',
  'inspirations/admin apps/:app/versions': 'one app’s versions (admin)',
  'inspirations app-prototype/:slug': 'one capture of one app, played as a prototype',
  'inspirations app-overview/:slug': 'one app’s page: its platforms, flows (names) and numbers',
  'inspirations pattern-counts': 'menu numbers: each pattern category and pattern with its count',
  'inspirations type-screens': 'one app’s screens of one type, compared side by side',
  'inspirations sitemap-apps': 'the sitemap must list every app page (address and date only)',
  'inspirations screen/:id': 'one screen, with the flows and patterns it is in',
  'inspirations flow/:id': 'one flow and its screens',
  'inspirations elements': 'menu numbers: each UI element kind with its count',
  'mcp/usage ': 'one person’s usage, by day',
  '.well-known oauth-authorization-server': 'sign-in protocol metadata',
  '.well-known oauth-authorization-server/api/mcp': 'sign-in protocol metadata',
  '.well-known openid-configuration': 'sign-in protocol metadata',
  '.well-known oauth-protected-resource': 'sign-in protocol metadata',
  '.well-known oauth-protected-resource/api/mcp': 'sign-in protocol metadata',
};

/** Modules the guard doesn't hold to this (never part of the Inspirations loader), each with why. */
const OTHER_LIBRARIES: Record<string, string> = {
  icons: 'the Icons library (its own answers and plugin)',
  logos: 'the Logos library',
  illustrations: 'the Illustrations library',
};

/**
 * Answers written straight to the reply (`@Res()`): pictures and files, the Figma plugin's own (paged) answers, and
 * the small page Google's Drive window lands on (Studio's connect-once).
 */
const STRAIGHT_TO_REPLY = /^(inspirations (screens|store|logos)\/|figma |inspirations\/admin |mcp|\.well-known|studio\/drive callback$)/;

const MODULES = __dirname;
function controllers(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return OTHER_LIBRARIES[name] ? [] : controllers(path);
    return name.endsWith('.controller.ts') ? [path] : [];
  });
}

type Answer = { route: string; list: string | null; paged: boolean; byIds: boolean; straight: boolean; file: string };

function answers(): Answer[] {
  const files = controllers(MODULES);
  const root = join(MODULES, '..', '..');
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2021,
    module: ts.ModuleKind.CommonJS,
    skipLibCheck: true,
    experimentalDecorators: true,
    baseUrl: root,
    paths: { '@modules/*': ['src/modules/*'], '@common/*': ['src/common/*'], '@config/*': ['src/config/*'] },
  });
  const checker = program.getTypeChecker();
  // Where in the answer a list sits: the answer itself, `data`, or a property of `data` ("data.items").
  const listIn = (type: ts.Type, depth = 0): string | null => {
    if (checker.isArrayType(type)) return '(the answer)';
    if (type.isUnion()) {
      for (const t of type.types) {
        const r = listIn(t, depth);
        if (r) return r;
      }
      return null;
    }
    for (const prop of checker.getPropertiesOfType(type)) {
      const pt = checker.getTypeOfSymbol(prop);
      if (checker.isArrayType(pt)) return prop.name;
      if (depth === 0 && prop.name === 'data') {
        const r = listIn(pt, 1);
        if (r) return `data.${r}`;
      }
    }
    return null;
  };
  const out: Answer[] = [];
  for (const file of files) {
    const source = program.getSourceFile(file)!;
    ts.forEachChild(source, (node) => {
      if (!ts.isClassDeclaration(node)) return;
      const controller = (ts.getDecorators(node) ?? []).map((d) => d.getText()).find((t) => t.startsWith('@Controller')) ?? '';
      const prefix = /@Controller\(\s*'([^']*)'/.exec(controller)?.[1] ?? '';
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member)) continue;
        const get = (ts.getDecorators(member) ?? []).map((d) => d.getText()).find((t) => /^@Get\(/.test(t));
        if (!get) continue;
        const route = `${prefix} ${/@Get\(\s*'([^']*)'/.exec(get)?.[1] ?? ''}`;
        const text = member.getText();
        const params = member.parameters.map((p) => p.getText()).join(' ');
        const returned = checker.getAwaitedType(checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(member)!));
        out.push({
          route,
          list: returned ? listIn(returned) : null,
          paged: /\blimit\b/.test(text),
          byIds: /\bids\b/.test(params),
          straight: /@Res\(/.test(params),
          file: relative(root, file),
        });
      }
    });
  }
  return out;
}

describe('every backend answer that holds a list sends a batch (any module, any feature)', () => {
  const all = answers();

  it('reads the answers (the guard is really looking)', () => {
    expect(all.filter((a) => a.list).length).toBeGreaterThan(10);
  });

  it('no answer sends a whole list, unless named on purpose', () => {
    const wrong = all.filter((a) => a.list && !a.paged && !a.byIds && !WHOLE_ON_PURPOSE[a.route]).map((a) => `${a.file}: GET ${a.route} sends a list (${a.list}) with no limit or ids`);
    expect(wrong).toEqual([]);
  });

  it('answers written straight to the reply are only pictures, files and the plugin’s own', () => {
    const wrong = all.filter((a) => a.straight && !STRAIGHT_TO_REPLY.test(a.route)).map((a) => `${a.file}: GET ${a.route} writes straight to the reply — make it return its answer, or name it`);
    expect(wrong).toEqual([]);
  });

  it('the names above are all still real answers', () => {
    const routes = new Set(all.map((a) => a.route));
    expect(Object.keys(WHOLE_ON_PURPOSE).filter((r) => !routes.has(r))).toEqual([]);
  });
});
