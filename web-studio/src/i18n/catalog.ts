/**
 * Composition des catalogues par zone. Pour ajouter une zone : créer
 * `messages/fr/<zone>.ts` (source de vérité) et `messages/en/<zone>.ts` (typé
 * `Record<keyof typeof frZone, string>`), puis les ajouter ci-dessous.
 */
import { frWorkspace } from "./messages/fr/workspace";
import { enWorkspace } from "./messages/en/workspace";
import { frShell } from "./messages/fr/shell";
import { enShell } from "./messages/en/shell";
import { frSettings } from "./messages/fr/settings";
import { enSettings } from "./messages/en/settings";
import { frCommands } from "./messages/fr/commands";
import { enCommands } from "./messages/en/commands";
import { frVisual } from "./messages/fr/visual";
import { enVisual } from "./messages/en/visual";
import { frRaster } from "./messages/fr/raster";
import { enRaster } from "./messages/en/raster";
import { frRasterPanels } from "./messages/fr/rasterPanels";
import { enRasterPanels } from "./messages/en/rasterPanels";
import { frRasterAdjust } from "./messages/fr/rasterAdjust";
import { enRasterAdjust } from "./messages/en/rasterAdjust";
import { frRasterIo } from "./messages/fr/rasterIo";
import { enRasterIo } from "./messages/en/rasterIo";

export const fr = {
  ...frWorkspace,
  ...frShell,
  ...frSettings,
  ...frCommands,
  ...frVisual,
  ...frRaster,
  ...frRasterPanels,
  ...frRasterAdjust,
  ...frRasterIo,
} as const;

export type MessageKey = keyof typeof fr;

/** Clés de pluriel : `x_one` + `x_other` s'appellent avec `tn("x", n)`. */
export type PluralKey = {
  [K in MessageKey]: K extends `${infer B}_other` ? B : never;
}[MessageKey];

export const en: Record<MessageKey, string> = {
  ...enWorkspace,
  ...enShell,
  ...enSettings,
  ...enCommands,
  ...enVisual,
  ...enRaster,
  ...enRasterPanels,
  ...enRasterAdjust,
  ...enRasterIo,
};

export const catalogs: Record<"fr" | "en", Record<string, string>> = { fr, en };
