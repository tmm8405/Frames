# What changed (this update)

Deploy exactly like the last update: back up `shares.db`, replace `app.py`, `templates/` and `static/`, restart.
Nothing else changes. One more column is added on its own (`private_files.ratio`, the shape of each photo), worked out
in the background from the stored previews, with no Telegram traffic. Old URLs and the Android-app endpoints answer
exactly as before (checked again with the 100-step comparison against your current version).

## New
- **Layouts** (the layout button in the top bar, next to +):
  - **Grid**: even squares, like before. Still the default.
  - **Rows**: every photo shown whole, landscape ones wide and portrait ones narrow, in rows that fill the width,
    with a date heading for each day (or month when the photos are small), like Google Photos. Tap the tick next
    to a date to select that whole day.
  - **Mosaic**: columns of uncropped photos, Pinterest-style.
  - **Photo size**: Small, Medium or Large in every layout. On a phone, pinch the photos with two fingers; on a
    computer, press + and −. The photo you were looking at stays in place.
  - Your choice is remembered on each device. Selecting, sliding to select, the viewer, Trash and Undo work the
    same in every layout. Duplicates always use the grid so each group starts on a new line.
- **Themes** (More, then Themes): 8 colour themes (Cyanotype, Forest, Ocean, Grape, Rose, Sunset, Sand, Graphite),
  each with a light and dark version, or pick any colour of your own. "Pure black when dark" for OLED phones.
  Applies to every page of the site and shows from the first frame (no flash), on this browser.
- **Games** (More, then Games), played with your own photos:
  - **Memory**: find the pairs.
  - **Puzzle**: one of your photos cut into 3×3, 4×4 or 5×5 sliding pieces. Hold Peek to see the photo; arrow keys
    work on a computer.
  - **Which came first?**: two photos, tap the older one (uses the camera date, else the date in the file name,
    else when it was added). Keep the streak going.
  Best scores are kept in the browser. Games never use photos from the Trash or the Ignored section. Phone Back
  closes the games, not the vault. The game code only downloads the first time you open Games.

New endpoint (vault page only): `GET /vault/api/random`.

---

# Update before that (speed, Trash, links, insights)

## Deploying
1. Back up `shares.db` first, as always.
2. Replace `app.py`, `templates/` and `static/`, then restart. Nothing else:
   - `.env` and `requirements.txt` are unchanged. One optional new setting: `TRASH_DAYS` (default 30; `0` turns the
     Trash off and deletes at once, like before).
   - The database upgrades itself. On the first start, a background task moves the photo previews into their own
     table (a few thousand photos a second, in small steps, so the site keeps working meanwhile) and then tidies the
     photo table once. It continues by itself if the server restarts halfway.

Every existing URL and API still answers exactly as before, including the ones the Android apps use (`/upload`,
`/v1/device/register`, `/frames.json`, `/w/...`) and old share links. This was checked by running the same 100-step
script against the old and the new version (plain Flask and gunicorn) and comparing every answer.

**Going back to the previous version:** restore your backup, or run this once in `sqlite3 shares.db` so the old code
finds the previews again:
`UPDATE private_files SET thumb = (SELECT data FROM thumbs WHERE file_id = private_files.id) WHERE thumb IS NULL;`

## Why the vault got slow, and what was fixed
- **The main cause:** every photo's preview was stored inside the same table row as its name, size and flags. Each
  time the vault listed or counted photos (opening it, every scroll page, search, folders, details), the database had
  to read through all the preview data. On a test vault of 12,000 photos that is 172 MB read per request, and it
  grows with every photo the phone backs up, so it got slower and slower. Previews now have their own table and
  those requests read about 2.7 MB instead (the count went from 37 ms to under 2 ms warm, and far more on a slow disk).
- **Previews arrive in batches.** The grid used to make one request per preview; browsers only run about 6 at a
  time, so a screen of photos took many round trips. Now one request brings up to 60, the ones on screen first,
  shown as they arrive. With 150 ms of network delay, the first screen went from 1.6 s to 0.9 s and scrolling to
  the next screens from 1.3 s to 0.5 s.
- **Previews are kept in the browser** (Cache Storage). The next visit shows the grid without asking the server for
  previews at all. Signing out deletes them. Picture addresses now carry a key, so a cached picture can't be opened
  by typing its address.
- Picture responses no longer renew the login cookie or send `Vary: Cookie`, which made some browsers throw away
  their cached copies on every visit.
- Opening a photo again (or the next one, which is fetched ahead) skips one round trip to Telegram.
- Previews start loading two screens ahead, and the ones you scrolled far past are cancelled or released, so a fast
  fling doesn't queue hundreds of downloads and memory stays low.
- Each request checks the sign-in with one database query instead of two, and dozens of preview requests at once
  no longer all write the "still active" time.

## New
- **Trash.** Deleting moves photos to the Trash (More, then Trash) with an **Undo** button in the message. Photos
  stay there for 30 days, then are deleted from Telegram automatically. In the Trash: restore, delete forever, or
  Empty Trash. The Delete key in the viewer no longer asks first, because it can be undone.
- **Share links for single photos.** In the viewer, tap Share: send or copy the picture as before, or create a
  public link that works for 1 hour, 1 day, 7 days, 30 days or always. By default the **location, camera and other
  hidden details are removed** from the file people get (the picture itself is untouched and still shown the right
  way up). Nothing is uploaded again. The link page shows the photo with a Download button. Press S in the viewer.
- **Shared links** (More menu): every link with its expiry and how often it was opened; copy it or turn it off at
  once. Links of a photo that is deleted for good stop working.
- **Vault insights** (More menu): totals, photos added per month (last two years), by year, cameras, file types,
  largest photos and phone backup status.
- **Date while scrolling:** a small label shows the month you're looking at as you scroll through your photos.

New endpoints (used only by the vault page): `GET /vault/api/thumbs`, `POST /vault/api/trash`,
`POST /vault/api/restore`, `POST /vault/api/trash/empty`, `POST /vault/api/share`, `GET /vault/api/shares`,
`POST /vault/api/shares/revoke`, `GET /vault/api/stats`, and the public `GET /f/<token>/view`.
New database parts (added automatically): table `thumbs`; columns `private_files.trashed`, `shares.expires`,
`shares.src_id`, `shares.clean`, `shares.hits`.

---

# Previous update


## Deploying
1. Back up `shares.db` (and `frames.json`) first, as you would for any update.
2. Replace `app.py` and the `templates/` folder, and add the new `static/` folder next to `app.py`.
3. Restart the server. Nothing else to do:
   - `.env` is unchanged. Same keys, same encryption, same Telegram channels.
   - The database upgrades itself on start (one new column, `private_files.meta`).
   - `requirements.txt` is unchanged (photo details use Pillow, which you already have).

Every URL and API the old version had still exists and answers the same way, including the ones your Android
apps use (`/upload`, `/v1/device/register`, `/frames.json`, `/w/...`). Old share links keep working.

## New
- **Photo details in the vault.** Tap the (i) button in the viewer to see when the photo was taken (date, time
  and time zone), the camera and lens, aperture, shutter, ISO, focal length, flash, the GPS location with a map
  link, dimensions and format. If a photo has no camera data, the date is read from the file name
  (IMG_20231015_123456, PXL_..., Screenshot_...); if there is nothing, it says so and shows when it was added.
  - New uploads: read once during upload.
  - Photos uploaded before this update: read the first time you open them (about 1 MB from Telegram), then saved.
  - Saved encrypted, like the thumbnails, because it can contain a location.
  - The viewer's subtitle shows the "taken" date once it is known.

- **Add photos from inside the vault.** Tap +, drop photos anywhere on the vault, or paste them (Ctrl+V).
  Inside a folder they go straight into that folder. A small panel shows the progress, and new photos appear at the
  top straight away. The vault won't auto-lock while photos are still uploading.
- **Download as ZIP.** Select photos and tap the download button, or use More, then "Download this folder". The ZIP is
  built on the fly from the decrypted originals (up to 500 photos), so nothing extra is stored on the server.
- **Duplicate finder** (More, then "Find duplicates"). Finds re-uploads and resized or re-saved copies, groups them
  with the file sizes shown, and "Select extra copies" picks everything except the largest file of each group,
  ready to delete. "Only near-identical" makes it stricter. Edge pattern, colour and shape all have to match, so
  photos that only look a bit alike are not grouped. Older photos are fingerprinted the first time you open it.
- **Share or copy a photo** from the viewer: the share sheet on phones, copy-to-clipboard on desktop.
- **Light / dark / auto** switch in the More menu, remembered per browser, with no flash when pages load.
- **Keyboard shortcuts** list: press ? (or More, then "Keyboard shortcuts"). New in the viewer: F to favourite.
- Phone backup and Sign out moved into the new More menu (the ⋮ button) to keep the top bar tidy on phones.

New endpoints (only used by the vault page; nothing existing changed): `POST /vault/api/upload`,
`GET /vault/api/zip`, `GET /vault/api/duplicates`, `GET /vault/api/meta/<id>`. One more database column is added
automatically: `private_files.phash` (a picture fingerprint, not the picture).

## Faster
- CSS and JavaScript moved out of the pages into files that are compressed and cached by the browser for a year
  (they are renamed automatically when they change). The vault page went from about 141 KB, re-downloaded on every
  visit, to about 7 KB.
- No Google Fonts request; system fonts render instantly.
- Pages and API answers are gzip-compressed.
- The photo editor is only downloaded the first time you press Edit.
- Grid tiles that are off-screen are skipped by the browser's renderer (content-visibility).
- SQLite uses `synchronous=NORMAL` with WAL, which makes the many small writes quicker and is still crash-safe.

## Better UI
- New design for every page, light and dark mode, phone to desktop.
- Vault: side navigation on wide screens, details panel beside the photo on desktop, bottom sheet on phones.
- Vault: shift-click selects a range, Ctrl/Cmd-click starts selecting, `/` jumps to search, `i` opens details,
  Delete deletes in the viewer. Long-press and slide-to-select on phones work as before.
- Upload pages: total progress, retry for failed files, drop anywhere on the page, paste files from the
  clipboard, a warning before you leave while uploads are running.
- Wallpapers: thumbnails of the chosen images, drag and drop, clearer bulk naming.
- Phone backup settings use proper dialogs instead of the browser's prompt/confirm boxes.
- The privacy cover (when you switch apps or tabs) is now a solid screen instead of a blur, so nothing shows.

## Fixed
- Wallpapers: uploading saved the copyright as the text "undefined". It now saves what you typed.

## Security
- Pages send a Content-Security-Policy that only runs scripts from your own site and blocks framing.
