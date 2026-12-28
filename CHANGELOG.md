# Changelog

## 0.2.2 - 2026-12-28

Wording only. The program works as in 0.2.0.

- The "Send to Google" window now says that Google handles audio differently for free and paid keys, and where to read Google's terms. This is the place where it matters.
- New, in that window and in the README: send only music you are allowed to share.
- The "Send to Google" window no longer gives a figure for what tagging costs.

## 0.2.1 - 2026-12-28

Wording only. The program works as in 0.2.0.

- New: the README and the "AI key" window say that Google handles audio differently for free and paid keys, and where to read Google's terms before sending unreleased music.
- The security warning is explained more plainly: what it means, and what you can check instead.
- Said plainly: this version has been used by its maker on a Mac, with a real Gemini key. The Windows download is built and start-tested automatically and has not been used by its maker.
- The README no longer gives a figure for what tagging costs. Google's price list is the place to look.
- The Mac download is now built on the publisher's Mac; the Windows download is still built on GitHub.

## 0.2.0 - 2026-12-27

LEVER_TAG now does one thing: it tags tracks for sync and library work. Everything that was not part of that has been taken out.

Added

- Tags can leave the program three ways: a CSV or JSON table, tagged copies of the tracks in a folder you pick, or inside your own WAV, AIFF, MP3 and FLAC files. The sound is never re-encoded, and is compared byte for byte after every write.
- Tracks are added by picking files, picking a folder, or dropping either on the window. With a folder, you say in your own words what to leave out, such as stems or premasters, and see the count before anything is added.
- Tempo and key are measured as part of tagging. There is no separate step.
- A bar and a line of words show what is happening to each track while it is tagged.
- Tags are written out as words a person would write, such as "True Crime", in tables and files.

Removed

- The duplicate finder.
- Playing every track at one matched loudness. The player now plays tracks as they are.
- The loudness (LUFS) and true peak measurements, and their columns in the table.
- The folder list, with its detection of masters, premasters and stems folders. The program now keeps a plain list of the tracks you add.
- The separate "Measure" button.

Changed

- "Describe with AI" is now "Tag with AI". "Save table" is now "Save tags".
- The window says exactly what is sent to Google before it is sent: a small copy of the audio, the track's name and its length.
- The program no longer lets the frame it runs in fetch spelling word lists in the background. Nothing is sent unless you press "Tag with AI" or check a key.
- If you used 0.1.0: tags you made there are kept, and come back when you add the same files again. Your list of folders is not carried over.

## 0.1.0 - 2026-12-26

First version.

- Lists the tracks in your music folders, with their masters, premasters and stems folders, and reads tempo from file and folder names.
- Measures tempo, key (with Camelot code), loudness in LUFS, true peak and length on your own computer.
- Plays WAV, AIFF, MP3, FLAC, M4A and OGG at one matched loudness, with a seek bar.
- Finds duplicates by comparing the sound itself, across WAV and AIFF and whatever the files are called.
- Describes tracks with AI, using your own Google Gemini key: genre, moods, instruments, use cases, scenes and a short description, held to a fixed list of words.
- Lets you tag by hand from the same list of words, with no key and no internet.
- Saves the table as CSV or JSON.
