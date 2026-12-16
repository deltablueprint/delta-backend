# Prototype beheerpaneel

Klikbaar HTML-prototype van het beheerpaneel van het Delta Blueprint leerplatform: overzicht, gebruikers, cursussen, modules, lessen, media, programma's, producten, inschrijvingen en voortgang. Het is een **ontwerpreferentie**: welke lijsten, velden en acties het beheer nodig heeft.

Bestand: [`beheer/index.html`](beheer/index.html). Download het en open het in een browser. Alles staat in één bestand; alleen het lettertype komt van Google Fonts.

## Wat het wel en niet is

- De echte frontend bouwt Pieter in een aparte repo. Dit bestand wordt niet uitgerold en is geen code om over te nemen.
- **[`openapi.yaml`](../../openapi.yaml) blijft de bron van waarheid voor data**: veldnamen, types, verplichte velden, enums en endpoints. De data in het prototype is voorbeeldtekst en kan afwijken van het contract. Bij twijfel geldt het contract.
- Mist een scherm uit het prototype een veld of endpoint in het contract? Pas dan het contract aan via een pull request, zoals beschreven in de [hoofd-README](../../README.md#4-het-contract-wijzigen).
- Welke endpoints bij welk scherm horen, staat in de [hoofd-README](../../README.md#3-conventies-in-het-contract).
