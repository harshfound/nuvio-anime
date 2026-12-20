/**
 * Defensively parsed, zero-config user settings schema for modern Nuvio plugins.
 */

import type { UserConfig } from "./types";

export type AudioFilter = "all" | "sub" | "dub";
export type MinQuality = "any" | "720p" | "1080p";

export interface PluginSettings {
  readonly audioFilter: AudioFilter;
  readonly minQuality: MinQuality;
  readonly hideHardsub: boolean;
  readonly preferDub: boolean;
  readonly preferredSubLang: string;
  readonly showBitrate: boolean;
  readonly showSize: boolean;
  readonly customOrigin: string;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  audioFilter: "all",
  minQuality: "any",
  hideHardsub: false,
  preferDub: false,
  preferredSubLang: "en",
  showBitrate: true,
  showSize: true,
  customOrigin: "",
};

const HTTPS_RE = /^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?\/?$/i;

export function normalizeHttpsOrigin(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  return HTTPS_RE.test(s) ? s.replace(/\/+$/, "") : "";
}

function toBool(v: unknown, fb: boolean): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const l = v.trim().toLowerCase();
    if (l === "true" || l === "1" || l === "yes") return true;
    if (l === "false" || l === "0" || l === "no") return false;
  }
  return fb;
}

export function parseUserSettings(cfg?: UserConfig | PluginSettings): PluginSettings {
  if (!cfg || typeof cfg !== "object") return DEFAULT_SETTINGS;
  const a = typeof cfg["audioFilter"] === "string" ? cfg["audioFilter"].trim().toLowerCase() : "";
  const q = typeof cfg["minQuality"] === "string" ? cfg["minQuality"].trim().toLowerCase() : "";
  const l = typeof cfg["preferredSubLang"] === "string"
    ? cfg["preferredSubLang"].trim().toLowerCase().replace(/_/g, "-")
    : "";
  return {
    audioFilter: a === "sub" || a === "dub" || a === "all" ? a : "all",
    minQuality: q === "720p" || q === "1080p" || q === "any" ? q : "any",
    hideHardsub: toBool(cfg["hideHardsub"], false),
    preferDub: toBool(cfg["preferDub"], false),
    preferredSubLang: /^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/.test(l) ? l : "en",
    showBitrate: toBool(cfg["showBitrate"], true),
    showSize: toBool(cfg["showSize"], true),
    customOrigin: normalizeHttpsOrigin(cfg["customOrigin"]),
  };
}
