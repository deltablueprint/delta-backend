# Koppelplan: delta-frontend aan delta-backend

Voor Pieter en zijn Claude. Stand van 16 december 2026: `delta-frontend` op `main` (commit `5c762ad`), `delta-backend` op `main` (commit `b5bdb82`) plus de open PR's #6 tot #9.

## Kort

De frontend is al gebouwd op het contract. Er zit geen eigen mockdata of eigen API-laag in die weg moet: alle calls gaan via `api` uit `src/api/client.ts`, met types die gegenereerd zijn uit `openapi.yaml`, en die types zijn gelijk aan het contract op `main` van vandaag. "Koppelen" is dus geen ombouw, maar:

1. **De frontend tegen de echte backend draaien in plaats van tegen de Prism-mock.** Dat werkt, op één blokkade na die in de backend zat (CORS liet geen `PUT`, `PATCH` of `DELETE` toe). Die is opgelost in dezelfde PR als dit plan.
2. **De schermen bouwen die nu nog "komt binnenkort" tonen** (catalogus, cursus, lesspeler, rekentools, profiel, beheer). De endpoints daarvoor bestaan in de backend al bijna allemaal.
3. **Mee-bewegen met de open backend-PR's** (#6 tot #9) zodra ze gemerged zijn: Google-login, video via Bunny Stream, quizzen, certificaten, beheeroverzicht.

## 1. Wat er in de frontend staat

| Scherm (route) | Stand | Calls | Backend op `main` |
| --- | --- | --- | --- |
| Inloggen (`/inloggen`) | gebouwd | `POST /auth/login` | werkt |
| Registreren (`/registreren`) | gebouwd | `POST /auth/register`, versies uit `.env` | werkt |
| Wachtwoord vergeten / instellen | gebouwd | `POST /auth/password-reset`, `POST /auth/password-reset/confirm` | werkt (mail gaat nog naar het log) |
| Risicodisclaimer (`/disclaimer`) | gebouwd | `GET /me/consents`, `POST /me/consents`; tekst uit `src/content/risicodisclaimer.ts` | werkt |
| Sessie en routebewaking | gebouwd | `GET /me` (`needs_consent`, `roles`), `POST /auth/refresh`, `POST /auth/logout` | werkt |
| Dashboard (`/`) | gebouwd | `GET /me/dashboard` | werkt |
| Catalogus (`/cursussen`) | nog te bouwen | `GET /catalog/programs`, `GET /catalog/courses` | werkt |
| Cursus (`/cursussen/:slug`) | nog te bouwen | `GET /catalog/courses/{slug}`, `GET /catalog/programs/{slug}` | werkt |
| Lesspeler (`/cursussen/:slug/lessen/:id`) | nog te bouwen | `GET /lessons/{id}`, `PUT /lessons/{id}/progress` | werkt; video-URL wordt ondertekend met PR #7; quiz met PR #9 |
| Rekentools (`/rekentools`) | nog te bouwen | calculator in de frontend; bewaren via `/me/saved-calculations` | bewaren geeft **501** (fase 2) |
| Profiel (`/profiel`) | nog te bouwen | `GET/PATCH /me`, `GET/PUT /me/profile`, `GET /investor-profiles`, `GET/POST /me/consents`, `GET /me/enrollments` | werkt; `GET /me/subscription` geeft **501** (fase 2) |
| Beheer (`/beheer/*`) | nog te bouwen | `/admin/...` | bijna alles werkt; `GET /admin/stats` met PR #9; `/admin/products` en `POST /admin/assets/upload-url` geven **501** |

Wat al goed zit en zo moet blijven:

- **Client:** `openapi-fetch` met `openapi-typescript`, één instantie in `src/api/client.ts`. Types opnieuw maken met `npm run gen:api` (van GitHub) of `npm run gen:api:local` (naast een lokale `delta-backend`).
- **API-adres:** `VITE_API_URL` in `.env`: `http://localhost:4010` (mock), `http://localhost:3000/v1` (lokale backend), `https://api.deltablueprint.nl/v1` (productie).
- **Tokens:** access token alleen in het geheugen, refresh token in `localStorage`; bij een `401` één keer `POST /auth/refresh` en de call herhalen. De backend roteert de refresh token bij elke refresh; de client bewaart de nieuwe al.
- **Verplichte risicodisclaimer:** zolang `GET /me` `needs_consent: true` geeft, stuurt `RequireAuth` elke pagina naar `/disclaimer`, en die stuurt de openstaande verplichte versies naar `POST /me/consents`. Dat geldt ook voor nieuwe Google-accounts (PR #8): die hebben nog niets aanvaard, dus ook voorwaarden en privacy staan dan open. De disclaimerpagina vraagt die al mee (`others`), controleer alleen dat ze goed in beeld komen.
- **Fouten:** `application/problem+json`, 422 per veld via `src/lib/problem.ts`.

## 2. Getest tegen de echte backend

Backend lokaal gestart (PostgreSQL 16, migraties en seed) en de calls van de frontend nagespeeld vanaf origin `http://localhost:5173`:

| Wat | Resultaat |
| --- | --- |
| Registreren, `GET /me`, `/me/consents`, `/me/dashboard`, catalogus | 200, antwoorden volgens het contract |
| CORS-preflight voor `POST` | ok |
| CORS-preflight voor `PUT`, `PATCH`, `DELETE` | **geblokkeerd** (`allow-methods: GET,HEAD,POST`, de standaard van `@fastify/cors`) |
| `Retry-After` lezen bij 429 (PR #8) | **niet leesbaar** vanuit de browser (geen `Access-Control-Expose-Headers`) |
| `npm run dev` en `npm run db:seed` met alleen een `.env` | seed vond `DATABASE_URL` niet (tsx laadt `.env` niet vanzelf) |

Alle drie opgelost in deze PR:

- `src/app.ts`: CORS laat `GET, HEAD, POST, PUT, PATCH, DELETE` toe en maakt `Retry-After` en `Content-Disposition` leesbaar. Met een test in `test/app.test.ts`.
- `package.json`: `dev` en `db:seed` lezen `.env` (`--env-file-if-exists=.env`).

Zonder de CORS-fix zouden in de browser onder meer "markeer als voltooid" (`PUT /lessons/{id}/progress`), profiel wijzigen (`PATCH /me`, `PUT /me/profile`) en elk bewerk- of verwijderformulier in het beheer mislukken, terwijl ze tegen de mock wel werken (Prism stuurt ruime CORS-headers).

## 3. Open backend-PR's en wat de frontend ermee moet

| PR | Wat er in het contract bijkomt | Wat de frontend doet na de merge |
| --- | --- | --- |
| [#6](https://github.com/deltablueprint/delta-backend/pull/6) | Publiek `GET /consent-documents` (huidige versies voorwaarden, privacy, disclaimer) | Registreren haalt de versies daar en niet meer uit `.env`. Let op: de PR zet alleen het contract; de route moet de backend nog bouwen (tot dan 501, dus de `.env`-waarden als terugval houden). |
| [#7](https://github.com/deltablueprint/delta-backend/pull/7) | Video via Bunny Stream: `Lesson.video` krijgt `playback_type` (`embed`, `hls`, `file`) en `expires_at`; `POST /admin/assets/video-upload` (upload met tus), `GET /admin/assets/{id}/playback`, `processing_status` op assets | Lesspeler: `embed` in een `<iframe>`, `hls` met een HLS-speler (bv. `hls.js`), `file` in `<video>`; les opnieuw ophalen na `expires_at`. Beheer: video uploaden met `tus-js-client` en `processing_status` volgen. |
| [#8](https://github.com/deltablueprint/delta-backend/pull/8) | `POST /auth/google`, `429` met `Retry-After` op login, registratie en reset, `login_methods` op `Me` en gebruikers, `GET /admin/audit-log` | Knop "Inloggen met Google" (Google Identity Services, client-id in `VITE_GOOGLE_CLIENT_ID`; leeg = knop verbergen; 503 = ook verbergen). `/auth/google` toevoegen aan `PUBLIC_AUTH` in `src/api/client.ts`. Bij 429 "Te veel pogingen, probeer over X seconden opnieuw". Profiel: "wachtwoord instellen" als `login_methods` geen `password` bevat. Beheer: logboek. |
| [#9](https://github.com/deltablueprint/delta-backend/pull/9) | Quizzen (`/lessons/{id}/quiz`, pogingen), certificaten (`/me/certificates`, publiek `/certificates/{code}` en `/pdf`), uitgebreid `GET /admin/stats`, quiz- en certificaatbeheer | Lesspeler: quiz tonen als `quiz_id` gezet is. Profiel: certificaten met pdf-link. Nieuwe publieke pagina, bv. `/certificaat/:code`, voor verificatie. Beheer: overzicht, quizeditor, pogingen, certificaten. |

Volgorde maakt voor de frontend weinig uit: alles is nieuw of optioneel, behalve twee velden die verplicht worden in een antwoord (`Lesson.video.playback_type` in #7, `Me.login_methods` in #8). Na `npm run gen:api` wijst `npm run typecheck` aan waar die gebruikt moeten worden.

## 4. Gaten tussen frontend en contract

Bijna niets: het contract dekt elk scherm uit de prototypes. Wat overblijft:

1. **Huidige versies van de voorwaarden zonder login.** Al voorgesteld in PR #6 (zie `docs/contract-voorstellen.md` in de frontend). Advies: mergen; daarna de route bouwen.
2. **Tekst van de risicodisclaimer via de API.** Nu staat hij in beide repo's (`docs/juridisch/risicodisclaimer-v1.md` en `src/content/risicodisclaimer.ts`). Kan als optioneel veld `body_markdown` bij PR #6. Geen haast zolang er één versie is; bij een v2 moeten beide repo's tegelijk mee.
3. **Refresh token in een httpOnly-cookie.** Veiliger dan `localStorage`, maar vraagt een aanpassing aan login, refresh, logout en CORS. Voor na de lancering.
4. **Kopen en abonnementen.** `GET /products`, `POST /checkout/sessions`, `GET /me/subscription` en `/admin/products` staan in het contract maar geven 501: Stripe is geparkeerd tot de vennootschap er is. Toegang gaat manueel via `/admin/enrollments`. De frontend toont bij een cursus zonder toegang (`access.has_access: false`) dus geen "Inschrijven/Betalen", maar bv. "Vraag toegang aan" met een mailto-link.
5. **Bijlagen uploaden in het beheer.** `POST /admin/assets/upload-url` geeft 501 (ook na #7, dat alleen video regelt). Tot dat gebouwd is: een asset aanmaken met een `storage_url` naar een bestand dat elders staat.

Geen nieuwe contract-PR nodig van deze kant; als de frontend tijdens het bouwen iets mist, gaat dat zoals altijd via een PR op `openapi.yaml`.

## 5. Lokaal: frontend tegen de echte backend

```bash
# delta-backend (Node 22, Docker voor PostgreSQL)
cp .env.example .env
docker compose up -d db
npm install
npm run db:deploy && npm run db:seed
npm run dev                         # http://localhost:3000/v1/health

# eerste admin (op main via SQL, zie README; na PR #8: npm run admin:create -- --email ...)

# delta-frontend
cp .env.example .env
# zet VITE_API_URL=http://localhost:3000/v1
npm run dev                         # http://localhost:5173
```

- `CORS_ORIGINS` in de backend staat standaard al op `http://localhost:5173`.
- Resetlinks en uitnodigingen staan in het log van de backend (nog geen mailprovider). `PASSWORD_RESET_URL` in `.env.example` wijst al naar `http://localhost:5173/wachtwoord-instellen`.
- Inhoud om mee te testen maak je via het beheer of de admin-API (cursus, module, lessen, publiceren, dan een inschrijving via `/admin/enrollments`). Een lege catalogus is normaal na een verse seed.
- Blijf de mock gebruiken voor endpoints die nog 501 geven; dat zie je in de backend aan `title: "Nog niet geïmplementeerd"` met het `operation_id`.

## 6. Stappenplan

In deze volgorde; elke stap is een eigen PR in `delta-frontend`, met `npm run check` en `npm run build` groen.

1. **Echte backend als standaard voor ontwikkeling.** README en `.env.example` aanvullen met de lokale backend, en een korte rooktest (inloggen, disclaimer, dashboard) tegen `http://localhost:3000/v1`. Na de merge van deze backend-PR.
2. **501 netjes opvangen.** Een helper die een 501-antwoord herkent, zodat een scherm dat onderdeel verbergt ("Abonnement", "Berekening bewaren") in plaats van een fout te tonen.
3. **Catalogus en cursuspagina.** Leertrajecten en cursussen, cursusdetail met modules en lessen, `locked` en `access` tonen, "Vraag toegang aan" zonder toegang.
4. **Lesspeler.** Tekst (Markdown), video (eerst `playback_url` zoals op `main`, na #7 volgens `playback_type`), bijlagen, vorige/volgende, voortgang (`percent_watched` en `last_position_seconds` periodiek, "Markeer als voltooid" met `status: completed`), 403 bij een les die nog dicht is.
5. **Profiel.** Gegevens (`PATCH /me`), beleggersprofiel en onboarding (`/me/profile`, `/investor-profiles`), toestemmingen (inclusief marketing in- en uitschakelen), inschrijvingen.
6. **Rekentools.** De rente-op-rente calculator in de frontend; "bewaren" verborgen zolang `/me/saved-calculations` 501 geeft.
7. **Beheer.** Lijsten en formulieren per onderdeel zoals het beheerprototype (gebruikers, cursussen met modules en lessen, assets, leertrajecten, inschrijvingen, voortgang). Overzicht (`/admin/stats`) na #9.
8. **Na elke backend-merge (#6 tot #9):** `npm run gen:api`, `npm run check`, dan de punten uit tabel 3 bouwen. Google-login (#8) en de nieuwe lesspeler-video (#7) eerst, want die raken bestaande schermen.
9. **Online.** Frontend op `deltablueprint.nl` met `VITE_API_URL=https://api.deltablueprint.nl/v1`; in Google Cloud de origins van de frontend toevoegen (zie README van de backend na #8). Rooktest op productie: registreren, disclaimer, les openen, les voltooien.

## 7. Prompt voor Pieters Claude

Plak dit in een nieuwe sessie op `streamav/delta-frontend`:

```text
Je werkt in delta-frontend (Vite, React 19, TypeScript, React Router, TanStack Query,
openapi-fetch). Lees eerst CLAUDE.md, README.md en docs/contract-voorstellen.md, en dan het
koppelplan in de backend: https://github.com/deltablueprint/delta-backend/blob/main/docs/koppelplan-frontend.md

Doel: de frontend volledig koppelen aan de echte backend (deltablueprint/delta-backend) en de
schermen bouwen die nu nog ComingSoon tonen. De frontend gebruikt het contract al; bouw daarop
verder, niets herschrijven wat werkt.

Regels:
- openapi.yaml in delta-backend is de enige bron. Pas schema.d.ts nooit met de hand aan; draai
  npm run gen:api. Mis je iets in het contract: noteer het in docs/contract-voorstellen.md en
  stel een PR op openapi.yaml in delta-backend voor, bouw er niet omheen.
- Elke call via `api` uit src/api/client.ts. Teksten voor gebruikers in het Nederlands.
- Licht en donker thema, telefoon, tablet en computer moeten werken.
- De risicodisclaimer blijft verplicht: RequireAuth stuurt naar /disclaimer zolang
  GET /me needs_consent: true geeft. Ook voor nieuwe Google-accounts.
- Endpoints die 501 geven (abonnement, producten, opgeslagen berekeningen, upload-url) verberg je
  in de UI; geen betaalknoppen, Stripe is geparkeerd. Zonder toegang: "Vraag toegang aan".
- Eén PR per stap, met npm run check en npm run build groen, en beschrijf hoe je het tegen de
  lokale backend (VITE_API_URL=http://localhost:3000/v1) getest hebt.

Volg het stappenplan in hoofdstuk 6 van het koppelplan, te beginnen bij stap 1. Na elke merge
van een backend-PR (#6 Consent-documenten, #7 Bunny-video, #8 Google-login en rate limiting,
#9 quizzen en certificaten): npm run gen:api, npm run check, en bouw wat tabel 3 van het plan
voor die PR noemt.
```
