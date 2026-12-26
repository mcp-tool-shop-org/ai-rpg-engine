export type {
  AudioDomain,
  AudioCommand,
  DuckingRule,
  StingDuckOption,
  ScheduleStingOptions,
  CooldownEntry,
  AudioDirectorConfig,
  ScheduleWarning,
  SoundLookup,
} from './types.js';

export {
  DEFAULT_DOMAIN_PRIORITIES,
  DEFAULT_DUCKING_RULES,
} from './types.js';

export { AudioDirector } from './director.js';

export {
  scheduleAll,
  scheduleSfx,
  scheduleAmbient,
  scheduleMusic,
  scheduleVoice,
  compareAudioCommands,
} from './scheduler.js';
