# MPAudioCue song library: connections and setup

The browser version's **Connection** menu decides where the 📚 Song Library lives:

| Connection | Who it's for | Setup |
|---|---|---|
| 💻 **Local** | One computer. Songs are kept inside the browser, so they're ready every time without finding files again. Nothing is shared. | None |
| ☁️ **OneDrive** | Your company (Microsoft 365). Everyone signs in with their work account. | IT, about 10 min (Part 1 below) |
| 🟢 **Google Drive** | A personal Google account, shared with the people you add. | You, about 10 min (Google Drive section below) |

Pick one under **Connection**. If it isn't set up yet, the app asks for the details (**Connection → Connection settings…**). Songs added to a deck remember which library they came from. If you switch connection, those songs ask you to switch back before they play.

---

# OneDrive (company Microsoft 365)

The browser version of MPAudioCue has a **📚 Library** button. Everyone signs in with their **company Microsoft 365 account**. Songs live in **one shared OneDrive folder**:

```
MPAudioCue/            ← in the OneDrive of the library owner (an admin)
├─ Songs/              ← the audio files; anyone signed in can upload
└─ _data/              ← people, teams, song groups, assignments (small JSON files)
```



---

## Part 1: IT (about 10 minutes, one time)

### 1. Register the app in Microsoft Entra ID
1. Go to **entra.microsoft.com**, then **Applications → App registrations → New registration**.
2. **Name:** `MPAudioCue`
3. **Supported account types:** *Accounts in this organizational directory only*
4. **Redirect URI:** choose platform **Single-page application (SPA)** and enter the site address followed by `redirect.html`, for example
   `https://YOUR-GITHUB-NAME.github.io/mpaudiocue/redirect.html`
   (It must match exactly, including the `https://` and the path.)
5. Click **Register**. Copy the **Application (client) ID** and the **Directory (tenant) ID**.

### 2. API permissions (delegated)
Go to **App registration → API permissions → Add a permission → Microsoft Graph → Delegated permissions** and add:

| Permission | Why |
|---|---|
| `User.Read` | Sign in and read the person's own name and email |
| `User.ReadBasic.All` | The people picker ("Add person") searches the company directory |
| `Files.ReadWrite.All` | Upload, list and download songs in the shared folder (people only reach files they already have access to) |

Then click **Grant admin consent** for the organization, so staff don't each see a consent prompt.

There's no client secret, no server and no SharePoint site to create.

### 3. If your company blocks GitHub Pages
The app only needs to be served over **https** from one fixed address. Any static web host works: GitHub Pages, Azure Static Web Apps, an internal web server, and so on. Use that address as the redirect URI above.

---

## Part 2: The library admin (5 minutes)

1. Choose **Connection → OneDrive** and enter the two IDs from IT (they're saved in your browser). To give them to **everyone** automatically, also put them in `web/config.js` in the GitHub repo:
   ```js
   clientId: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
   tenantId: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
   sharedFolderUrl: '',
   ```
   Commit the change and wait a minute for the site to update.
2. Open the site, click **📚 Library → Sign in with Microsoft**.
3. You'll see **Set up the shared library**. Click **Set up library in my OneDrive**.
   - **Do this from an account that will stay with the company** (for example a shared AV account). The library lives in that account's OneDrive. If the account is ever deleted, the songs go with it.
4. It shows the folder link. Others paste it under **Connection → Connection settings…**, or you put it in `web/config.js` as `sharedFolderUrl` so everyone gets it automatically.
5. In **People & Teams**, add yourself first (you become the admin). Then add colleagues, create teams, and assign song groups.

---

---

# Google Drive (personal account, shareable)

You'll need a free **Google Cloud** project, which gives you a "Client ID". Allow about 10 minutes, once.

1. Go to **console.cloud.google.com** and create a project (for example `MPAudioCue`).
2. **APIs & Services → Library**: enable the **Google Drive API**.
3. **Google Auth platform → Branding / Audience**: app name `MPAudioCue`, user type **External**, publishing status **Testing**. Under **Test users**, add your Gmail and the Gmail of everyone who will use the library (up to 100).
4. **Google Auth platform → Clients → Create client**, type **Web application**. Under **Authorized JavaScript origins**, add your site's origin, for example `https://YOUR-GITHUB-NAME.github.io` (no path). Copy the **Client ID** (it ends in `.apps.googleusercontent.com`).
5. In MPAudioCue choose **Connection → Google Drive**, paste the Client ID, and click **Save & connect**. Then **📚 Library → Sign in with Google**, and **Set up library in my Google Drive**.
6. Under **People & Teams**, add each person by email. **This automatically shares the Drive folder with them** (Google emails them). Removing a person removes their access.
7. Each person chooses **Connection → Google Drive** and pastes the same Client ID and the folder link. Or you put both in `web/config.js` under `google:` so it's automatic.

**Google Drive notes**
- The app asks for full Google Drive access, because it needs to read files other people put in your shared folder. While the Google project is in **Testing**, only the test users you listed can sign in, and Google shows an "unverified app" warning. That's normal for a private app: click **Continue**.
- Google sign-ins last about an hour. If a show runs longer, songs already on the decks keep playing (they're on the computer). Only new downloads ask you to sign in again.
- Songs uploaded by someone else stay owned by them in Google Drive. If an admin deletes one, it's removed from the library folder; only the uploader's own deletes go to the trash.

---

## How it works for staff

| | |
|---|---|
| **All Songs** | Everyone signed in sees the whole library: search, sort, upload (button or drag files in), add to Deck A/B, add to song groups. Built to stay fast with 10,000+ songs. |
| **My Songs** | Song groups and songs assigned to you, directly or through your team. Click **→ A** / **→ B** to load a whole group onto a deck. The group's color and name carry over. |
| **Song Groups** | Playlists. Anyone can create one. The creator or an admin can rename it, color it, reorder it, or delete it. |
| **People & Teams** (admins) | Add people from the company directory, set Admin / Operator, create teams, and assign song groups. Assign single songs by selecting them in All Songs and clicking **Assign…**. |
| **Deleting songs** | Admins can delete any song; everyone else only their own uploads. Deleted songs go to the owner's OneDrive recycle bin and are removed from groups and assignments. |
| **During a show** | Songs on a deck are downloaded to the computer (browser storage) the first time and then played locally, so playback doesn't depend on the internet. Load your show before doors open. |
| **Saved shows** | A show that uses library songs reopens with its songs ready. You don't need to locate any folder. |

## Things to know

- **Security:** the folder is shared with an "*people in your organization – can edit*" link, which everyone needs in order to upload. So anyone in the company who has the link could also change files directly in OneDrive. **Admin and Operator roles are enforced by the MPAudioCue app, not by Microsoft.** If you need hard restrictions, share the folder with specific people only (OneDrive → Manage access) instead of the organization link.
- **Space:** 10,000 songs is roughly 50–100 GB, which counts against the owner's OneDrive quota (usually 1 TB or more).
- **Two people editing at once:** the app detects it and retries automatically. Songs can be uploaded by many people at the same time.
- **Large song groups:** one group holds roughly 1,500 songs. Split bigger ones.
- **Desktop app:** the Library and Connection menu are in the browser version only for now.
- **Local library and Google Drive** were added later, with the same screens and rules. The Local library has no people or teams, because it's one computer.

## What was tested (v0.5)

- **Connections:** the Connection menu, switching between Local, OneDrive and Google Drive, the setup dialogs, and library songs refusing to play from the wrong connection (with an explanation). Tested end to end in the browser.
- **Google Drive backend:** tested against a **simulated** Drive API: sign-in, setup, sharing that follows People, 6 MB chunked uploads, song list paging, data files with save conflicts, download, and both kinds of delete. Not yet tested against a real Google account.

## What was tested (v0.4)

- The Library was tested end to end on one computer with two people (admin + operator): uploading, search, song groups, people, teams, assignments, My Songs, loading a group onto a deck and playing it, saving and reopening a show, permissions, deleting with cleanup, and a 10,000-song list (shown in 16 ms, searched in 15 ms).
- The OneDrive connection was tested against a **simulated** Microsoft Graph that follows Microsoft's documented API: setup, the share link, small and 12 MB chunked uploads, song list paging, save conflicts, a second person opening the folder, download, and delete.
- **Not yet tested against a real Microsoft 365 tenant.** The first sign-in and **Set up library** on your company account is the real test. If anything fails, send the error message.
