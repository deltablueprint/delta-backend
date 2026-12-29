# Delta Blueprint backend

Backend en API-contract voor het Delta Blueprint leerplatform: de cursistenomgeving en het beheerpaneel.

**`openapi.yaml` is de afspraak tussen backend en frontend.** Alles wat de frontend van de backend verwacht, staat daarin. De frontend kan er vandaag al tegen bouwen met een mock server, ook als de backend dat endpoint nog niet heeft.

| Wat | Waar |
| --- | --- |
| Contract | [`openapi.yaml`](openapi.yaml) (OpenAPI 3.1) |
| Leesbare documentatie | `/docs` op een draaiende backend, of plak het bestand in [editor.swagger.io](https://editor.swagger.io) |
| Datamodel (MVP-tabellen) | [`prisma/schema.prisma`](prisma/schema.prisma) |
| Prototype beheerpaneel (ontwerpreferentie) | [`docs/prototypes/`](docs/prototypes/) |
| Productie (voorstel) | `https://api.deltablueprint.nl/v1` |

---

## Voor de frontend (Pieter)

### 1. Mock server: bouwen zonder backend

[Prism](https://github.com/stoplightio/prism) leest `openapi.yaml` en geeft voor elk endpoint een geldig antwoord terug, met de voorbeelden uit het contract (Lotte Peeters, "ETF's van nul tot portefeuille", ...).

```bash
# Zonder deze repo te installeren, rechtstreeks van GitHub:
npx @stoplight/prism-cli mock https://raw.githubusercontent.com/deltablueprint/delta-backend/main/openapi.yaml

# Of in deze repo:
npm install
npm run mock            # http://localhost:4010

# Of met Docker:
docker compose up mock  # http://localhost:4010
```

Handige trucs:

- Prism controleert je verzoeken. Een endpoint met login geeft `401` zonder `Authorization: Bearer <iets>`; met eender welke token werkt het.
- Een specifieke foutcode forceren: header `Prefer: code=404`.
- Willekeurige data in plaats van de voorbeelden: `prism mock -d openapi.yaml` of header `Prefer: dynamic=true`.
- Stel in je frontend één variabele in, bv. `VITE_API_URL`: `http://localhost:4010` voor de mock, `http://localhost:3000/v1` voor de lokale backend, `https://api.deltablueprint.nl/v1` in productie.

### 2. Getypeerde client genereren

Aanbevolen voor een TypeScript-frontend: [`openapi-typescript`](https://openapi-ts.dev) met [`openapi-fetch`](https://openapi-ts.dev/openapi-fetch/). Geen codegenerator om te onderhouden, alleen types; elke call is gecontroleerd tegen het contract.

```bash
npm i openapi-fetch
npm i -D openapi-typescript
npx openapi-typescript https://raw.githubusercontent.com/deltablueprint/delta-backend/main/openapi.yaml -o src/api/schema.d.ts
```

```ts
import createClient from 'openapi-fetch';
import type { paths } from './api/schema';

const api = createClient<paths>({ baseUrl: import.meta.env.VITE_API_URL });

const { data, error } = await api.GET('/catalog/courses/{slug}', {
  params: { path: { slug: 'etfs-van-nul-tot-portefeuille' } },
});
// data is getypeerd als CourseDetail, error als Problem
```

Liever een volledige client met hooks (React Query, SWR)? [Orval](https://orval.dev) of [Hey API](https://heyapi.dev) lezen hetzelfde bestand. Zet het genereren in een npm-script in de frontend, zodat je na een contractwijziging alleen dat script opnieuw draait.

### 3. Conventies in het contract

- JSON-velden in `snake_case`, zoals in het datamodel. Id's zijn UUID's.
- Enums zijn Engelse codes (`published`, `active`, `video`); de frontend toont de Nederlandse tekst.
- Bedragen in eurocent: `price_cents: 29900` is € 299,00.
- Lijsten in het beheer: `?page=1&page_size=25&sort=-created_at&q=zoekterm`, antwoord `{ data, meta: { page, page_size, total } }`.
- Fouten zijn `application/problem+json` met `title`, `status` en bij 422 een `errors`-lijst per veld.
- Login: `POST /auth/login` geeft een `access_token` (15 min) en `refresh_token`. Stuur `Authorization: Bearer <access_token>` mee; bij `401` eerst `POST /auth/refresh`.
- Inloggen met Google: `POST /auth/google` met de `credential` uit Google Identity Services. `200` = bestaand account. `422` op de voorwaardenversies = nieuw account: toon de voorwaarden en stuur hetzelfde token opnieuw met de versies (`201`).
- Te veel pogingen op login, registratie, reset of Google: `429` met een `Retry-After`-header in seconden.
- Endpoints met `x-phase: 2` horen niet bij de MVP, maar het prototype gebruikt ze (bv. opgeslagen berekeningen).

Grofweg per scherm uit de prototypes:

| Scherm | Endpoints |
| --- | --- |
| Cursist: dashboard | `GET /me/dashboard` |
| Cursist: catalogus | `GET /catalog/programs`, `GET /catalog/courses` |
| Cursist: cursus en lesspeler | `GET /catalog/courses/{slug}`, `GET /lessons/{id}`, `PUT /lessons/{id}/progress` |
| Cursist: quiz | `GET /lessons/{id}/quiz`, `GET/POST /lessons/{id}/quiz/attempts` |
| Cursist: certificaten | `GET /me/certificates`; publiek `GET /certificates/{code}` en `/certificates/{code}/pdf` |
| Cursist: rentes-op-rentes | `GET/POST /me/saved-calculations` |
| Cursist: mijn profiel | `GET/PATCH /me`, `GET/PUT /me/profile`, `GET/POST /me/consents`, `GET /me/subscription` |
| Beheer: overzicht | `GET /admin/stats` |
| Beheer: quizzen en certificaten | `/admin/lessons/{id}/quiz`, `/admin/quiz-attempts`, `/admin/certificates` |
| Beheer: lijsten en formulieren | `/admin/users`, `/admin/courses`, `/admin/modules`, `/admin/lessons`, `/admin/assets`, `/admin/programs`, `/admin/products`, `/admin/enrollments`, `/admin/course-progress`, `/admin/lesson-progress` |

### 4. Het contract wijzigen

Het contract verandert alleen via een pull request op `openapi.yaml`, en die PR wordt door backend **en** frontend goedgekeurd voor hij gemerged wordt.

1. Maak een branch en pas `openapi.yaml` aan. Mis je een veld of endpoint als frontend: open gerust zelf de PR, of maak een issue.
2. Draai `npm run lint:api` en `npm run gen:types`.
3. Open de PR. CI valideert het contract en toont met [oasdiff](https://github.com/oasdiff/oasdiff) of er iets **brekend** is (veld weg, hernoemd of ander type).
4. Brekend? Spreek eerst af wanneer de frontend mee verandert. Nieuw endpoint of nieuw optioneel veld is altijd veilig.
5. Na de merge: frontend draait zijn generatiescript opnieuw, backend bouwt het endpoint.

`CODEOWNERS` vraagt automatisch een review voor `openapi.yaml`. Zet daar Pieters GitHub-naam bij zodra hij toegang heeft.

---

## Voor de backend

### Stack en waarom

| Keuze | Waarom |
| --- | --- |
| **TypeScript + Node 22** | Zelfde taal als de frontend: types uit het contract gelden aan beide kanten, en Claude schrijft het vlot. |
| **Fastify** | Snel, klein, goede ondersteuning voor JSON Schema en OpenAPI. |
| **PostgreSQL** | Relationeel past bij het datamodel (inschrijvingen, voortgang, koppeltabellen); JSON-kolommen voor onboarding en tooldata. Overal te hosten. |
| **Prisma** | Leesbaar schema dat het datamodel weerspiegelt, plus migraties. |
| **Contract-first** | `openapi.yaml` wordt met de hand onderhouden; de backend leest het in, genereert er types uit en registreert elk pad. |

Alles is te vervangen; het contract blijft hetzelfde als je bv. naar Python of PHP overstapt.

### Lokaal draaien

```bash
cp .env.example .env
docker compose up -d db     # PostgreSQL op localhost:5432
npm install
npm run db:deploy           # tabellen aanmaken
npm run db:seed             # rollen en de drie beleggersprofielen
npm run dev                 # http://localhost:3000/v1/health en /docs
```

`npm run check` draait contractvalidatie, typecheck en tests, zoals CI.

De tests gebruiken een echte PostgreSQL-database `delta_test` (wordt bij elke testrun leeggemaakt). Eenmalig aanmaken:

```bash
docker compose exec db createdb -U delta delta_test
```

Een andere database gebruiken kan met `TEST_DATABASE_URL`.

### Eerste admin aanmaken

Registreren via `/auth/register` of Google geeft altijd de rol `learner`. De eerste beheerder maak je met een script:

```bash
npm run admin:create -- --email jij@deltablueprint.nl --first-name Simon --last-name Achternaam
# in productie, in de container:
node dist/cli/create-admin.js --email jij@deltablueprint.nl --first-name Simon --last-name Achternaam
```

- Bestaat het adres al (bv. omdat je al geregistreerd bent), dan krijgt die gebruiker de rol `admin` erbij. Voor- en achternaam zijn dan niet nodig.
- Heeft de gebruiker nog geen wachtwoord, dan toont het script een eenmalige link om er een te kiezen (7 dagen geldig). Inloggen met Google werkt ook, als het Gmail-adres hetzelfde is.
- Het script is veilig om te herhalen.

Daarna maakt die admin anderen aan of geeft hij rollen via `/admin/users`.

### Hoe de code het contract volgt

- `src/generated/api.d.ts` wordt gegenereerd uit `openapi.yaml` (`npm run gen:types`). Routes gebruiken die types, zie `src/routes/catalog.ts`.
- `src/routes/not-implemented.ts` registreert elk pad uit het contract dat nog geen route heeft, met `501 Nog niet geïmplementeerd`. Een test controleert dat elk pad uit het contract bestaat.
- Een endpoint bouwen = een route toevoegen in `src/routes/`; de 501 verdwijnt dan vanzelf.

Stand nu: `GET /health`, `GET /investor-profiles`, alle `/auth`-endpoints, `/consent-documents`, `/me`, `/me/profile`, `/me/consents`, `/me/enrollments`, `/admin/users`, `/admin/roles`, `/admin/investor-profiles`, het contentbeheer (`/admin/courses`, `/admin/modules`, `/admin/lessons`, `/admin/assets`, video-uploads naar Bunny Stream), `/admin/enrollments`, de cursuscatalogus (`/catalog/courses`), `GET /lessons/{id}`, `PUT /lessons/{id}/progress`, `/me/dashboard`, `/admin/course-progress`, `/admin/lesson-progress`, de leertrajecten (`/admin/programs`, `/catalog/programs`), de quizzen, de certificaten en `/admin/stats` werken; de rest geeft 501. Stripe staat geparkeerd tot de vennootschap opgericht is: toegang geven gaat voorlopig manueel via `/admin/enrollments`.

### Cursussen, lessen en toegang

- **Beheer** (`/admin/courses`, `/admin/modules`, `/admin/lessons`, `/admin/assets`) mag voor de rollen `admin` en `instructor`. Inschrijvingen beheren (`/admin/enrollments`) enkel voor `admin`.
- **Volgorde:** stuur `position` mee bij aanmaken of wijzigen om een module of les op die plaats te zetten; de rest schuift op en blijft 1, 2, 3, ... zonder gaten. Zonder `position` komt een nieuwe module of les achteraan. Een les of module verplaatsen naar een andere module of cursus kan met `module_id` of `course_id`.
- **Slug:** zonder `slug` maakt de backend er een uit de titel (`etfs-van-nul-tot-portefeuille`, bij een dubbele `-2`). `estimated_minutes` is altijd de som van de lesduren.
- **Publiceren:** `PATCH /admin/courses/{id}` met `status: published`; kan pas als de cursus minstens één les heeft. `published_at` wordt dan gezet. Verwijderen kan niet zodra er inschrijvingen of voortgang aan hangen (409): archiveer dan (`archived`). Een gearchiveerde cursus verdwijnt uit de catalogus maar blijft open voor wie toegang had.
- **Video:** een videoles wijst met `asset_id` naar een asset van het type `video`; zie [Video's](#videos-bunny-stream). Bijlagen gaan via `attachment_asset_ids` (tabel `lesson_attachments`).
- **Toegang:** een cursist heeft toegang tot een cursus via een actieve inschrijving op die cursus of op een leertraject waar ze in zit (status `active` en geen verlopen `expires_at`). Inkijklessen (`is_preview`) zijn voor iedereen open. `drip_days` op een module houdt ze dicht tot zoveel dagen na de start van de inschrijving. `admin` en `instructor` zien alles, ook concepten.
- Nieuwe tabellen naast het datamodel: `lesson_attachments` en `course_investor_profiles` (voor `attachment_asset_ids` en `investor_profile_ids` in het contract).

### Video's (Bunny Stream)

Lesvideo's staan bij [Bunny Stream](https://bunny.net/stream/) (EU-opslag mogelijk, betalen per gebruik). De code praat via één interface (`src/lib/video/provider.ts`), zodat een andere provider later enkel een nieuwe adapter is.

- **Uploaden:** het beheer roept `POST /admin/assets/video-upload` aan met `name` (en eventueel `lesson_id`). De backend maakt de video aan bij Bunny en een asset met `processing_status: uploading`, en geeft een ondertekend tus-ticket terug. De browser uploadt het bestand daarmee **rechtstreeks** naar Bunny (geen grote bestanden via onze server); de API key verlaat de server nooit.
- **Verwerking:** Bunny meldt via `POST /webhooks/bunny-stream` (ondertekend, HMAC-SHA256) wanneer de video verwerkt wordt, klaar is of mislukt. De backend zet dan `processing_status` en, zodra hij klaar is, `duration_seconds`.
- **Afspelen:** `GET /lessons/{id}` geeft pas een `video` terug als de cursist de les mag openen (inschrijving, leertraject, drip, lesvolgorde, of inkijkles) en de video klaar is. De URL is een Bunny-embed-URL met token, standaard 2 uur geldig (`VIDEO_PLAYBACK_TTL`); `playback_type: embed` betekent: toon hem in een `<iframe>`. Oudere assets met `storage_url` of een Vimeo/Mux-id werken zoals voorheen (`file`, `embed`, `hls`).
- **Bekijken in het beheer:** `GET /admin/assets/{id}/playback`. Een asset verwijderen ruimt de video ook bij Bunny op.
- **Lokaal en in tests** is `VIDEO_PROVIDER=fake`: Bunny in het geheugen, zonder account. Uploads naar het tus-ticket werken dan niet echt; de webhook kun je nabootsen zoals in `test/video.test.ts`.

**Bunny Stream instellen (eenmalig):**

1. Maak bij bunny.net een Stream-bibliotheek aan, met opslag in Europa.
2. Tab *Security*: zet *Embed view token authentication* aan, en zet bij *Allowed domains* `deltablueprint.nl` (en `localhost` voor ontwikkeling). Neem de *Token authentication key* over.
3. Tab *API*: neem de *Library ID*, de *API key* en de *Read-only API key* over.
4. Tab *Webhooks*: zet de URL op `https://api.deltablueprint.nl/v1/webhooks/bunny-stream`.
5. Zet op de server `VIDEO_PROVIDER=bunny` en de vier `BUNNY_STREAM_*`-variabelen (zie `.env.example`). Ontbreekt er een, dan start de backend niet.

### Leertrajecten

- Een leertraject bundelt cursussen in een volgorde, eventueel voor één beleggersprofiel (`investor_profile_id`). Beheer via `/admin/programs` (rollen `admin` en `instructor`).
- **Cursussen zetten:** `PUT /admin/programs/{id}/items` met de cursussen in volgorde. Cursussen die blijven, houden hun item-id. `is_required: false` maakt een cursus optioneel. `unlock_after_course_id` moet een cursus zijn die eerder in de lijst staat (zo kan er geen kring ontstaan).
- **Publiceren:** een nieuw traject is een concept. `PATCH` met `status: published` kan pas met minstens één gepubliceerde cursus en zonder conceptcursussen; zolang het gepubliceerd is, weigert `PUT .../items` conceptcursussen en een lege lijst. Verwijderen geeft 409 zodra er inschrijvingen of producten aan hangen: archiveer dan. `status` en `published_at` staan niet in het oorspronkelijke datamodel (migratie `0004`).
- **Toegang:** een inschrijving op een traject (`/admin/enrollments` met `target_type: program`) geeft toegang tot alle cursussen erin.
- **Vrij of sequentieel**, per traject met `is_sequential`. In een sequentieel traject (`unlocked` in `/catalog/programs/{slug}`): een gestarte cursus is altijd open; met `unlock_after` opent een cursus als die andere af is; anders als alle vorige verplichte cursussen af zijn. **De backend dwingt dit af:** de lessen van een cursus die nog niet aan de beurt is, geven 403 (behalve inkijklessen) en staan `locked` in de inhoudstafel. Een eigen inschrijving op de cursus, of een ander traject waarin ze wel open is, opent ze toch. Staff ziet alles.
- **Lessen in volgorde**, per cursus met `is_sequential` (standaard vrij): een les opent pas als alle lessen ervoor voltooid zijn. Inkijklessen en lessen die al gestart zijn, blijven open. Ook dit geeft 403 en `locked`. De regels staan samen in `src/lib/sequence.ts`.
- **Voortgang** van een traject: het gemiddelde van de verplichte cursussen, naar beneden afgerond; `null` zolang er niets gestart is. Een cursus die terug naar concept gaat, valt uit de cursistenweergave en telt niet mee.
- **Dashboard:** `active_program` is het traject waarin de cursist ingeschreven is; bij meerdere het traject dat nog niet af is en waarin het laatst iets gebeurde.

### Quizzen

- Een les van het type `quiz` krijgt haar vragen via `PUT /admin/lessons/{id}/quiz` (rollen `admin` en `instructor`): slaagscore `pass_percent` (standaard 70), `max_attempts` (standaard 3, `null` is onbeperkt), `show_answers` (na een poging de juiste antwoorden en uitleg tonen, standaard aan) en de vragen in volgorde. Een vraag is `single_choice` (precies één juist antwoord) of `multiple_choice`; `correct_options` zijn indexen in `options`, vanaf 0. Stuur het `id` van een vraag mee om ze te behouden; weggelaten vragen verdwijnen.
- De cursist haalt de vragen op met `GET /lessons/{id}/quiz` (zonder juiste antwoorden) en dient in met `POST /lessons/{id}/quiz/attempts`. Elke vraag moet beantwoord zijn. Score = juiste vragen / alle vragen, naar beneden afgerond; een meerkeuzevraag is enkel juist met precies de juiste antwoorden. Na `max_attempts` pogingen: 409.
- **Slagen voltooit de les.** Daarna volgen de cursusvoortgang, de lesvolgorde van een sequentiële cursus, de cursusvolgorde in een traject en het certificaat vanzelf. Een quizles met vragen kan niet met "Markeer als voltooid" afgevinkt worden zonder geslaagde poging (409); staff mag dat wel.
- Pogingen bekijken: `/admin/quiz-attempts` (ook `support`). Een poging wissen (`admin`, `support`) geeft de cursist een extra kans. Tabellen `quizzes`, `questions` en `quiz_attempts` (migratie `0005`); een poging bewaart wat gekozen werd en of het juist was, ook als de vragen later wijzigen.

### Certificaten

- Zodra een cursus voor een cursist op 100% komt, krijgt die een certificaat voor de cursus, en voor elk leertraject (met een actieve inschrijving) waarvan alle verplichte cursussen dan af zijn. Titel en naam worden bij het uitreiken vastgelegd. Een certificaat blijft, ook als de cursus later onder 100% zakt.
- `GET /me/certificates` haalt ook in wat nog niet uitgereikt was (cursussen die al af waren voor deze functie bestond, of een traject waarin iemand pas ingeschreven werd toen alles al af was).
- Elk certificaat heeft een code als `7K3M-9QX2-HD4P`. Publiek, zonder login: `GET /certificates/{code}` (voor een verificatiepagina) en `GET /certificates/{code}/pdf` (A4 liggend, gemaakt met `pdf-lib`). `verify_url` wijst naar `CERTIFICATE_VERIFY_URL/{code}` in de frontend.
- Beheer: `/admin/certificates` (lijst; `admin`, `instructor`, `support`) en `PATCH /admin/certificates/{id}` met `revoked` (alleen `admin`). Een ingetrokken certificaat toont `status: revoked` en heeft geen pdf.

### Beheeroverzicht

`GET /admin/stats` (rollen `admin`, `instructor`, `support`) geeft de tegels uit het prototype (actieve gebruikers en inschrijvingen, gepubliceerde cursussen, gemiddelde cursusvoortgang), recente inschrijvingen, conceptcursussen, inschrijvingen per leertraject, per cursus gestart/afgewerkt, quizresultaten per quiz, nieuwe inschrijvingen en actieve cursisten (les bijgewerkt of quiz gedaan in de laatste 7 en 30 dagen) en het aantal geldige certificaten.

### Voortgang

- De lesspeler stuurt `PUT /lessons/{id}/progress`. Tijdens een video periodiek `last_position_seconds` en `percent_watched` (zonder `status`): een voltooide les blijft dan voltooid, en `percent_watched` onthoudt het hoogste percentage. "Markeer als voltooid" stuurt `status: completed`; `status: started` zet het vinkje weer af. Een les wordt niet vanzelf voltooid door ze uit te kijken.
- Na elke update wordt `course_progress` herberekend: `percent_complete` = voltooide lessen / alle lessen, naar beneden afgerond (100 enkel als alles af is), `last_lesson_id` = de laatst bijgewerkte les (voor "Ga verder"), `completed_at` = moment waarop alles af was.
- Komt er een les bij of gaat er een weg in het beheer, dan wordt de voortgang van iedereen in die cursus meteen herberekend; een afgewerkte cursus kan zo weer onder 100% zakken.
- In de catalogus is `percent_complete` `null` zolang een cursist de cursus niet gestart heeft (en zonder login). `GET /lessons/{id}` geeft de eigen `progress` van die les.
- `/me/dashboard` geeft "verder waar je bleef" (de laatst bijgewerkte cursus die niet af is, met de eerstvolgende niet-voltooide les), lessen en minuten geleerd (som van de duur van voltooide lessen), afgewerkte cursussen, en aanbevolen cursussen voor het beleggersprofiel. `active_program`: zie Leertrajecten.
- Het beheer leest voortgang via `/admin/course-progress` en `/admin/lesson-progress` (rollen `admin`, `instructor` en `support`).

### Inloggen en sessies

- `POST /auth/login` en `/auth/register` geven een JWT-access token (15 minuten) en een refresh token (30 dagen). Elke refresh token is een sessie in de tabel `refresh_tokens`; alleen de sha256-hash staat in de database.
- `POST /auth/refresh` roteert: de oude refresh token werkt daarna niet meer.
- `POST /auth/logout` trekt alleen de sessie van die access token in (andere toestellen blijven ingelogd).
- Rollen en status worden bij elke request uit de database gelezen: blokkeren of een rol afnemen werkt meteen. Blokkeren en een nieuw wachtwoord trekken ook alle sessies in.
- Wachtwoorden: scrypt uit Node zelf, minstens 10 tekens (zoals het contract).
- Wachtwoord vergeten en uitnodigingen van een admin gebruiken dezelfde link: `PASSWORD_RESET_URL?token=...`, die de frontend naar `POST /auth/password-reset/confirm` stuurt. Resetlinks zijn 1 uur geldig, uitnodigingen 7 dagen.
- **Rate limiting:** per IP-adres maximaal 10 loginpogingen per minuut, 20 Google-logins per minuut, 10 registraties per uur, 5 resetaanvragen per 15 minuten en 10 resetbevestigingen per 15 minuten. Daarna `429` met `Retry-After`. De tellers staan in het geheugen van het proces: draai je meer dan één API-instantie, stel dan een gedeelde store (Redis) in. Het IP-adres komt uit `X-Forwarded-For`, dus zet de API altijd achter de reverse proxy.
- **Logboek:** elke wijziging door een admin aan gebruikers en beleggersprofielen komt in de tabel `audit_log` (wie, wat, wanneer, IP-adres), te lezen via `GET /admin/audit-log`. Van naam en e-mail staat alleen dát ze wijzigden, niet de waarde. Andere beheerroutes kunnen `audit()` uit `src/lib/audit.ts` gebruiken.
- **Inloggen met Google:** `POST /auth/google` controleert het ID-token met `google-auth-library` (`GOOGLE_CLIENT_ID`; er is geen client secret nodig) en bewaart het Google-ID in `users.google_sub`. Een bestaand account met hetzelfde e-mailadres wordt gekoppeld als Google het adres bevestigd heeft. Was dat adres bij ons nooit bewezen (geen resetlink gebruikt, geen eerdere Google-login), dan vervallen het oude wachtwoord en de open sessies: zo kan niemand vooraf een account aanmaken op andermans adres en later meekijken. Een nieuw account vraagt eerst de versies van voorwaarden en privacy (`422`), en legt dan dezelfde toestemmingen vast als `/auth/register`.
- **Mail:** er is nog geen mailprovider. `LogMailer` schrijft de mails naar het log; vervang hem via `buildApp({ mailer })`.
- **Toestemmingen:** de huidige versies en welke verplicht zijn staan in `src/lib/consents.ts` (nu `terms`, `privacy` en `risk_disclaimer` verplicht, versie `v1`). De tekst van de risicodisclaimer staat in [`docs/juridisch/risicodisclaimer-v1.md`](docs/juridisch/risicodisclaimer-v1.md). Registreren legt voorwaarden en privacy vast; de frontend toont daarna de disclaimer zolang `needs_consent` true is, en stuurt de aanvaarding naar `POST /me/consents`. Elke aanvaarding wordt bewaard met versie en tijdstip.
- Request bodies worden gevalideerd met de schema's uit `openapi.yaml` zelf; de tests controleren elk antwoord tegen het contract.

### Inloggen met Google instellen

De frontend toont de knop met [Google Identity Services](https://developers.google.com/identity/gsi/web/guides/overview) en stuurt de `credential` die Google teruggeeft naar `POST /auth/google`. De backend controleert die token met de publieke sleutels van Google. Er is geen client secret nodig, alleen de client-id.

Eenmalig in Google Cloud (zie ook [Google: client-id aanmaken](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid)):

1. Ga naar [console.cloud.google.com](https://console.cloud.google.com) en maak een project, bv. "Delta Blueprint".
2. Open **Google Auth Platform**. Vul bij **Branding** de appnaam, het support-e-mailadres, het logo en de links naar privacybeleid en voorwaarden in. Kies bij **Audience** "External" en zet de app op "In production" zodra hij live gaat.
3. Bij **Clients**: **Create client**, type **Web application**. Zet bij **Authorized JavaScript origins**:
   `https://dashboard.deltablueprint.nl`, en voor lokaal `http://localhost` en `http://localhost:5173`.
4. Kopieer de **Client ID** (eindigt op `.apps.googleusercontent.com`) en zet hem in `GOOGLE_CLIENT_ID` van de backend én in de frontend (bv. `VITE_GOOGLE_CLIENT_ID`). Hij is niet geheim.

Zonder `GOOGLE_CLIENT_ID` geeft `/auth/google` een `501`; de frontend toont dan "nog niet beschikbaar".

---

### Verkopen: producten, Stripe en Jortt

- **Producten** (`/admin/products`) hebben een prijs **excl. btw** (`price_cents`) en een `vat_percent` (standaard 21). De klant betaalt `price_incl_vat_cents`.
  - `one_time` met `access_days` (bv. 365) geeft zoveel dagen toegang; zonder `access_days` levenslang.
  - `subscription` met `billing_interval` month of year: toegang tot het einde van de betaalde periode, plus 3 dagen speling.
- **Wat een product ontsluit** (`PUT /admin/products/{id}/grants`): een cursus, een leertraject, software (`tool`, met het id uit `GET /admin/software`) of `all_access`.
- **Software** zoals Wave Trade is een eigen tabel; toegang is een enrollment met `target_type: software`. Zo staat alles wat een lid mag op één plek.
- **Betalen:** `POST /checkout/sessions` geeft een Stripe Checkout-link. De webhook verwerkt `checkout.session.completed` (eenmalig) en `invoice.paid` (abonnement, ook verlengingen): hij maakt een bestelling (`orders`) en de inschrijvingen. Events mogen dubbel komen.
- **Jortt:** na elke betaling maakt de backend in Jortt de klant aan (eerste keer) en een factuur met `already_paid`, en verstuurt die. Mislukt dat, dan staat de bestelling op `jortt_status: failed` met de fout; `POST /admin/orders/{id}/jortt` probeert opnieuw. De toegang hangt daar niet van af.
- **Proefaanbod** uit het commerciële voorstel: `npm run seed:proef` (in productie `node dist/cli/seed-proef.js`). Drie cursussen met een lege proefstructuur, het leertraject Delta All-In en vijf producten. Opnieuw draaien slaat bestaande over.

### Betalen per jaar, kwartaal of maand

Een jaarabonnement met `installments_allowed` mag de klant ook per kwartaal (4 termijnen) of per maand (12 termijnen) betalen, voor hetzelfde totaal. Kwartaal en maand gaan via automatische incasso: de klant betaalt de eerste termijn met iDEAL, Bancontact of SEPA en Stripe zet daarmee een incassomachtiging op. Na het eerste jaar loopt elk abonnement per maand door (maandelijks opzegbaar); bij jaar en kwartaal zet de webhook daarvoor een subscription schedule op het abonnement. Zet SEPA Direct Debit, iDEAL en Bancontact aan in Stripe.

Met `embedded: true` geeft `POST /checkout/sessions` een `client_secret` terug voor Stripe Embedded Checkout: het betaalformulier staat dan in de eigen pagina.

## Online zetten (api.deltablueprint.nl)

Voorstel: frontend op `deltablueprint.nl`, API op het subdomein **`api.deltablueprint.nl`**. De API laat standaard `https://deltablueprint.nl` en `https://www.deltablueprint.nl` toe via CORS (`CORS_ORIGINS`).

De backend is één Docker-image plus een PostgreSQL-database.

1. **Database.** Een beheerde PostgreSQL (16 of nieuwer) bij je hostingprovider, of een container naast de API. Noteer de connection string.
2. **Image bouwen en starten.**
   ```bash
   docker build -t delta-backend .
   docker run -d --name delta-api -p 3000:3000 \
     -e DATABASE_URL='postgresql://…' \
     -e JWT_SECRET="$(openssl rand -base64 48)" \
     -e CORS_ORIGINS='https://deltablueprint.nl,https://www.deltablueprint.nl' \
     delta-backend
   ```
   Bij elke start voert de container eerst de nieuwe databasemigraties uit.
3. **DNS en HTTPS.** Een `A`- of `CNAME`-record `api.deltablueprint.nl` naar de server, en een reverse proxy met TLS (Caddy, Nginx, Traefik, of wat het hostingplatform zelf doet) die naar poort 3000 doorstuurt.
4. **Eenmalig seeden.** Draai vanaf een laptop met deze repo, met `DATABASE_URL` naar de productie-database: `npm run db:seed`. Dat zet de rollen en beleggersprofielen klaar en is veilig om te herhalen. Maak daarna de eerste admin met `npm run admin:create` (zie "Eerste admin aanmaken").
5. **Controleren.** `https://api.deltablueprint.nl/health` geeft `{"status":"ok"}`. Documentatie staat op `/docs`.

Platforms als Railway, Render, Fly.io of een VPS met Coolify bouwen rechtstreeks uit deze repo via de `Dockerfile`; zet daar dezelfde omgevingsvariabelen.

| Variabele | Verplicht | Uitleg |
| --- | --- | --- |
| `DATABASE_URL` | ja | PostgreSQL-connection string |
| `JWT_SECRET` | ja in productie | Lange willekeurige string |
| `RATE_LIMIT_ENABLED` | nee | Standaard `true`; alleen voor tests uitzetten |
| `CORS_ORIGINS` | nee | Komma-gescheiden frontends; standaard localhost en deltablueprint.nl |
| `PASSWORD_RESET_URL` | nee | Frontendpagina voor reset- en uitnodigingslinks; standaard `https://deltablueprint.nl/wachtwoord-instellen` |
| `MAIL_FROM` | nee | Afzender van mails |
| `CERTIFICATE_VERIFY_URL` | nee | Verificatiepagina voor certificaten in de frontend; standaard `https://deltablueprint.nl/certificaat` |
| `GOOGLE_CLIENT_ID` | nee | Client-ID voor inloggen met Google, dezelfde als in de frontend; leeg = uit (`501`) |
| `PORT` | nee | Standaard 3000 |
| `LOG_LEVEL` | nee | Standaard `info` |
| `VIDEO_PROVIDER` | voor video-uploads | `bunny`; leeg in productie = geen uploads (503) |
| `BUNNY_STREAM_LIBRARY_ID`, `BUNNY_STREAM_API_KEY`, `BUNNY_STREAM_TOKEN_KEY`, `BUNNY_STREAM_READONLY_API_KEY` | bij `VIDEO_PROVIDER=bunny` | Zie [Video's](#videos-bunny-stream) |
| `VIDEO_PLAYBACK_TTL`, `VIDEO_UPLOAD_TTL` | nee | Geldigheid in seconden van afspeel-URL (standaard 7200) en upload-ticket (86400) |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | later | Voor betalingen |
