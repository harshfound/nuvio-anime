import type {
  AudioCategory,
  DiagnosticEvent,
  SkipMarker,
  StreamPresentation,
  StreamSource,
  SubtitleTrack,
  SubtitleType,
} from "../../../vesper-sdk/sdk";
import { flixCloudExtractor } from "./flixcloud";
import { gotakuPlayExtractor } from "./gotakuplay";
import { krussdomiExtractor } from "./krussdomi";
import { megaPlayExtractor } from "./megaplay";
import { vidCacheExtractor } from "./vidcache";

export interface ExtractorInput {
  embedUrl: string;
  referer: string;
  extensionId: string;
  providerAlias?: string;
  server: string;
  category: AudioCategory;
  subType?: SubtitleType;
  presentation?: StreamPresentation;
  serverBonus?: number;
  timeoutMs?: number;
  cancelToken?: string;
}

export interface ExtractorOutput {
  sources: StreamSource[];
  subtitles: SubtitleTrack[];
  skipMarkers: SkipMarker[];
  diagnostics: DiagnosticEvent[];
}

export interface VideoExtractor {
  readonly id: string;
  readonly name: string;
  canHandle(embedUrl: string): boolean;
  extract(input: ExtractorInput): Promise<ExtractorOutput>;
}

export function emptyExtractorOutput(): ExtractorOutput {
  return { sources: [], subtitles: [], skipMarkers: [], diagnostics: [] };
}

export const ALL_EXTRACTORS: readonly VideoExtractor[] = [
  megaPlayExtractor,
  krussdomiExtractor,
  flixCloudExtractor,
  gotakuPlayExtractor,
  vidCacheExtractor,
];

export {
  megaPlayExtractor,
  krussdomiExtractor,
  flixCloudExtractor,
  gotakuPlayExtractor,
  vidCacheExtractor,
};
