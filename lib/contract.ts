import type { IslandSettings } from "./settings.ts";
import type { IslandAlert, IslandThread } from "./tracker.ts";
export interface IslandSnapshot {
  revision: number;
  settings: IslandSettings;
  threads: IslandThread[];
  alerts: IslandAlert[];
}
