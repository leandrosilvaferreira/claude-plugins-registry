/**
 * Validators for hook event types with standard output only (no hookSpecificOutput in the
 * SDK schema). Import them from the hook-schema.mjs barrel.
 *
 * @module validate/hook-schema-standard
 */

import { validateStandardOutput } from "./hook-schema-helpers.mjs";

/** @typedef {import("./hook-schema-helpers.mjs").ValidationResult} ValidationResult */

/**
 * Validates StopFailure hook output. Fires when the Stop turn itself errors.
 * @param {string} stdout @param {number} exitCode @returns {ValidationResult}
 */
export function validateStopFailureOutput(stdout, exitCode) {
  return validateStandardOutput(stdout, exitCode);
}

/**
 * Validates Interrupt hook output. Fires when an interrupt ends the main turn; the
 * runtime ignores its output.
 * @param {string} stdout @param {number} exitCode @returns {ValidationResult}
 */
export function validateInterruptOutput(stdout, exitCode) {
  return validateStandardOutput(stdout, exitCode);
}

/**
 * Validates PostCompact hook output. Fires after context compaction completes.
 * @param {string} stdout @param {number} exitCode @returns {ValidationResult}
 */
export function validatePostCompactOutput(stdout, exitCode) {
  return validateStandardOutput(stdout, exitCode);
}

/**
 * Validates TeammateIdle hook output. Fires when a teammate session becomes idle.
 * @param {string} stdout @param {number} exitCode @returns {ValidationResult}
 */
export function validateTeammateIdleOutput(stdout, exitCode) {
  return validateStandardOutput(stdout, exitCode);
}

/**
 * Validates TaskCreated hook output. Fires when a background task is created.
 * @param {string} stdout @param {number} exitCode @returns {ValidationResult}
 */
export function validateTaskCreatedOutput(stdout, exitCode) {
  return validateStandardOutput(stdout, exitCode);
}

/**
 * Validates TaskCompleted hook output. Fires when a background task completes.
 * @param {string} stdout @param {number} exitCode @returns {ValidationResult}
 */
export function validateTaskCompletedOutput(stdout, exitCode) {
  return validateStandardOutput(stdout, exitCode);
}

/**
 * Validates ConfigChange hook output. Fires when settings/skills config
 * changes on disk (user, project, local, policy, or skills source).
 * @param {string} stdout @param {number} exitCode @returns {ValidationResult}
 */
export function validateConfigChangeOutput(stdout, exitCode) {
  return validateStandardOutput(stdout, exitCode);
}

/**
 * Validates WorktreeRemove hook output. Fires after a worktree is removed.
 * @param {string} stdout @param {number} exitCode @returns {ValidationResult}
 */
export function validateWorktreeRemoveOutput(stdout, exitCode) {
  return validateStandardOutput(stdout, exitCode);
}

/**
 * Validates InstructionsLoaded hook output. Fires when a CLAUDE.md/memory
 * file is loaded (session start, nested traversal, glob match, include, compact).
 * @param {string} stdout @param {number} exitCode @returns {ValidationResult}
 */
export function validateInstructionsLoadedOutput(stdout, exitCode) {
  return validateStandardOutput(stdout, exitCode);
}

/**
 * Validates DirectoryAdded hook output. Fires when a working-directory root is added.
 * @param {string} stdout @param {number} exitCode @returns {ValidationResult}
 */
export function validateDirectoryAddedOutput(stdout, exitCode) {
  return validateStandardOutput(stdout, exitCode);
}
