# filter: change history

What changed in each version, newest first. Why each change was made, and what Gary's runs on the Pixel showed, is in CLAUDE.md under Phases. Each heading gives the version, the date and time it was released (Singapore time, 24-hour) and the phase.

## v0.7.0, 29/12/26 2252 hrs, F5
- filter's own look, the sorting room (Gary's brief), in place of retouch's darkroom it had borrowed. Folders are purple pigeonholes with their names on white slips in orange frames; the pictures sit on a plain neutral grey tray so their colours read true; the main button is orange; a purple status strip on top and a purple and orange rail along the bottom bar.
- Light and dark mode, following the phone's own setting (until now it was dark only).
- A rubber stamp on the done card (Copied, Moved or Returned, and how many were checked), shown only when the run finished with every file checked.
- New fonts: Public Sans and Courier Prime (both SIL OFL 1.1, from fontsource), in place of Barlow Semi Condensed and IBM Plex Mono.
- New icon: a purple tile with pigeonholes and one orange label.
- No function changed. Tests: the static check holds the new colours in light and dark and checks the tray stays neutral; new behaviour checks for dark mode and the stamp.

## v0.6.0, 20/11/26 1350 hrs, F5
- Photos, Videos or Both: a new switch on the setup screen picks what a run sorts. It is remembered on the phone and starts on Both. The count follows it ("Newest videos to sort"), and a folder with none of the kind chosen says so.
- By example, the switch combines with what your example folders have: videos only, with no example videos, has nothing to take, and the setup screen says why.
- The run's record notes which was chosen. Tests: a new one for the switch.

## v0.5.0, 05/11/26 2259 hrs, F5
- Your own folders, by description: on the setup screen, type up to 6 folder names (say receipts, or hawker food), remembered on the phone. Tap a name to edit it, the cross to remove it. A name that cannot be a folder is refused with the reason: one of filter's own, a repeat, / \ : * ? " < > |, or a leading dot.
- Each photo, and each video frame, is checked against your names first. One that clearly fits goes into a subfolder with that name; the rest go by the fixed list exactly as before. With no names typed, nothing changes.
- New rules in RULES: typedScale 50 (the model's own), typedMin 0.5 (the share a name must reach, a start to be set from your runs), typedSameText 0.93 (a stand-in meaning the same words is left out). There are 13 stand-ins for the fixed folders (STAND_INS).
- New model: TinyCLIP ViT-39M/16 Text-19M (Microsoft, MIT), int8, split into its picture half (39.8 MB) and word half (45.0 MB), run by onnxruntime-web 1.30.0 (MIT, 14 MB). It is downloaded on the first run with your own folders, about 99 MB once, and kept for offline use; installing does not fetch it.
- The review lists your folders first. The run details give each photo's best typed name with its score and the runner-up, and the run log keeps the names, the bars and the scores.
- Tests: names refused and kept, the typed check at each edge, a run with stand-in numbers, copies, log and undo in typed folders. The real model's tokenizer and both halves are checked against Python's numbers, and TinyCLIP is checked to be cached on first use. New static checks cover the vendored runtime and model, and there are new mutants for the typed check, the tokenizer and the pixels.

## v0.4.1, 05/11/26 2158 hrs, F4
- A video frame's picture is taken in the browser's own "this frame is on show" call, so it is the frame the browser confirmed. Gary's runs on 05/11/26 had a frame come out as the very picture of an earlier one, with the very same scores, though confirmed.
- Each frame is checked against the video's earlier frames (a 32 px copy, byte for byte, framePrint 32). The very same picture is taken again 0.1 s later, up to 3 tries; if still the same, it is kept and marked "same picture as an earlier frame" in the run details and the log.
- Tests: the test clips carry a small moving square so their frames differ, as a camera's do; a browser that hands over an earlier frame once, or always; new mutants for the frame check. CLAUDE.md records Gary's F4 test on the Pixel (05/11/26).
- F4 closed by Gary at this version.

## v0.4.0, 31/10/26 0955 hrs, F4
- Move, alongside copy. On the review a Copy or Move switch (Copy at the start of every run); the bar button reads Copy N or Move N. A move is the safe move: each copy is read back and checked byte for byte (size and SHA-256), the original is read again to make sure it did not change, and only then deleted.
- Originals are deleted through the file's own handle, not looked up by name, which costs seconds in a big folder. The log records each delete's way and time, and the done screen shows the average.
- Originals are checked gone by one fresh listing of the folder every 50 moves and at the end (goneEvery). A name still listed, or a listing that stalls, stops the run with both kept.
- Auto mode: a Review first or Auto switch on the setup screen; Sort and move sorts and moves straight away. Not remembered, so filter opens on Review first; a re-check turns it off; stopped during recognition, it shows the plan with nothing moved.
- Undo of the last run, copy or move: Undo this run on the done screen, and Undo last run on the folder screen after a restart, both two taps. A file only in its folder is moved back the safe way; a copy beside its original is deleted only if byte-identical; a copy that differs is kept and reported. An undo that stops can be run again. It writes its own log, undo-...json.
- The run log is written before the first file and saved every 10 files (logEvery) and at the end, so a run cut off still has its log; a move does not start without one. Logs now record copy or move, Review or Auto, and per file whether a copy was made, whether it moved, the delete's way and whether the original was checked gone.
- Every copy or move ends on the done screen with the grids of what went where; a tap shows why. A Stop after this file button while copying, moving or undoing.
- Tests: the safe move and its faults (a bad copy, an original that changes, a refused delete, a folder whose deletes do nothing), undo of copy and move runs, a log that cannot be written, a stop part way, and undo after a restart. The static check now holds every delete to one function, called only after a checked copy or an identical match. New mutants for the move, the delete, the gone check, undo's rules and the log picked.

## v0.3.4, 30/10/26 2116 hrs, F3
- Keeps the screen on while filter works (Screen Wake Lock), taken again when filter comes back on screen. A refusal, say on low battery, does not stop the run.
- A video being read when filter left the screen is read again once it is back, up to 3 tries in all. Photos and copies simply wait; an interrupted copy is never counted as done.
- F3 closed by Gary at this version.

## v0.3.3, 30/10/26 2059 hrs, F3
- Each video frame is confirmed on show before it is used: the video sits on the page (2 px, nearly clear) and filter waits until the browser shows a frame within 0.25 s of the time asked for, up to 3 s. A frame it could not confirm is still used and marked "frame not confirmed" in the run details. Fixes the same picture being taken for two or three frames, which let one video land in different folders on two runs.
- Review: press and hold a picture to pick several. Taps then pick more or leave one out, picked tiles get an amber frame and a tick, and Send to puts them all in one folder.

## v0.3.2, 30/10/26 2052 hrs, F3
- A video frame that sees nothing clear (other) no longer votes. The folder seen in the most of the remaining frames wins; a tie, or nothing clear in any frame, leaves the video in other. Moves two scenery videos from Gary's second video run out of other.

## v0.3.1, 30/10/26 1947 hrs, F3
- After each seek filter waits until a frame is there, and if the browser still refuses it, seeks again 0.1 s later, up to 3 tries (frameTries, frameNudge). Fixes one FHD video that failed with "the image source is not usable".
- The run details of a run of videos only no longer say "0 photos".

## v0.3.0, 30/10/26 1731 hrs, F3
- Videos, in both recognition modes. A run takes the newest N photos and videos together, by the date in the name.
- Three frames per video (10 %, 50 %, 90 % through), each decoded like a photo. By description, each frame goes through the same rules and the folder seen in two of three wins; frames that disagree leave the video in other. By example, the three frames are averaged and compared with example videos only, against minSimVideo 0.32 and minGapVideo 0.05. A folder with no example videos takes no videos.
- Videos are copied into the same folders as photos. The review tags each video with its length; the run details and the log keep what each frame said.
- Files over 64 MB are hashed in 4 MB pieces by a plain JavaScript SHA-256, which gives the same hash as the browser's own.
- Tests: WebM clips recorded in the page; new mutants for the hash, frame times, the vote and averaging.

## v0.2.2, 30/10/26 1626 hrs, F2
- minSim 0.35 to 0.32, from Gary's third run: places three suited and close-up photos at 0.33 to 0.34 and one more fabric close-up. The highest photo of nothing in the folders scored 0.29.
- F2 closed by Gary at this version.

## v0.2.1, 30/10/26 1603 hrs, F2
- minSim 0.50 to 0.35, from Gary's first two runs.
- The number of newest photos Gary types is kept when the re-check switch or the mode changes, shown smaller only while fewer photos are there.

## v0.2.0, 30/10/26 1058 hrs, F2
- Sort by example, alongside by description. A switch on the setup screen picks the mode per run, remembered on the phone.
- Example folders are the subfolders of filter-examples/ in the picked folder, read fresh on every run and never written to. Folders named other, unsure, filter-logs or filter-examples, hidden folders and folders with no photos are not used, and the setup screen says so.
- New model: MediaPipe image embedder, MobileNet-V3 large, float32, 10.9 MB, Apache-2.0.
- A photo goes to the closest folder if it scores at least minSim (0.50) and beats the runner-up by minGap (0.05); otherwise it is unsure and stays where it is. Copies go to a subfolder of the picked folder with the example folder's name.
- One set of sorted photos for both modes.
- Review lists each folder's least sure photos first. Run details give each photo's best score, closest example and runner-up, and tag photos that are themselves examples. The log adds the mode, the examples used, and best and runner-up.

## v0.1.5, 30/10/26 0703 hrs, F1
- A frame-filling person box at 0.65 or more counts as a person when the classifier's labels for clothes worn on the body (CLOTHES: suit, ties, jersey, coats, gowns) add up to 0.25. Brings tight suit portraits back into people.
- No closer look after a close-up.
- F1 closed by Gary at this version.

## v0.1.4, 30/10/26 0641 hrs, F1
- A person box filling at least 90 % of both the width and the height, with no face, is a close-up of part of a body and does not count as a person.
- The closer look adds only person boxes of at most 12 % of the photo.

## v0.1.3, 30/10/26 0331 hrs, F1
- Closer look: boxes from all nine parts are put back on the whole photo, and boxes of one label that overlap (intersection over union 0.4, or 70 % inside) count once, then people are counted. Fixes a room of students, one per part, counting as one person.
- The closer look decides people only; pets and food come from the first look.
- Each photo is decoded once at 1280 px, ahead of time; the first look uses a 512 px copy. The JPEG preview path is gone.
- "Copy run details" on the review screen as well as the done screen.
- A re-check switch on the setup screen: takes the newest photos whether sorted or not, copies nothing, and marks in the details the folder each photo was already in.

## v0.1.2, 30/10/26 0247 hrs, F1
- A closer look for people at a distance: photos not already people or screenshots are decoded again at 1280 px and searched by the object detector in nine overlapping parts.
- Photos left in other show the best person score seen; the run details count the closer looks.

## v0.1.1, 30/10/26 0230 hrs, F1
- New model: MediaPipe object detector, EfficientDet-Lite0 int8, 4.6 MB, the 80 COCO objects, Apache-2.0. People also come from person boxes; a sure cat, dog or food box decides pets or food.
- Faces need 0.75, or 0.85 when seen only in a quarter of the photo.
- Food labels are dishes only: restaurant, frying pan and wok removed.
- Every photo's decision is logged, copied or not; "Copy run details" on the done screen copies them as text.

## v0.1.0, 30/10/26 0159 hrs, F1
- The app proper replaces the F0 probe: photos, by description, Review mode, copy only.
- After a restart, one tap on "Allow access" brings the folder back.
- Each run takes the newest N photos not yet sorted (default 200; dates from the file names).
- New model: MediaPipe face detector, BlazeFace short range, Apache-2.0, run on the whole photo and on four overlapping quarters. With the EfficientNet-Lite0 classifier and plain rules: screenshots, people, documents, then the folder whose labels add up highest.
- Review: a grid per proposed folder; tap a photo to send it elsewhere. Photos in other stay where they are.
- Copy into subfolders of the picked folder. Every copy is read back and checked (size and SHA-256); a mismatch stops the run and keeps both. Never overwrites, never deletes. Each run writes a log to filter-logs/.

## v0.0.2, 30/10/26 0112 hrs, F0
- The reopen check waits up to 15 s, as DCIM/Camera takes 6.4 s to give its first entry.
- The real Android version, phone model and Chrome version come from client hints.
- The status strip shows the current step and a seconds counter; step times show even when a move stops.
- Leftover probe files, including Chrome's half-written .crswap files, are cleared before the move test; the probe's subfolder is removed at the end when empty.
- New row: how long a name lookup takes in DCIM/Camera against a small subfolder.
- F0 done at this version; the answers are in CLAUDE.md.

## v0.0.1, 30/10/26 0047 hrs, F0
- The probe: read a batch of 500 entries from a picked folder; a safe move of a test file (copy, read back, compare size and SHA-256, then delete), with a forced bad copy that must keep the original; reopen with the folder handle kept in IndexedDB; recognition timing on 5 photos, CPU then GPU.
- Vendored: MediaPipe Tasks Vision 0.10.35 and the fonts, copied from retouch; EfficientNet-Lite0 float32 from the MediaPipe model store, Apache-2.0.

## Brief, 29/10/26 2225 hrs
- CLAUDE.md build brief, README and .gitignore. Auto mode always moves by verified copy, then delete (Gary's rule).
