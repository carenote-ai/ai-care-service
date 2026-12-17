export { CONFIG_PATH_ENV, ConfigError, defaultConfigPath, loadAppliedConfig, loadAppliedConfigForStartup, loadConfig, loadConfigForStartup, parseAppliedConfig, parseConfig, type AppliedConfig, type ConfigProblem, type LoadConfigOptions } from "./load.js";
export { applyFallSensitivityPreset, FALL_SENSITIVITY_KEYS } from "./fall-sensitivity.js";
export { FALL_SENSITIVITY_PRESETS, fallConfigSchema, PROFILE_NAMES, type DetectionConfig, type FallSensitivityPresetName, type FallSensitivityPresetValues, type ProfileName } from "./schema.js";
