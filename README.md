# InspectIQ

Compares an apartment at move-in and move-out. A property manager records the move-out on a phone, reviews
what changed at a desk, and exports a report. AI suggests a label for anything that got worse. The manager
makes the final call.

Work in progress. So far the repository holds the shared data model, the comparison rules and a starter server.

## Run it

Needs Node.js 24, or 26 and newer.

```
npm install
npm start
```

Then open http://localhost:5180. Only this computer can connect.

To use a phone on the same Wi-Fi, run `npm run share` instead and open the address it prints. There is no
sign-in, so anyone on that network can open it while it runs.

## Check it

```
npm test
npm run test:browser   # opens and prints a report with Google Chrome, which must be installed
npm run typecheck
npm run lint
```
