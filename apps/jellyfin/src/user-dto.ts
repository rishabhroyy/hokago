import { toJellyfinId } from "./ids.js";

export interface JfIdentity {
  username: string;
  profileId: string;
  profileName: string;
}

/** Login name that selects this profile again: "alice" or "alice/Kids". */
export function jellyfinUserName(id: Pick<JfIdentity, "username" | "profileName">): string {
  return id.profileName.toLowerCase() === id.username.toLowerCase() ? id.username : `${id.username}/${id.profileName}`;
}

/**
 * UserDto. The policy is what makes Infuse hide what we can't do: never
 * admin, no deletion, no transcoding, no management — downloads stay on
 * (Infuse's offline downloads use the plain stream endpoint).
 */
export function userDto(id: JfIdentity, serverId: string) {
  return {
    Name: jellyfinUserName(id),
    ServerId: serverId,
    Id: toJellyfinId(id.profileId),
    HasPassword: true,
    HasConfiguredPassword: true,
    HasConfiguredEasyPassword: false,
    EnableAutoLogin: false,
    Configuration: {
      PlayDefaultAudioTrack: true,
      SubtitleLanguagePreference: "",
      DisplayMissingEpisodes: false,
      GroupedFolders: [],
      SubtitleMode: "Default",
      DisplayCollectionsView: false,
      EnableLocalPassword: false,
      OrderedViews: [],
      LatestItemsExcludes: [],
      MyMediaExcludes: [],
      HidePlayedInLatest: true,
      RememberAudioSelections: true,
      RememberSubtitleSelections: true,
      EnableNextEpisodeAutoPlay: true,
    },
    Policy: {
      IsAdministrator: false,
      IsHidden: true,
      IsDisabled: false,
      EnableCollectionManagement: false,
      EnableSubtitleManagement: false,
      EnableLyricManagement: false,
      BlockedTags: [],
      AllowedTags: [],
      EnableUserPreferenceAccess: false,
      AccessSchedules: [],
      BlockUnratedItems: [],
      EnableRemoteControlOfOtherUsers: false,
      EnableSharedDeviceControl: false,
      EnableRemoteAccess: true,
      EnableLiveTvManagement: false,
      EnableLiveTvAccess: false,
      EnableMediaPlayback: true,
      EnableAudioPlaybackTranscoding: false,
      EnableVideoPlaybackTranscoding: false,
      EnablePlaybackRemuxing: false,
      ForceRemoteSourceTranscoding: false,
      EnableContentDeletion: false,
      EnableContentDeletionFromFolders: [],
      EnableContentDownloading: true,
      EnableSyncTranscoding: false,
      EnableMediaConversion: false,
      EnabledDevices: [],
      EnableAllDevices: true,
      EnabledChannels: [],
      EnableAllChannels: false,
      EnabledFolders: [],
      EnableAllFolders: true,
      InvalidLoginAttemptCount: 0,
      LoginAttemptsBeforeLockout: -1,
      MaxActiveSessions: 0,
      EnablePublicSharing: false,
      BlockedMediaFolders: [],
      BlockedChannels: [],
      RemoteClientBitrateLimit: 0,
      AuthenticationProviderId: "hokago",
      PasswordResetProviderId: "hokago",
      SyncPlayAccess: "None",
    },
  };
}
