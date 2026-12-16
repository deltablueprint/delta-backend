# Prototypes

Klikbare HTML-prototypes van het Delta Blueprint leerplatform. Ze zijn een **ontwerpreferentie voor de frontend**: hoe schermen eruitzien, welke onderdelen erop staan en hoe je van het ene naar het andere scherm gaat.

| Prototype | Bestand |
| --- | --- |
| Cursistenomgeving (dashboard, catalogus, cursus en lesspeler, rentes-op-rentes, profiel) | [`cursist/index.html`](cursist/index.html) |
| Beheerpaneel (overzicht, gebruikers, cursussen, modules, lessen, media, programma's, producten, inschrijvingen, voortgang) | [`beheer/index.html`](beheer/index.html) |

Openen: download het bestand en open het in een browser. Alles staat in één bestand; alleen het lettertype komt van Google Fonts.

## Wat ze wel en niet zijn

- De echte frontend bouwt Pieter in een aparte repo. Deze bestanden worden niet uitgerold en zijn geen code om over te nemen.
- **[`openapi.yaml`](../../openapi.yaml) blijft de bron van waarheid voor data**: veldnamen, types, verplichte velden, enums en endpoints. De data in de prototypes is voorbeeldtekst en kan afwijken van het contract. Bij twijfel geldt het contract.
- Mist een scherm uit het prototype een veld of endpoint in het contract? Pas dan het contract aan via een pull request, zoals beschreven in de [hoofd-README](../../README.md#4-het-contract-wijzigen).
- Welke endpoints bij welk scherm horen, staat in de [hoofd-README](../../README.md#3-conventies-in-het-contract).
