// MPAudioCue browser version: library connection defaults for EVERYONE who opens this site.
// (Each person can also change these in the app: Connection → Connection settings…)
export default {
  // Which connection a first-time visitor starts with: 'local', 'onedrive' or 'google'
  defaultConnection: 'local',

  // ---- OneDrive (company Microsoft 365) — see LIBRARY-SETUP.md
  clientId: '', // Entra ID → App registrations → MPAudioCue → Application (client) ID
  tenantId: '', // Entra ID → Overview → Directory (tenant) ID
  sharedFolderUrl: '', // made by "Set up library" (link to the shared MPAudioCue folder)

  // ---- Google Drive (personal account, shareable) — see LIBRARY-SETUP.md
  google: {
    clientId: '', // Google Cloud → Google Auth platform → Clients → Web client ID (…apps.googleusercontent.com)
    folderUrl: '', // made by "Set up library" (https://drive.google.com/drive/folders/…)
  },
};
