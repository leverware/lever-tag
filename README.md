# LEVER_TAG

Tags your tracks for sync and library work, using Google's Gemini with your own key.

![The LEVER_TAG window: a list of tracks with tempo, key, genre and moods, and one track's tags at the side.](media/main.png)

## What it does and why

Pitching music for film, television and libraries means describing every track: genre, moods, instruments, what kind of scene it suits, tempo, key, and a sentence a music supervisor can read in two seconds. Writing that for a whole catalogue takes days that could go into the music.

LEVER_TAG does one thing: you give it tracks, and it gives them back described.

1. **It listens.** A small copy of each track goes to Google's Gemini, using your own key. Gemini describes what it hears: genre, subgenres, moods, emotions, instruments, vocals, energy, use cases, scenes and a short description.
2. **It keeps the words consistent.** The AI must choose from fixed lists of words made for sync and library music, so every track is described in the same terms and a search for "tense" finds all of them.
3. **It measures what can be measured.** Tempo and key are worked out on your own computer, not guessed by the AI.
4. **You stay in charge.** Listen, read what came back, and change anything that is wrong.
5. **The tags go where you need them.** Save a table (CSV or JSON) for a library's bulk upload, make tagged copies of the tracks, or write the tags into your own files.

Your files are only read, with one exception that you have to ask for twice: "Write tags into your files".

## What it needs

- **macOS 13 or later**, on Apple-silicon or Intel Macs. This version has been used by its maker on a Mac, including tagging with a real Gemini key.
- **Windows 10 or 11**, 64-bit. The Windows download is built and start-tested automatically. Its maker works on a Mac and has not been able to use it on Windows. If you try it, please report what happens, good or bad.
- Nothing else. The downloads carry everything they need.
- A Google Gemini API key of your own. Making one is free; Google bills heavier use. See "Your own key" below.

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

The first time you open LEVER_TAG, your system warns you that it cannot check who made it. The warning is your system doing its job. Apple and Microsoft remove it only for programs signed with a paid developer certificate, and Leverware programs are free and not signed that way.

What you can check instead:

- The source is open. Anyone can read what the program does, or build it themselves.
- The SHA-256 checksum of each download is on the release page, so you can confirm that your copy is the published one.

If you would rather not open an unsigned program, that is a reasonable choice.

To open it:

- **macOS:** try to open LEVER_TAG once and close the warning. Open System Settings, go to Privacy & Security, scroll down to Security and choose "Open Anyway". Confirm with your password or Touch ID. After that it opens normally.
- **Windows:** in the blue "Windows protected your PC" window, choose "More info", then "Run anyway".

You do not need to switch off your system's protection, and you should not.

### Removing it

- **macOS:** put LEVER_TAG in the Trash. To remove what it remembers as well, delete the folder `Library/Application Support/Leverware/lever-tag` inside your home folder.
- **Windows:** delete the `lever-tag` folder. To remove what it remembers as well, press Windows+R, type `%APPDATA%\Leverware` and delete the `lever-tag` folder there.

That folder is where LEVER_TAG keeps its own things: your list of tracks, their tags, the AI key and the window size. Temporary WAV copies of AIFF files, made for playback, go to the system's temporary folder and are removed when the program closes. Tables and tagged copies go only where you choose, and your own files are written to only by "Write tags into your files".

## How to use it

The most common case:

1. Press **Add your AI key** and paste your Gemini key. This is done once.
2. Press **Add tracks** or **Add a folder**, or drop files or a folder on the window. With a folder, choose what to leave out.
3. Press **Tag with AI**. The window says what will be sent and waits for you to press **Send to Google**.
4. Press a track's name to read its tags, and `>` to listen. **Change tags** corrects anything.
5. Press **Save tags**.

More detail:

- **Add a folder** finds every audio file in it, however deep, and then asks what to leave out. Type the words you use for stems, premasters or alternate versions, such as `stems, premaster, PM`, and files with those words in their name or folder are left out; the window shows how many before anything is added. A word counts where it starts a word in the name, so `PM` leaves out `Song PM.wav` but not `Song 120bpm.wav`. Leave the box empty to add everything. Your words are remembered. Files picked one by one are added as they are.
- **Tag with AI** with nothing ticked tags every track that has no tags yet. Tick tracks to tag only those, or to tag them again. A bar and a line of words show which track is in hand and what is happening to it. **Stop** ends the run after the track in hand.
- A tempo written in a file name, such as `Low Tide 113bpm.wav`, is trusted over the measurement.
- **Change tags** offers the same lists of words the AI chooses from, plus scenes and the description in your own words. **Write tags by hand** does the same for a track the AI has not tagged.
- **Take off the list** removes ticked tracks from the list. Their files are not touched, and adding them again brings their tags back.
- The list and the tags are remembered between runs. Escape closes whatever is open, or stops a job.

### Saving the tags

**Save tags** applies to the ticked tracks, or to every track shown. It offers three things:

- **A table.** CSV opens in Excel, Numbers and Google Sheets and suits bulk uploads to libraries. JSON is for other programs. One row per track; lists inside a cell are separated by semicolons.
- **Tagged copies.** A copy of each track with the tags inside it goes into a folder you pick. Your own files are only read. A file with the same name already in that folder is never replaced.
- **Into your files.** The tags are written inside your own files. The window first says exactly what will change and waits for **Write tags into N files**.

Tags can be written into WAV, AIFF, MP3 and FLAC files. The sound is never decoded or re-encoded: the file is rebuilt with the tags added, the sound in the new file is compared with the original byte for byte, and only then is it kept.

| Tag | MP3, WAV, AIFF (ID3) | FLAC | WAV also (INFO) |
| --- | --- | --- | --- |
| Genre | `TCON` | `GENRE` | `IGNR` |
| Tempo | `TBPM` | `BPM` | |
| Key, as `Am` or `F#` | `TKEY` | `INITIALKEY` | |
| Moods | `TXXX:MOOD` (and `TMOO` in a v2.4 tag) | `MOOD` | |
| Description | `COMM` | `COMMENT`, `DESCRIPTION` | `ICMT` |
| Keywords | `TXXX:KEYWORDS` | `KEYWORDS` | `IKEY` |
| Subgenre, emotions, energy, tempo feel, instruments, lead instrument, vocals, use cases, scenes, dynamics, Camelot | `TXXX` with that name | a line with that name | |

A genre, tempo, key, mood or comment already in the file is replaced. Title, artist, artwork and everything else are kept.

### Your own key

Tagging uses Google's Gemini, because it is a model that can listen to audio.

1. Make a key at <https://aistudio.google.com/apikey>, signed in with a Google account.
2. In LEVER_TAG press **Add your AI key**, paste it and save. **Ask Google which models this key can use** checks the key and lets you pick another model.

What you should know:

- **What is sent.** For each track you choose: a mono, low-quality copy of the audio made for this purpose, the track's name as taken from the file name, and its length. With them go the fixed instructions and word lists that tell Gemini how to answer. Nothing else is sent: no file paths, no other tags, and not the measured tempo or key. Tracks over six minutes are sent as three excerpts. It goes to Google's Gemini service and nowhere else. Checking a key sends only the key, to Google.
- **Check which kind of key you use.** Google treats what you send differently depending on the key. Under Google's Gemini API terms as read on 28 December 2026: with a free key, Google may use what you send to improve its products, and human reviewers may hear it. With a key on a Google Cloud project that has billing switched on, Google says it does not use it that way. For people in the EEA, Switzerland and the UK, Google says the paid rules apply to free keys too. These terms change and this is not legal advice. Read them yourself before you send unreleased or client music: <https://ai.google.dev/gemini-api/terms>
- **Send only music you are allowed to share.** A copy of the audio leaves your computer. For client work, co-written tracks and anything under an agreement, make sure the other people and the agreement allow that before you tag it.
- **Cost.** Google bills the account the key belongs to. LEVER_TAG takes nothing. Free keys have a daily limit. Prices depend on the model and change, so check Google's price list for the model you pick.
- **Where the key is kept.** In one file in LEVER_TAG's own data folder, readable only by your user account. On Windows it is also encrypted by the system. It is never written into your tracks or into a saved table.
- Nothing is sent at start-up or in the background. There is no account, no tracking and no update check.

## Known limits

- The Windows download has been built and start-tested automatically, but has not been used by its maker. Reports are welcome.
- Written tags were read back with ffprobe. Which fields a given library, player or DAW shows has not been checked program by program. The named fields (`TXXX`) are shown by tag editors and ignored by most players.
- The tags are built for sync and library work. The lists of words, and the instruction given to the AI, describe music the way a music supervisor searches for it: the use cases are all media uses, and the genres lean toward production music. Contemporary classical, choral and regional styles have few words of their own. The lists cannot be changed from the window yet; they are the files in `vocab/`.
- The AI can be wrong. Read what it wrote before you send it to anyone.
- Tags cannot be written into M4A and OGG files; those go into a table only. Very large WAV files in the RF64 format, and MP3 files with a very old kind of tag (ID3v2.2), are left as they are, and the window says so.
- "Write tags into your files" cannot be taken back from inside LEVER_TAG. Use tagged copies if you want your files left exactly as they are.
- Only Google Gemini is supported, because tagging needs a model that accepts audio.
- A single file over 600 MB is not tagged.
- Tempo and key are estimates. Where the measurement is unsure, or disagrees with the AI or the file name, the track's details say so.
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
| `lib/files.js` | Finds the audio in what was picked or dropped. Read-only. |
| `lib/dsp.js` | Tempo and key, measured on the computer. Runs in a Web Worker and in Node. |
| `lib/tagger.js` | Prompt, word-list checks, merge rules and the Gemini request. |
| `lib/tagwrite.js` | Writes tags into WAV, AIFF, MP3 and FLAC without touching the sound. |
| `lib/export.js` | The CSV and JSON table, and the fields that go into a file. |
| `lib/audioconv.js` | AIFF to WAV in memory, for playback and decoding. |
| `lib/library.js`, `lib/keystore.js` | Saved state and the AI key. |
| `vocab/` | The fixed lists of words used for tags. |
| `build/` | The icon, the build scripts and the short README that goes into each download. |
| `test/` | `npm test`, using Node's built-in test runner. |

To build the downloads yourself: `bash build/build-mac.sh` on a Mac, or `powershell -ExecutionPolicy Bypass -File build\build-windows.ps1` on Windows. Both need Node.js 22. Starting the program with `--self-test` makes it load its window, check itself and quit, with exit code 0 when all is well.

The window follows the Leverware design language, version 2. Its two colours are ink blue `#1D2430` and ice `#D3E6F8`, set in the first lines of `renderer/style.css` and as the window background in `main.js`.

To add another AI service, give `lib/tagger.js` a second function with the same shape as `geminiTag`. The service must accept audio.

## Licence

Apache License 2.0. See `LICENSE` and `NOTICE`. More Leverware programs: <https://leverware.org>
