# motvin-backend

## Lists and numbers (Inspirations)

- Every list answer sends one batch with the exact total (`offset`/`limit`, capped), never the whole library: see `/screens`, `/site-list`, `/app-list`, `/flow-list`, `/search-list`.
- Menu numbers come with a list's first batch (`numbers=1`) or `/meta`, and must equal what the list opens (`menu-numbers.spec.ts`).
- Things asked for by id come in one request (`/apps?ids=`, `/patterns?ids=`, `/screens-by-ids`, `/flows-by-ids`).
- The search box and Buddy live in `src/modules/guide`; files under `guide/site/` that the site also uses are exact copies of the site's (checked on the site).
- `npm run build` first runs `npm run check:lists` (`src/modules/answer-shapes.spec.ts`, `list-rules.spec.ts`, `menu-numbers.spec.ts`), which fails if any of this is broken — for any new module too: a GET answer holding a list must take `limit` or `ids`, or be named in `answer-shapes.spec.ts` with why.
