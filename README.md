# LEVER_TAG

Shows what is in a music folder, plays it at one loudness, finds duplicates and tags tracks.

![The LEVER_TAG window: a list of tracks with tempo, key, loudness and tags, one track playing, and its details at the side.](media/main.png)

## What it does and why

A folder of finished and half-finished music is hard to see into. Which of these is the master? How fast is it, and in what key? Is this the same piece as that one under an older name? Which tracks would suit a calm documentary scene? Answering those by hand means opening files one at a time and keeping notes somewhere else.

LEVER_TAG does that looking for you, so you can get back to the music:

1. **It lists what is in your folders.** Point it at a folder and it works out which files are tracks, which are masters or premasters, and which folders hold stems. It reads tempo from file names when it is there.
2. **It plays everything at one loudness.** A quiet premaster and a loud master can be compared fairly. One button turns this off.
3. **It finds duplicates.** It compares the sound itself, so the same recording is found whatever the files are called, and across WAV and AIFF. It also points out files that are probably the same piece.
4. **It tags your tracks.** Tempo, key, loudness, true peak and length are measured on your computer. Genre, moods, instruments, use cases, scenes and a short description come either from AI, using your own key, or from you, by hand. The table saves as CSV or JSON.

The tags use a fixed list of words made for sync and library music, so every track is described in the same terms.

It only reads your music. It never renames, moves, changes or deletes your files, and it does not write tags into them.

## What it needs

- **macOS 13 or later**, on Apple-silicon or Intel Macs. The Mac download is built and start-tested automatically; it has not yet been used by a person from the download.
- **Windows 10 or 11**, 64-bit. The Windows download is built and start-tested automatically; it has not yet been used by a person on Windows.
- Nothing else. The downloads carry everything they need.
- Optional: a Google Gemini API key, only if you want AI to describe your tracks.

During development the program was run from its source on macOS, and tested end to end on Linux with a stand-in for the AI service.

## Install

### macOS

1. Download `lever-tag-mac.zip` and open it. You get `LEVER_TAG` and a `README.txt`.
2. Move `LEVER_TAG` into your Applications folder.
3. Open it from there.

### Windows

1. Download `lever-tag-windows.zip`.
2. Unzip it first: right-click the zip and choose "Extract All". Do not run the program from inside the zip.
3. Put the `lever-tag` folder anywhere you like, for example in Documents. There is no installer and it needs no administrator rights.
4. Open the folder and double-click `LEVER_TAG.exe`.

### The security warning

The first time you open LEVER_TAG, your system warns you. This is expected. Leverware programs are not signed with a paid developer certificate, because such a certificate would name its holder. Instead, the source is open for anyone to read, and the SHA-256 checksum of each download is on the release page so you can check that your copy is the published one.

To open it anyway:

- **macOS:** try to open LEVER_TAG once and close the warning. Then open System Settings, go to Privacy & Security, scroll down to Security and choose "Open Anyway". Confirm with your password or Touch ID. After that it opens normally.
- **Windows:** in the blue "Windows protected your PC" window, choose "More info", then "Run anyway".

You do not need to switch off your system's protection, and you should not.

### Removing it

- **macOS:** put LEVER_TAG in the Trash. To remove what it remembers as well, delete the folder `Library/Application Support/Leverware/lever-tag` inside your home folder.
- **Windows:** delete the `lever-tag` folder. To remove what it remembers as well, press Windows+R, type `%APPDATA%\Leverware` and delete the `lever-tag` folder there.

That folder is the only place LEVER_TAG writes to: your list of folders, what was measured and tagged, the AI key if you saved one, and the window size. Temporary WAV copies of AIFF files, made for playback, go to the system's temporary folder and are removed when the program closes.

## How to use it

The most common case: press **Add a folder**, choose a folder of music, then press `>` beside a track to hear it.

- **Add a folder** picks a folder of music. You can add several. **Look again** reads them again after you have changed files.
- **Measure** works out tempo, key, loudness, true peak and length. This happens on your computer, is free, and needs no internet. With nothing ticked it measures every track that has not been measured yet; tick tracks to measure only those.
- **Play** any row with its `>` button, or press space to pause. A track that has not been measured is measured first, which takes a few seconds, so the loudness is right from the first note. The **Same loudness** button turns the matching off and on; the words beside it say how far the track is being turned up or down.
- **Find duplicates** reads every file once (later runs are quick) and lists files with exactly the same sound, and files that are probably the same piece: the same length, with a similar name or the same tempo. A track's own master and premaster are not listed against each other. Listen, use **Show in folder**, and tidy up yourself. **These are different** makes a group stop appearing.
- **Describe with AI** describes tracks. With nothing ticked it describes every track that has no tags yet. Before anything is sent, the window says what will go where, and waits for you to press **Send to Google**.
- **Tag by hand** needs no key and no internet. Press a track's name, then **Tag by hand**, or **Change tags** to correct what the AI wrote. You pick from the same lists the AI has to use, so every track is described in the same words.
- **Save table** saves one row per track as CSV (for Excel, Numbers or Google Sheets) or JSON.
- Press a track's name to see everything about it. Escape closes whatever is open, or stops a job that is running.

### Using AI with your own key

Describing uses Google's Gemini, because it is a model that can listen to audio.

1. Make a key at <https://aistudio.google.com/apikey>.
2. In LEVER_TAG press **Add an AI key**, paste it, press **Ask Google which models this key can use**, choose a model and save.

What you should know:

- **What is sent.** For each track you choose: a mono, low-quality copy of the audio made for this purpose, the track's name, and its length. Tracks over six minutes are sent as three excerpts. It goes to Google's Gemini service and nowhere else. Checking a key sends only the key, to Google.
- **Cost.** Google bills the account the key belongs to. LEVER_TAG takes nothing. Audio is counted by its length; with the Flash models a three-minute track has cost well under one US cent, and free keys have a daily limit. Prices change, so check Google's price list for the model you pick.
- **Where the key is kept.** In one file in LEVER_TAG's own data folder, readable only by your user account. On Windows it is also encrypted by the system. It is never written to your music folders or to a saved table.
- Nothing is sent at start-up or in the background. There is no account, no tracking and no update check.

## Known limits

- Neither download has been used by a person yet. Both are built and start-tested automatically. Please report what you find.
- AI description has been tested against a stand-in for Google's service, not yet with a real key.
- The tags are built for sync and library work. The lists of words, and the instruction given to the AI, describe music the way a music supervisor searches for it: the use cases are all media uses, and the genres lean toward production music. Contemporary classical, choral and regional styles have few words of their own. The lists cannot be changed from the window yet; they are the files in `vocab/`.
- Only Google Gemini is supported for AI, because describing needs a model that accepts audio.
- Tags are kept in LEVER_TAG's own list. They are not written into your audio files.
- Tagging by hand is one track at a time.
- A single file over 600 MB is not measured.
- Tempo and key are estimates. Where the measurement is unsure, or disagrees with the AI or the file name, the track is marked "has notes" and its details say why.
- The interface is in English only.

## Made with AI

This program was made with AI by a working composer and producer for their own use, and is shared so others can use and improve it. It is provided as is; keep backups of your projects.

## Bugs and ideas

Use the Issues page: <https://github.com/leverware/lever-tag/issues>

## For people who want to change it

LEVER_TAG is an Electron app in plain JavaScript, with no build step and nothing to install at run time.

```
npm ci
npm start
npm test
```

| Path | Role |
| --- | --- |
| `main.js` | Main process: every disk and network action, one `ipcMain.handle` each. |
| `preload.js` | The only bridge to the window. |
| `renderer/` | The window: sections, table, player, second views. Decodes audio with the browser engine. |
| `renderer/fonts/` | Fragment Mono, the typeface, with its licence. |
| `lib/scan.js` | Read-only folder scanner. |
| `lib/dsp.js` | Tempo, key, LUFS, true peak. Runs in a Web Worker and in Node. |
| `lib/tagger.js` | Prompt, word-list checks, merge rules and the Gemini request. |
| `lib/fingerprint-worker.js`, `lib/duplicates.js` | Audio fingerprints and duplicate grouping. |
| `lib/audioconv.js` | AIFF to WAV in memory, for playback and decoding. |
| `lib/library.js`, `lib/keystore.js`, `lib/export.js` | Saved state, the AI key, CSV and JSON. |
| `vocab/` | The fixed lists of words used for tags. |
| `build/` | The icon, the build scripts and the short README that goes into each download. |
| `test/` | `npm test`, using Node's built-in test runner. |

To build the downloads yourself: `bash build/build-mac.sh` on a Mac, or `powershell -ExecutionPolicy Bypass -File build\build-windows.ps1` on Windows. Both need Node.js 22. Starting the program with `--self-test` makes it load its window, check itself and quit, with exit code 0 when all is well.

The window follows the Leverware design language, version 2. Its two colours are ink blue `#1D2430` and ice `#D3E6F8`, set in the first lines of `renderer/style.css` and as the window background in `main.js`.

To add another AI service, give `lib/tagger.js` a second function with the same shape as `geminiTag`. The service must accept audio.

## Licence

Apache License 2.0. See `LICENSE` and `NOTICE`. More Leverware programs: <https://leverware.org>
