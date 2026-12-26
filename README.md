# NoxGet

Desktop TIDAL client for Windows that lets you browse catalogs and save music to your computer as real lossless FLAC files with tags and artwork ready for any player.

## Download

Grab the Windows installer (`.exe`) from the [Releases](https://github.com/OneNoxTi/NoxGet/releases) page.

## Why NoxGet

- **Clean catalog browsing** — Search artists, albums, and tracks from a single bar. Artist pages group releases into Albums, EPs, Singles, and Fans Also Like, collapsing duplicate editions so you don't have to scroll past three copies of the same album
- **Verified FLAC quality** — Streaming apps often label a 16-bit album as Max. NoxGet downloads lossless FLAC streams (16-bit CD and 24-bit Hi-Res) and updates badges and filenames using the actual bit depth and sample rate of the downloaded files. Releases with mixed track qualities are clearly marked (`24-96#`)
- **Ready for your music library** — Automatically embeds Vorbis tags (title, artist, album, track/disc numbers, year or full date, ISRC, UPC, copyright, URL) and cover art into every FLAC file. Customize folder and track naming templates with multi-disc (`CD1`/`CD2`) subfolders and choose embedded or external cover art resolution (Original or custom pixel limit)
- **Reliable downloads** — Download full albums or individual tracks through a paced queue designed to avoid rate limits. Interrupted downloads keep finished tracks and resume only the missing ones, and releases already in your library are skipped automatically
- **Built for daily use** — Home screen keeps your last 25 opened artists one click away, download history tracks completed and incomplete releases per track, and your TIDAL login persists between launches

## Requirements

- Windows 10 or 11 (64-bit)
- A TIDAL account (a lossless subscription tier is required to download FLAC)
- Node.js 20+ (only if running or building from source)

## Running from source

```bash
npm install
npm start
```

### Other scripts

```bash
npm run dev    # Launch with DevTools
npm run build  # Build the Windows NSIS installer (.exe) into dist/
```

## Configuration

Sign-in works through the browser-based TIDAL device flow, with your session stored under the Electron `userData` directory (encrypted via OS credential storage when available).

If you prefer to use your own TIDAL OAuth credentials, pass them via environment variables instead of committing secrets into `tidalConfig.json`:

- `TIDAL_CLIENT_ID`
- `TIDAL_CLIENT_SECRET`
- `TIDAL_REDIRECT_URI` (optional, defaults to `http://127.0.0.1:53682/callback`)

Keep the tracked `tidalConfig.json` free of personal credentials.

## Disclaimer

NoxGet is an unofficial desktop client and is not affiliated with or endorsed by TIDAL. Make sure your use complies with TIDAL's terms of service and applicable copyright laws in your region.

## License

[MIT](LICENSE)
