// Names and identifiers in one place. "Rex" is Superlogical's product; this project is unofficial.

import ids from "../extension/ids.json" with { type: "json" };

export const PRODUCT_NAME = "Panes";
/** The extension's name in the browser and the store. */
export const LISTING_NAME = "Panes: Browser Sync powered by Rex";
/** The GitHub repository: the extension's homepage. */
export const REPOSITORY = "omarestrella/panes";
export const VERSION = "0.1.3";

/** The extension's IDs: the Rex server must allow these origins. `store` is filled in after the first upload. */
export const EXTENSION_IDS: string[] = [ids.dev, ids.store].filter((x): x is string => typeof x === "string" && x.length === 32);
