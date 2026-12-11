/**
 * Jellyfin wire shapes — hand-written, clean-room, only the fields this layer
 * sets (from general knowledge of the public REST API; no Jellyfin code).
 * PascalCase on the wire, durations in 100ns ticks, ids as 32-hex GUIDs.
 */

export type JfItemType = "Movie" | "Series" | "Season" | "Episode" | "CollectionFolder";

export interface JfUserItemData {
  PlaybackPositionTicks: number;
  PlayCount: number;
  IsFavorite: boolean;
  Played: boolean;
  LastPlayedDate?: string;
  PlayedPercentage?: number;
  UnplayedItemCount?: number;
  Key: string;
  ItemId: string;
}

export interface JfMediaStream {
  Index: number;
  Type: "Video" | "Audio" | "Subtitle" | "Attachment" | "Data";
  Codec?: string;
  Profile?: string;
  Language?: string;
  Title?: string;
  DisplayTitle?: string;
  IsDefault: boolean;
  IsForced: boolean;
  IsHearingImpaired?: boolean;
  IsExternal: boolean;
  IsTextSubtitleStream?: boolean;
  SupportsExternalStream?: boolean;
  DeliveryMethod?: "Embed" | "External";
  DeliveryUrl?: string;
  Width?: number;
  Height?: number;
  BitDepth?: number;
  RealFrameRate?: number;
  AverageFrameRate?: number;
  VideoRange?: "SDR" | "HDR";
  Channels?: number;
  SampleRate?: number;
}

export interface JfMediaSource {
  Protocol: "File" | "Http";
  Id: string;
  Path?: string;
  Type: "Default";
  Container?: string;
  Size?: number;
  Name: string;
  IsRemote: boolean;
  ETag?: string;
  RunTimeTicks?: number;
  ReadAtNativeFramerate: boolean;
  IgnoreDts: boolean;
  IgnoreIndex: boolean;
  GenPtsInput: boolean;
  SupportsTranscoding: boolean;
  SupportsDirectStream: boolean;
  SupportsDirectPlay: boolean;
  IsInfiniteStream: boolean;
  RequiresOpening: boolean;
  RequiresClosing: boolean;
  RequiresLooping: boolean;
  SupportsProbing: boolean;
  MediaStreams: JfMediaStream[];
  MediaAttachments: unknown[];
  Formats: string[];
  Bitrate?: number;
  DefaultAudioStreamIndex?: number;
  DefaultSubtitleStreamIndex?: number;
  DirectStreamUrl?: string;
  HasSegments?: boolean;
}

export interface JfBaseItem {
  Id: string;
  ServerId: string;
  Name: string;
  Type: JfItemType;
  IsFolder: boolean;
  MediaType?: "Video" | "Unknown";
  CollectionType?: "movies" | "tvshows";
  SortName?: string;
  OriginalTitle?: string;
  Overview?: string;
  ProductionYear?: number;
  PremiereDate?: string;
  DateCreated?: string;
  CommunityRating?: number;
  Genres?: string[];
  GenreItems?: { Name: string; Id: string }[];
  Studios?: { Name: string; Id: string }[];
  Tags?: string[];
  People?: unknown[];
  ProviderIds?: Record<string, string>;
  RunTimeTicks?: number;
  ParentId?: string;
  SeriesId?: string;
  SeriesName?: string;
  SeasonId?: string;
  SeasonName?: string;
  IndexNumber?: number;
  ParentIndexNumber?: number;
  ChildCount?: number;
  RecursiveItemCount?: number;
  Container?: string;
  HasSubtitles?: boolean;
  LocationType: "FileSystem" | "Virtual";
  ImageTags: Record<string, string>;
  BackdropImageTags: string[];
  ParentBackdropItemId?: string;
  ParentBackdropImageTags?: string[];
  SeriesPrimaryImageTag?: string;
  ParentPrimaryImageItemId?: string;
  ParentPrimaryImageTag?: string;
  ParentThumbItemId?: string;
  ParentThumbImageTag?: string;
  PrimaryImageAspectRatio?: number;
  UserData?: JfUserItemData;
  MediaSources?: JfMediaSource[];
  MediaStreams?: JfMediaStream[];
  CanDelete: boolean;
  CanDownload: boolean;
  /** Ties Episode/Season lists to Infuse's library grouping. */
  DisplayPreferencesId?: string;
}

export interface JfQueryResult<T> {
  Items: T[];
  TotalRecordCount: number;
  StartIndex: number;
}
