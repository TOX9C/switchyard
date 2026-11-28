// Loaded as a blocking script in <head> so a forced theme applies before
// first paint. The CSP forbids inline scripts, so this is its own file.
import { applyTheme, readThemePref } from "./theme.ts";

applyTheme(readThemePref());
