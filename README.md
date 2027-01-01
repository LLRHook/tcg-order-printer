# TCG Order Printer

A Chrome extension for TCGplayer sellers. One click on an order page prints the **official packing slip and a matching 4×6 address label** straight to your label printer, with no print dialog, no saving files and no copying addresses.

## How it works

1. Open an order in the TCGplayer Seller Portal and click **Print both** next to *Packing Slip*.
2. The extension triggers TCGplayer's own **Print Default** export and captures the PDF in memory.
3. The local [print helper](https://github.com/LLRHook/tcg-order-printer-helper) checks the slip is for that exact order, lays out an address label with your return address, and prints both.

Clicking twice never double-prints the same click, and a slip for a different order is refused.

## Setup

1. Install the extension. The setup page opens and checks for the print helper. You can reopen it from **Setup** in the toolbar popup.
2. Install the print helper (macOS):
   ```sh
   git clone https://github.com/LLRHook/tcg-order-printer-helper.git
   cd tcg-order-printer-helper
   ./install.sh
   ```
3. In the wizard, pick your label printer, enter your return address and paste the extension ID shown on the setup page.
4. Restart the browser and reopen **Setup**, or choose **Check connection**. A reply confirms the helper is reachable. It doesn't test physical printing. The toolbar popup makes the same check when it opens and shows your last print result.

### Optional demo

Choose **Demo (optional)** on the setup page to try a fictional order. Change **Sample scenario** to compare the order IDs on the slip and label. Each selection starts over with fictional history. No printer, seller account or helper is required. The rehearsal never opens an order, reads print history, contacts the helper or submits a job.

The extension skips a new click for the same order and PDF up to and including 15 seconds after a successful print. A skipped click doesn't extend that window. Replaying an already handled click is a separate check against up to 128 recent requests kept for at most five minutes.

A changed PDF or a later click can pass these checks. The helper still checks the actual PDF, order and queue. The rehearsal illustrates a mismatched slip using two fictional IDs and shows a sample helper response for an unresolved job.

Works in Chrome, Edge, Brave, Arc, Vivaldi, Chromium and Helium on macOS with any CUPS printer that takes 4×6 labels (tested on a Munbyn RW403B).

### Plan an export with page counts

Open **Plan a batch** at the end of **Printer setup**, or open `batch.html` from a
local copy of this repository. The planner uses no extension APIs, seller pages
or printer connections. Try these three inputs.

| Slip pages per order | Suggested exports for Print Both | 4×6 sheets |
| --- | --- | --- |
| `60 4` | One export of 64 native slip pages | 66 |
| `60 5` | Two exports, one complete order each | 61 then 6 |
| `65` | Stop and review the single order | 66 estimated, no export plan |

The 64-page input limit belongs to the separate **Print Both** bundle. The
original TCG Order Printer helper can accept larger exports. This planner leaves
both printing policies intact. It preserves order and never recommends cutting
an individual order in half. The checklist shows where each address label falls
in the resulting output. Numbers refer to first appearance, without order IDs.

To use counts from an actual export, run the updated helper on your Mac.

```sh
H="$HOME/Library/Application Support/TCGOrderPrinter/runtime/bin/python"
"$H" -m tcg_order_printer_helper plan "slips.pdf" --save "batch.json"
```

Choose **Open plan JSON** and select the new file. Both helpers use
`tcg-slip-plan/v1`. The document contains counts per order, the two page totals
and an interleaving flag. If an order's pages are separated in the input,
request a fresh export of that group of complete orders. Manual edits clear the
page-order check. **Save counts** downloads only this data. Plans support up
to 5,000 orders and 256 KiB. No plan can confirm address fit, printer stock or
physical delivery.

## Privacy

Order data stays on your computer. See [PRIVACY.md](PRIVACY.md).

## Development

```sh
npm test              # unit tests (node:test)
npm run e2e           # browser test against the installed helper (prints nothing)
npm run package       # dist/tcg-order-printer-<version>.zip for the Chrome Web Store
```

Load the folder unpacked at `chrome://extensions` (Developer mode). The manifest `key` pins the development ID to `pidblibebfmenlpcbnajfcdoikdldhgj`; the package script strips it because the Web Store assigns its own ID.

| File | Role |
|------|------|
| `pdf-bridge.js` | Main-world script that captures the PDF bytes from TCGplayer's own export |
| `content.js` | Adds the button, drives the native export, relays the PDF |
| `background.js` | Validates the sender and order, talks to the native helper |
| `setup.html`, `rehearsal.js` | First-run setup with a connection check, and the optional demo |

## Issues

Bug reports and feature requests: [GitHub issues](https://github.com/LLRHook/tcg-order-printer/issues). Please never attach real packing slips: they contain buyer addresses.

## License

MIT. Not affiliated with or endorsed by TCGplayer.
