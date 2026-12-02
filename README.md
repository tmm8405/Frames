# Frames

Frames is an Android wallpaper app built on the [Frames dashboard library](https://github.com/jahirfiquitiva/Frames), with a companion Python website. The website accepts private uploads, optionally creates public share links, manages a photo vault, and can publish a wallpaper catalog consumed by the Android app. The Android app also includes an optional, remotely configured phone-photo backup client.

This repository contains two separately built components:

| Component | Source | Build |
| --- | --- | --- |
| Android app | `app/`, `buildSrc/` | Gradle; produces an APK |
| Website and upload APIs | `website/` | Python, Flask, SQLite, Telegram Bot API |

## What works

### Website

- **Private upload** accepts files and stores them in the configured private Telegram channel. It does not create a public link. An optional access code can protect the upload endpoint.
- **File sharing** is enabled when a separate share channel is configured. Uploading a file returns a public link; links can expire.
- **Photo vault** provides a separately authenticated web interface for browsing private-channel photos. It includes search, favourites, ignored photos, captions, folders, photo details, duplicate detection, upload-from-vault, ZIP downloads, random-photo selection, insights, and (when enabled) Trash with restore and expiry.
- **Wallpaper manager** is enabled when a wallpaper channel is configured. It uploads JPG, PNG, or WEBP images, manages metadata and featured/collection settings, and publishes a JSON catalog and image URLs for the Android app.
- **Phone backup settings** in the vault register Android devices and let you configure backup, folders, file types, Wi-Fi use, schedule, size limits, and date filtering for each phone.
- **Encryption at rest in Telegram** is enabled by default for stored files. The website encrypts files before sending them and decrypts them when serving authorized views or downloads.

The website's SQLite database is created and upgraded automatically. Back it up before making deployment changes.

### Android app and phone backup

The Android `app` module wraps the Frames wallpaper dashboard. Its manifest also exposes Android wallpaper, image-picker, and file-provider integrations.

The optional backup client:

- Registers a stable device identity with the website and fetches that phone's settings.
- Queries selected Android MediaStore folders and image extensions, then uploads eligible photos to the website's `/upload` endpoint.
- Offers mutually exclusive normal-folder and date-based backup modes. Date mode can back up a finite inclusive date range or continue from a selected start date. Date filters use the photo's capture date where available and fall back to its MediaStore added date.
- Retries an empty wallpaper catalog fetch with backoff while the app is open and refreshes immediately when network connectivity returns.
- Remembers completed media IDs and content hashes in app-private SQLite storage, so normal retries and app/process restarts do not require resetting the backup.
- Uses Android WorkManager for upload scheduling, network constraints, periodic control checks, and retries. Work is scheduled again at app launch, device boot, and app update.

Android decides when background work actually runs. Battery optimization, manufacturer-specific background restrictions, loss of network, and a user force-stopping the app can defer or stop it; this is scheduled background work, not a permanently open connection. Do not clear the app's storage to troubleshoot connectivity: that erases its local upload progress and deduplication state.

New phones are registered with backup switched off. Open the app once, grant its photo permissions, then open the website vault and choose **More → Phone backup** to select the phone and configure it.

## Repository map

```text
app/                         Android application, manifest, and resources
  src/main/kotlin/.../upload/ Phone backup client, scheduler, and local state
buildSrc/                    Shared Gradle versions and app metadata
gradle/                      Gradle Wrapper
website/app.py               Flask application, APIs, SQLite setup, Telegram integration
website/templates/           Server-rendered HTML pages
website/static/               CSS, JavaScript, and icons
website/requirements.txt     Python dependencies
.github/workflows/build.yml  Android CI build and APK artifact upload
```

## Android build

### Requirements

- JDK 17
- Android SDK with Platform 37 and Build-Tools 37.0.0
- Network access to the configured Gradle and Maven repositories

The repository includes a Gradle Wrapper; a separate Gradle installation is not needed. Configure `JAVA_HOME` and `ANDROID_HOME` or `ANDROID_SDK_ROOT`, then build from the repository root:

```bash
./gradlew clean test assembleDebug
```

The debug APK is written to:

```text
app/build/outputs/apk/debug/com.tmmstudios.wallpapers-v1.1-debug.apk
```

Build metadata is in `buildSrc/src/main/java/MyApp.kt` and `buildSrc/src/main/java/Versions.kt`. The application ID is `com.tmmstudios.wallpapers`, the version name is `1.1`, and the minimum Android version is API 24. The compile and target SDK are API 37.

### GitHub Actions build

The **Build** workflow runs for pull requests to `sample` or `master`, pushes to the branches listed in `.github/workflows/build.yml`, and manual `workflow_dispatch` runs. To build a feature branch with GitHub CLI:

```bash
gh workflow run build.yml --repo tmm8405/Frames --ref YOUR_BRANCH
gh run list --repo tmm8405/Frames --workflow build.yml --branch YOUR_BRANCH
gh run watch RUN_ID --repo tmm8405/Frames --exit-status
gh run download RUN_ID --repo tmm8405/Frames --name tmm-wallpapers-debug
```

A successful run uploads the debug APK as the `tmm-wallpapers-debug` artifact. It does not publish a GitHub Release or install the APK on a phone.

### APK signing

By default, local debug builds use the Android debug key. For a stable key, provide a keystore and the four environment variables consumed by `app/build.gradle`:

```bash
export TMM_KEYSTORE_PATH=/absolute/path/to/keystore.p12
export TMM_KEYSTORE_PASSWORD='keystore-password'
export TMM_KEY_ALIAS='private-key-alias'
export TMM_KEY_PASSWORD='private-key-password'
./gradlew assembleDebug
```

For CI, add these **repository Actions secrets** under **Settings → Secrets and variables → Actions**:

| Secret | Value |
| --- | --- |
| `TMM_KEYSTORE_BASE64` | Base64-encoded keystore file |
| `TMM_KEYSTORE_PASSWORD` | Keystore password |
| `TMM_KEY_ALIAS` | Private-key alias |
| `TMM_KEY_PASSWORD` | Private-key password |

The workflow decodes the keystore into the runner's temporary directory and passes its path to Gradle. On Linux, encode a PKCS#12 keystore with `base64 -w0 /path/to/keystore.p12`. Never commit or share the keystore, its Base64 contents, or passwords. The workflow currently builds the **debug** variant; a separately configured release build/signing process is not included.

## Website setup

### Requirements and local run

The website requires Python 3.10+ and a Telegram bot. From the repository root:

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r website/requirements.txt
```

Create `website/.env` (do not commit it) with at least the following values:

```dotenv
BOT_TOKEN=your-telegram-bot-token
CHAT_ID=your-private-telegram-channel-id
ENCRYPTION_KEY=generate-a-32-byte-key
VAULT_SETUP_KEY=choose-a-one-time-vault-setup-secret
```

Generate a URL-safe 32-byte encryption key once:

```bash
python -c 'import base64,secrets; print(base64.urlsafe_b64encode(secrets.token_bytes(32)).decode())'
```

Keep that value safe and backed up. Files encrypted with it cannot be decrypted without the same key. Start the development server from the website directory:

```bash
cd website
python app.py
```

The development server listens on port `45270` by default; set `PORT` to change it. For a production deployment, run behind a TLS-terminating reverse proxy and use a production WSGI server such as Gunicorn, for example:

```bash
cd website
gunicorn --bind 127.0.0.1:45270 --workers 1 --threads 8 app:app
```

Configure the proxy and public host to match `BASE_URL`. The bot must be able to send files to the configured Telegram channels and retrieve them for vault views and downloads. Keep persistent storage for the database, wallpaper JSON file, and environment/secrets across restarts.

### Website environment variables

`BOT_TOKEN` and `CHAT_ID` are required. Encryption is on by default, so provide `ENCRYPTION_KEY` unless you deliberately set `ENCRYPT_FILES=0`.

| Variable | Purpose | Default |
| --- | --- | --- |
| `BOT_TOKEN` | Telegram Bot API token | Required |
| `CHAT_ID` | Private upload and vault Telegram channel | Required |
| `ACCESS_CODE` | Optional code for private uploads and the phone uploader | Empty (no code required) |
| `MAX_MB` | Private upload size limit | `50` |
| `SHARE_CHAT_ID` | Separate Telegram channel for public file shares; enables `/share` | Empty (disabled) |
| `SHARE_ACCESS_CODE` | Optional access code for public-share uploads | Empty |
| `SHARE_MAX_MB` | Public-share upload limit; capped at 20 MB | `20` |
| `BASE_URL` | Public site URL used to make links; set behind a proxy | Request host |
| `ENCRYPT_FILES` | Encrypt stored files before sending to Telegram | `1` |
| `ENCRYPTION_KEY` | 32-byte key, Base64URL or 64 hexadecimal characters | Required when encryption is on |
| `VAULT_SETUP_KEY` | Enables initial vault authenticator setup | Empty (vault setup disabled) |
| `VAULT_SESSION_HOURS` | Maximum vault session lifetime | `12` |
| `VAULT_IDLE_MINUTES` | Vault idle timeout; `0` disables it | `5` |
| `TRASH_DAYS` | Days before trashed photos are permanently removed; `0` disables Trash | `30` |
| `WALL_CHAT_ID` | Wallpaper Telegram channel; enables wallpaper manager and public catalog | Empty (disabled) |
| `WALL_SETUP_KEY` | Enables initial wallpaper-manager authenticator setup | Empty |
| `WALL_MAX_MB` | Wallpaper upload limit; capped at 20 MB | `20` |
| `WALL_THUMB_PX` | Generated wallpaper preview size | `480` |
| `WALL_JSON_PATH` | Published wallpaper catalog file | `website/frames.json` |
| `DB_PATH` | SQLite database file | `website/shares.db` |
| `PARALLEL` | Concurrent upload requests handled by the upload page | `3` |
| `PORT` | Development-server listen port | `45270` |
| `SECRET_KEY` | Flask session signing key | Generated and stored in the database if absent |
| `VAULT_RESET_2FA`, `WALL_RESET_2FA` | One-time authenticator reset switches | `0` |

Set `VAULT_SETUP_KEY` and, if using the wallpaper manager, `WALL_SETUP_KEY` before first setup. Sign in to each manager and configure its authenticator app. Reset flags are destructive administrative switches; only enable them intentionally, then turn them off again.

### Website data and backups

The default SQLite database is `website/shares.db`; `DB_PATH` can move it to persistent storage. The wallpaper catalog is written to `website/frames.json` by default and can be relocated with `WALL_JSON_PATH`. Back up the database, wallpaper JSON file, `.env`, and especially `ENCRYPTION_KEY`. A database backup without its encryption key cannot restore access to encrypted files. Telegram stores the uploaded file contents; SQLite stores application metadata and Telegram file references.

The Flask app initializes/upgrades the SQLite schema on startup. Keep the database persistent when deploying new versions and take a backup before replacing files or changing storage configuration.

## Phone backup configuration and behavior

Open the vault's **More → Phone backup** settings after opening the Android app once. Per phone, the website can configure:

- Backup enabled/disabled, Wi-Fi-only operation, and whether to upload photos already on the phone.
- Choose **Normal folder backup** or **Date-based backup**; only the selected mode applies. Date mode needs a start date and either an end date or **Everything new from start date** for ongoing uploads.
- MediaStore folder paths, image extensions, minimum photo age, file-size limit, upload interval, allowed hours, and optional delay between files.

The Android client uses `UploadConfig.uploadUrl` and `UploadConfig.controlUrl` in `app/src/main/kotlin/com/tmmstudios/wallpapers/upload/UploadConfig.kt`. For a self-hosted server, update these URLs and make sure the app's `accessCode` matches the website's `ACCESS_CODE`, then rebuild the app.

Upload progress, the device token, completed media IDs, and content hashes are stored on the phone. Android WorkManager uses network-constrained periodic work and retries; a successful schedule is not a guarantee of immediate execution while the OS is sleeping or restricting background activity. Reopening the app or rebooting re-enqueues the work. Clearing app data removes local progress and device credentials, so avoid doing so as a reconnect workaround.

## Troubleshooting

### Android build

- **JDK or Gradle errors:** Use JDK 17 and check `JAVA_HOME`.
- **Android SDK/platform missing:** Install SDK Platform 37 and Build-Tools 37.0.0; set `ANDROID_HOME` or `ANDROID_SDK_ROOT`.
- **Dependency download failures:** Check network access to Google Maven, Maven Central, JitPack, and the Gradle distribution host; CI must be able to fetch the same dependencies.
- **Signing failure:** Verify all four signing values, the keystore path, alias, and both passwords. For GitHub Actions, confirm all four repository secrets are present; do not print their contents in logs.

### Website and phone backup

- **Website exits during startup:** Check that `BOT_TOKEN`, `CHAT_ID`, and (when encryption is enabled) `ENCRYPTION_KEY` are set and valid.
- **Vault or wallpaper manager is unavailable:** Configure its corresponding Telegram channel and initial setup key; each manager uses its own authenticator.
- **Phone does not appear:** Open the Android app, grant media permission, ensure it can reach `controlUrl`, then refresh the phone list in the vault.
- **Phone is registered but not uploading:** Confirm backup is enabled, the server and app access codes match, selected folders/extensions include the photo, the file is within the size limit, and network/schedule requirements are satisfied.
- **Phone seems asleep or offline:** Check Android battery/background restrictions and network availability; the OS can defer WorkManager jobs. Reopen the app to re-enqueue work. Do not clear app data unless you accept losing its local progress.
- **Encrypted files cannot be opened after restoring a backup:** Restore the exact original `ENCRYPTION_KEY`.

## License and attribution

The repository includes [LICENSE.md](LICENSE.md), which contains the Creative Commons Attribution-ShareAlike 4.0 International license. The Android app uses the separately published Frames library and other third-party dependencies; their licenses remain applicable.
