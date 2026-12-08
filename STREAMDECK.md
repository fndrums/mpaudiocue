# Elgato Stream Deck with MPAudioCue

MPAudioCue comes with its own **Stream Deck plugin**. It works with both the **browser version** and the **desktop app**. Keys show the cue name, whether it's playing, and the time remaining, live.

## 1. Install the plugin (once per computer)
- Double-click **`MPAudioCue.streamDeckPlugin`**. The Stream Deck app opens and installs it.
  - Browser version: get the file from **View → Stream Deck… → Download the plugin**.
  - Project folder: the file is in `streamdeck/dist/`.
- Requires Stream Deck app **7.1 or newer**, on macOS 12+ or Windows 10+.

## 2. Switch on Stream Deck control in MPAudioCue
- **Desktop app:** it's on automatically.
- **Browser version:**
  1. Click **🎛 Stream Deck** (top right), or go to **View → Stream Deck…**.
  2. Tick **"Let the Stream Deck control MPAudioCue"**.
  3. Chrome / Edge asks once whether the site may connect to devices on this computer or your local network. Click **Allow**.

  MPAudioCue only connects to the plugin on the same computer (127.0.0.1). The site must be opened over **https://** (GitHub Pages or IIS with a certificate), or Chrome won't allow it.

The **🎛** indicator turns green ("Stream Deck ✓") when it's connected.

## 3. Put actions on your keys
In the Stream Deck app, open the **MPAudioCue** category and drag actions onto keys:

| Action | What it does | Key shows |
|---|---|---|
| **Play Cue** | Choose **Deck** and **Cue** from the list (or type the number). When pressed: **Play from IN**, **Play / pause this cue**, **Select only**, or **Stop this cue**. | Cue number and name. Green + time left while playing, amber when paused, blue outline when armed, "no such cue" if it's not in the show. |
| **Deck Control** | Deck A or B: **GO** (selected cue from IN), **Play / Pause**, **Stop**, **Fade out** (optional seconds), **Next / Previous cue**, **Loop**. | The playing cue and time left, or the armed cue. |
| **Crossfade** | From the playing deck (automatic), or fixed A→B / B→A, with optional seconds. | The direction and time. |
| **Stop All** | Stops both decks. | Bright red while anything is playing. |
| **Master Mute** | Mutes / unmutes. | "MUTED" in red. |
| **Volume** (Stream Deck + dials) | Turn: Deck A, Deck B or Master volume. Press: decks go back to 0 dB, master mutes / unmutes. | Level bar and % on the touch strip. |

Cue numbers never change when you reorder songs, so a key for **A3** always plays the same song.

## Good to know
- MPAudioCue can be in the **background**: keys work while you use other windows. In the browser version, keep the MPAudioCue tab open.
- Only **one** MPAudioCue window is controlled at a time: the most recently connected one.
- If MPAudioCue isn't connected, keys say **"not connected"**, and pressing one shows a ⚠ on the key.
- **Company computers:** your IT team can pre-approve the browser permission for your MPAudioCue site with a Chrome / Edge enterprise policy for "local network access", so nobody sees the prompt. Installing a Stream Deck plugin is a per-user action in the Stream Deck app. If plugins are blocked, ask IT to allow this one.
- **Port:** the plugin uses **8724** on this computer. If another program uses that port, the plugin's settings panel says so.

## Without the plugin (fallback)
- **Stream Deck Hotkey** actions can press MPAudioCue's keyboard shortcuts (Space play/pause, Enter GO, Esc stop, Shift+Esc stop all, ←/→ jump, ↑/↓ select, F fade, X crossfade, M mute). The MPAudioCue window **must be in front** for this to work.
- **Desktop app only:** Bitfocus Companion and similar tools can use the web-address control (View → Remote Control (HTTP / Companion)…).

## What was tested
- The **real plugin** (the same file you install) was run against a **simulated Stream Deck app** and a simulated MPAudioCue. Checked: key images (offline, playing, paused, armed, missing cue), key presses becoming the right commands, the volume dial (turn and press), alerts when a command fails, the settings panel's cue list, and reconnecting.
- The **full chain** (simulated Stream Deck → real plugin → real MPAudioCue, with audio playing) was tested in **both the browser version and the desktop app**. Checked: Play Cue (GO and play/pause), Deck play/pause, Crossfade, volume dial, Master Mute, Stop All, control while MPAudioCue is in the background, and switching control off and on.
- The plugin passes Elgato's own validator (`streamdeck validate`), and the manifest passes Elgato's official schema.
- **Not tested on a physical Stream Deck** (none was available). The first time you install it, try each action once before a show.
