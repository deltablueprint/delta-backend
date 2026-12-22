# Marktsentimentmeter (`GET /market/sentiment`)

Dezelfde indicator als de meter in app.deltablueprint.nl (`www/app/template.html` op TransIP, functie `buildMarket`). Eigen indicator, niet de formule van VectorVest.

## Data

Dagelijkse slotkoersen (ongeveer 1,5 jaar, minstens 260 handelsdagen) van:

- `SPY`, `QQQ`, `IWM`
- `^VIX`, `^VIX3M`
- `HYG`, `IEF`
- de 11 sectorfondsen `XLK XLF XLV XLY XLP XLE XLI XLB XLU XLRE XLC`

Bron in de app: Yahoo Finance (chart-API, interval 1d). Alle reeksen worden uitgelijnd op de handelsdagen van SPY; een ontbrekende dag krijgt de laatst bekende slotkoers.

## Onderdelen (score per onderdeel tussen -1 en +1)

`clamp(x)` = begrens tot [-1, 1]. `MA50(i)` = gemiddelde slot van de laatste 50 dagen t/m dag i.

| Onderdeel | Gewicht | Berekening |
| --- | --- | --- |
| Trend S&P 500 (`SPY`) | 2 | Tel n van: slot > MA50, MA50 > MA200, MA50 > MA50 van 5 dagen eerder. Score = (2n − 3) / 3 |
| Trend Nasdaq 100 (`QQQ`) | 1 | idem |
| Trend small caps (`IWM`) | 1 | idem |
| Breedte | 1,5 | `up` = aantal sectoren met slot > MA50, `tot` = aantal sectoren met data. `clamp((up/tot − 0,5) × 2,5)` |
| Angst (VIX) | 1,5 | `lvl = clamp(1 − 2(VIX − 15)/15)`, `ts = VIX/VIX3M`, `term = clamp(1 − 2(ts − 0,85)/0,2)` (valt terug op `lvl` als VIX3M ontbreekt). Score = (lvl + term)/2 |
| Momentum S&P 500 | 1 | Op SPY: RSI(14, Wilder) en MACD(12, 26). Som van ±1 voor RSI > 50, MACD > 0, MACD > MACD van 5 dagen eerder, gedeeld door 3 |
| Risicobereidheid | 1 | `r = (XLY/XLP) / MA50(XLY/XLP) − 1`. `clamp(r / 0,02)` |
| Krediet | 1 | `r = (HYG/IEF) / MA50(HYG/IEF) − 1`. `clamp(r / 0,01)` |

EMA's voor MACD starten op de eerste slotkoers; RSI gebruikt Wilder-smoothing (`avg += (x − avg)/14`).

**Totaal:** `score = round(50 + 50 × Σ(gewicht × deelscore) / Σ(gewicht))`, alleen over onderdelen met een geldige waarde. Bereken pas vanaf dag 210 (zodat MA200 bestaat).

## Zones

| Score | `zone` | Frontend |
| --- | --- | --- |
| < 40 | `bear` | Bear |
| 40 – 49 | `weak` | Zwak |
| 50 – 59 | `recovery` | Herstel |
| ≥ 60 | `bull` | Bull |

## Bevestigd signaal

Loop door de dagen. Begintoestand: `up` als de eerste score ≥ 60, `down` als ≤ 40, anders `none`. Een signaal wisselt naar `up` na 2 opeenvolgende dagen met score ≥ 60, naar `down` na 2 opeenvolgende dagen met score ≤ 40. `since` is de tweede van die twee dagen.

## Cache

Hoogstens elke 15 minuten opnieuw ophalen en rekenen; tussendoor het laatste resultaat teruggeven. Lukt ophalen niet en is er nog geen resultaat: `503`.
