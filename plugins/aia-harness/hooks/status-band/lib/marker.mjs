/**
 * Reads `enabledPlugins` from one settings file's raw text.
 * @param {string | undefined} text
 * @returns {Record<string, unknown>}
 */
function pluginsOf(text) {
  if (typeof text !== "string") return {};
  try {
    // A BOM makes JSON.parse throw, which disables the file on purpose.
    const plugins = JSON.parse(text)?.enabledPlugins;
    return plugins && typeof plugins === "object" ? plugins : {};
  } catch {
    return {};
  }
}

/**
 * Decides whether the status band is enabled for a project.
 * @param {string | undefined} settingsText Raw text of `<project>/.claude/settings.json`.
 * @param {string | undefined} [localText] Raw text of `<project>/.claude/settings.local.json`; its keys override the shared file.
 * @returns {boolean} True when the merged `enabledPlugins` has an `aia-harness@*` key set to `true`.
 */
export function isBandEnabled(settingsText, localText) {
  const merged = { ...pluginsOf(settingsText), ...pluginsOf(localText) };
  return Object.entries(merged).some(
    ([key, value]) => key.startsWith("aia-harness@") && value === true,
  );
}
