// Audio Director — cue scheduling with priority, cooldowns, and ducking

import type { NarrationPlan } from '@ai-rpg-engine/presentation';
import { validateNarrationPlan } from '@ai-rpg-engine/presentation';
import type {
  AudioCommand,
  AudioDomain,
  AudioDirectorConfig,
  CooldownEntry,
  DuckingRule,
  ScheduleStingOptions,
  ScheduleWarning,
  SoundLookup,
  StingDuckOption,
} from './types.js';
import { DEFAULT_DOMAIN_PRIORITIES, DEFAULT_DUCKING_RULES } from './types.js';
import { scheduleAll, compareAudioCommands } from './scheduler.js';

/**
 * Deterministic audio cue scheduling engine.
 *
 * Time is an explicit input: callers pass `now` (a monotonic ms timestamp from
 * the game clock) to {@link schedule} and {@link isOnCooldown}. The class never
 * reads the wall clock, so identical inputs + identical `now` always produce the
 * identical command stream — a requirement of the engine's determinism contract.
 */
const DEFAULT_COOLDOWN_MS = 2000;
const VALID_AUDIO_DOMAINS = new Set<string>(['voice', 'sfx', 'ambient', 'music']);

export class AudioDirector {
  private cooldowns = new Map<string, CooldownEntry>();
  private stingCooldowns = new Map<string, CooldownEntry>();
  private activeLayers = new Map<string, { domain: AudioDomain; resourceId: string }>();
  /** Current music stem resourceId (resolved hash or logical trackId). */
  private activeMusicId: string | null = null;
  private duckingRules: DuckingRule[];
  private domainPriorities: Record<AudioDomain, number>;
  private defaultCooldownMs: number;
  private cooldownOverrides: Record<string, number>;
  private onWarn?: (warning: ScheduleWarning) => void;
  private lastWarnings: ScheduleWarning[] = [];
  private soundRegistry?: SoundLookup;
  private variantRoll: number;

  constructor(config?: AudioDirectorConfig) {
    const rawDefault = config?.defaultCooldownMs;
    this.defaultCooldownMs =
      typeof rawDefault === 'number' && Number.isFinite(rawDefault) && rawDefault >= 0
        ? rawDefault
        : DEFAULT_COOLDOWN_MS;
    const normalizedOverrides: Record<string, number> = {};
    if (config?.cooldownMs) {
      for (const [key, value] of Object.entries(config.cooldownMs)) {
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          normalizedOverrides[key] = value;
        }
      }
    }
    this.cooldownOverrides = normalizedOverrides;
    this.duckingRules = config?.duckingRules
      ? config.duckingRules.map((rule) => ({ ...rule }))
      : DEFAULT_DUCKING_RULES.map((rule) => ({ ...rule }));
    this.domainPriorities = config?.domainPriorities
      ? { ...config.domainPriorities }
      : { ...DEFAULT_DOMAIN_PRIORITIES };
    this.onWarn = config?.onWarn;
    this.soundRegistry = config?.soundRegistry;
    const roll = config?.variantRoll;
    this.variantRoll = typeof roll === 'number' && Number.isFinite(roll) ? roll : 0;
  }

  /** Resolve the cooldown key for a command: logical effectId when rewritten to a hash/variant, else resourceId. */
  private cooldownKey(cmd: AudioCommand): string {
    return typeof cmd.params.effectId === 'string' && cmd.params.effectId.length > 0
      ? cmd.params.effectId
      : cmd.resourceId;
  }

  /** Resolve the cooldown for a resource: per-resource override, else the default. */
  private cooldownFor(resourceId: string): number {
    const override = this.cooldownOverrides[resourceId];
    return typeof override === 'number' && Number.isFinite(override) && override >= 0
      ? override
      : this.defaultCooldownMs;
  }

  private isEntryOnCooldown(entry: CooldownEntry | undefined, now: number): boolean {
    if (!Number.isFinite(now)) return true;
    if (!entry) return false;
    if (!Number.isFinite(entry.lastPlayedMs)) return false;
    // Clock regression (e.g. save load / reset) must not permanently lock a sound.
    if (now < entry.lastPlayedMs) return false;
    return now - entry.lastPlayedMs < entry.cooldownMs;
  }

  /**
   * Convert a NarrationPlan into sequenced AudioCommands, applying cooldowns and ducking.
   *
   * @param plan The narration plan to schedule.
   * @param now  Current time in ms from the caller's clock. Explicit (not wall
   *             time) so scheduling stays deterministic and replayable.
   */
  schedule(plan: NarrationPlan, now: number): AudioCommand[] {
    this.lastWarnings = [];

    // Guard the untrusted-input boundary. scheduleAll() reads plan.sceneText.split,
    // plan.sfx.map, plan.ambientLayers.map with no checks, so a plan a consumer
    // built by hand (missing a field) would crash with a raw ".map of undefined".
    const errors = validateNarrationPlan(plan);
    if (errors.length > 0) {
      // A non-object plan (null/undefined/primitive) has nothing schedulable and
      // would otherwise throw a raw TypeError downstream — hard-throw a structured
      // error instead, matching the engine's "invalid input that would crash anyway"
      // rule.
      const rootError = errors.find((e) => e.field === 'root');
      if (rootError) {
        throw new Error(
          `[audio-director] schedule() received an invalid NarrationPlan: ${rootError.message}. ` +
            `Pass a NarrationPlan object (see @ai-rpg-engine/presentation).`,
        );
      }

      // Otherwise it is an incomplete-but-object plan (a likely consumer mistake).
      // Degrade: surface each problem as a structured, actionable warning naming
      // the field, and return no commands rather than crashing on a missing array.
      for (const e of errors) {
        const warning: ScheduleWarning = {
          field: e.field,
          message: `${e.message} (audio-director skipped scheduling this plan; fix the field above)`,
        };
        this.lastWarnings.push(warning);
        this.onWarn?.(warning);
      }
      return [];
    }

    const raw = scheduleAll(plan, this.domainPriorities);
    const resolved = this.soundRegistry
      ? raw.map((cmd) => this.resolveCommand(cmd))
      : raw;

    // Filter out cooled-down SFX resources, including duplicates within the same
    // NarrationPlan batch (F-c7d7f1ac). Scoped to domain === 'sfx' so sting
    // cooldowns never suppress loop-stem music or voice playback (F-3cabf273).
    // Key by logical effectId so per-resource cooldownMs overrides still apply
    // when soundRegistry rewrites resourceId to a hash (F-5651113e).
    // Emit a structured warning when `now` is non-finite (F-d78782c5), keeping
    // fail-closed suppression on SFX playback.
    const nowFinite = Number.isFinite(now);
    if (!nowFinite) {
      const warning: ScheduleWarning = {
        field: 'now',
        message: `schedule() received a non-finite clock value (${String(now)}); SFX playback was suppressed (pass a finite ms timestamp)`,
      };
      this.lastWarnings.push(warning);
      this.onWarn?.(warning);
    }
    const playedSfxInBatch = new Set<string>();
    const filtered = resolved.filter((cmd) => {
      if (cmd.action !== 'play' || cmd.domain !== 'sfx') return true;
      const cdKey = this.cooldownKey(cmd);
      if (this.isEntryOnCooldown(this.cooldowns.get(cdKey), now)) return false;
      const cd = this.cooldownFor(cdKey);
      if (cd > 0) {
        if (playedSfxInBatch.has(cdKey)) return false;
        playedSfxInBatch.add(cdKey);
      }
      return true;
    });

    // Update cooldowns for played resources (only when `now` is finite so NaN
    // never poisons the cooldown map).
    if (nowFinite) {
      for (const cmd of filtered) {
        if (cmd.action === 'play' && cmd.domain === 'sfx') {
          const cdKey = this.cooldownKey(cmd);
          this.cooldowns.set(cdKey, {
            resourceId: cdKey,
            lastPlayedMs: now,
            cooldownMs: this.cooldownFor(cdKey),
          });
        }
      }
    }

    // Track active ambient layers
    for (const cmd of filtered) {
      if (cmd.domain === 'ambient') {
        if (cmd.action === 'stop') {
          this.activeLayers.delete(cmd.resourceId);
        } else {
          this.activeLayers.set(cmd.resourceId, {
            domain: 'ambient',
            resourceId: cmd.resourceId,
          });
        }
      }
    }

    // Music stem: a new play/crossfade stops the previous track with the
    // incoming fadeMs, then plays the new one (F-c53caff0). Cooldown clock
    // is not touched (OPEN F-a360ad62).
    // F-a9978e13: stop with omitted trackId (`''`) stops the current activeMusicId;
    // play/crossfade with omitted/empty trackId warns and is skipped.
    // F-c0609f86: intensify/soften with omitted/empty trackId target activeMusicId
    // when active, or warn and drop when no music track is active.
    const crossfadeStops: AudioCommand[] = [];
    const droppedMusic = new Set<AudioCommand>();
    const rewrittenMusic = new Map<AudioCommand, AudioCommand>();
    for (const cmd of filtered) {
      if (cmd.domain !== 'music') continue;
      if (cmd.action === 'stop') {
        if (cmd.resourceId === '') {
          if (this.activeMusicId !== null) {
            const prevActiveMusicId = this.activeMusicId;
            rewrittenMusic.set(cmd, { ...cmd, resourceId: prevActiveMusicId });
            this.activeLayers.delete(prevActiveMusicId);
            this.activeMusicId = null;
          } else {
            droppedMusic.add(cmd);
          }
        } else {
          this.activeLayers.delete(cmd.resourceId);
          if (this.activeMusicId === cmd.resourceId) this.activeMusicId = null;
        }
        continue;
      }
      if (cmd.action === 'intensify' || cmd.action === 'soften') {
        if (cmd.resourceId === '') {
          if (this.activeMusicId !== null) {
            rewrittenMusic.set(cmd, { ...cmd, resourceId: this.activeMusicId });
          } else {
            const warning: ScheduleWarning = {
              field: 'musicCue.trackId',
              message: `musicCue with action "${cmd.action}" requires an active music track or non-empty trackId (skipped)`,
            };
            this.lastWarnings.push(warning);
            this.onWarn?.(warning);
            droppedMusic.add(cmd);
          }
        }
        continue;
      }
      if (cmd.action === 'play' || cmd.action === 'crossfade') {
        if (cmd.resourceId === '') {
          const warning: ScheduleWarning = {
            field: 'musicCue.trackId',
            message: `musicCue with action "${cmd.action}" requires a non-empty trackId (skipped)`,
          };
          this.lastWarnings.push(warning);
          this.onWarn?.(warning);
          droppedMusic.add(cmd);
          continue;
        }
        if (this.activeMusicId && this.activeMusicId !== cmd.resourceId) {
          this.activeLayers.delete(this.activeMusicId);
          const fadeMs = typeof cmd.params.fadeMs === 'number' ? cmd.params.fadeMs : 0;
          crossfadeStops.push({
            domain: 'music',
            action: 'stop',
            resourceId: this.activeMusicId,
            priority: cmd.priority,
            timing: cmd.timing,
            params: { fadeMs, reason: 'crossfade' },
          });
        }
        this.activeMusicId = cmd.resourceId;
        this.activeLayers.set(cmd.resourceId, {
          domain: 'music',
          resourceId: cmd.resourceId,
        });
      }
    }

    const effective =
      droppedMusic.size > 0 || rewrittenMusic.size > 0
        ? filtered
            .filter((cmd) => !droppedMusic.has(cmd))
            .map((cmd) => rewrittenMusic.get(cmd) ?? cmd)
        : filtered;

    // Add ducking commands for active triggers
    const ducking = this.buildDuckingCommands(effective);

    const all = [...crossfadeStops, ...effective, ...ducking];
    all.sort(compareAudioCommands);
    return all;
  }

  /**
   * Check whether a resource is on cooldown at time `now`.
   *
   * @param resourceId The resource to check.
   * @param now        Current time in ms from the caller's clock (explicit, not
   *                   wall time) so the check is deterministic.
   */
  isOnCooldown(resourceId: string, now: number): boolean {
    if (!Number.isFinite(now)) return true;
    return (
      this.isEntryOnCooldown(this.cooldowns.get(resourceId), now) ||
      this.isEntryOnCooldown(this.stingCooldowns.get(resourceId), now)
    );
  }

  /** Register a ducking rule. */
  addDuckingRule(rule: DuckingRule): void {
    this.duckingRules.push({ ...rule });
  }

  /** Get currently active audio layers. */
  getActiveLayers(): Map<string, { domain: AudioDomain; resourceId: string }> {
    return new Map(this.activeLayers);
  }

  /** Current music stem resourceId, or null when nothing is playing. */
  getActiveMusic(): string | null {
    return this.activeMusicId;
  }

  /**
   * Play a music sting — a short one-shot overlay (victory fanfare, defeat
   * stinger, C2 Break stun, or telegraph interruption) that layers over
   * whatever stem is already playing (F-fa44e956, F-eff561e0).
   *
   * Deliberately NOT routed through {@link schedule}'s NarrationPlan
   * pipeline: that music-domain loop owns the single-slot `activeMusicId`
   * bookkeeping — any play/crossfade there stops the previous track. A sting
   * must never do that, so this method never reads or writes `activeMusicId` /
   * `activeLayers` at all. The returned command carries a distinct
   * `action: 'sting'` (never `'play'`/`'crossfade'`/`'stop'`) so a host
   * renderer can tell at a glance that this is a fire-and-forget overlay, not
   * a stem replacement.
   *
   * Resolves a file-source `resourceId` to its ingested hash via
   * `soundRegistry`, same as a normal play command. When `opts.now` is a
   * finite number, consults {@link isOnCooldown} and writes the sting
   * resource into the cooldown clock (same shape as {@link schedule}'s sfx
   * path, F-500ba292). Omitting `now` skips the clock — time is an explicit
   * input, never invented.
   *
   * When `opts.duck` is supplied and valid, attaches the normalized duck spec
   * onto `params.duck` (and {@link scheduleStingInto} also appends a matching
   * `timing: 0` `action: 'duck'` command before sorting). Non-finite or
   * out-of-range `duckLevel`/`fadeMs` values degrade safely with a
   * {@link ScheduleWarning} without dropping the sting.
   */
  scheduleSting(
    resourceId: string,
    opts?: ScheduleStingOptions,
  ): AudioCommand | undefined {
    return this.scheduleStingInternal(resourceId, opts)?.sting;
  }

  /**
   * Insert a music sting into an already-scheduled AudioCommand array,
   * preserving {@link schedule}'s timing/priority ordering contract
   * (F-b4f0d758 / F-6d29e174 / F-eff561e0).
   *
   * When `opts.duck` is supplied and valid (and the sting is not suppressed by
   * cooldown), merges a `timing: 0` transient `duck` command targeting
   * `opts.duck.target ?? 'music'` into any existing `timing: 0` duck command
   * for the same domain (retaining the minimum `duckLevel`, matching `fadeMs`,
   * and max `priority`, mirroring {@link buildDuckingCommands}, F-a538a9b6),
   * or appends it when none exists, before sorting with
   * {@link compareAudioCommands}.
   */
  scheduleStingInto(
    commands: AudioCommand[],
    resourceId: string,
    opts?: ScheduleStingOptions,
  ): AudioCommand[] {
    const scheduled = this.scheduleStingInternal(resourceId, opts);
    if (!scheduled) return commands;
    commands.push(scheduled.sting);
    if (scheduled.duckCmd) {
      this.mergeTimingZeroDuck(commands, scheduled.duckCmd);
    }
    commands.sort(compareAudioCommands);
    return commands;
  }

  /**
   * Coalesce a transient `timing: 0` duck command into an existing `timing: 0`
   * duck command targeting the same domain (F-a538a9b6), mirroring
   * {@link buildDuckingCommands}: deeper (minimum) `duckLevel` wins with its
   * matching `fadeMs`; ties break by higher `priority`; final `priority` is
   * `Math.max`.
   */
  private mergeTimingZeroDuck(commands: AudioCommand[], incoming: AudioCommand): void {
    const existingIdx = commands.findIndex(
      (cmd) => cmd.action === 'duck' && cmd.timing === 0 && cmd.domain === incoming.domain,
    );
    if (existingIdx === -1) {
      commands.push(incoming);
      return;
    }
    const existing = commands[existingIdx];
    const existingLevel =
      typeof existing.params.duckLevel === 'number' && Number.isFinite(existing.params.duckLevel)
        ? existing.params.duckLevel
        : Number.POSITIVE_INFINITY;
    const incomingLevel = incoming.params.duckLevel as number;
    const nextPriority = Math.max(existing.priority, incoming.priority);
    if (
      incomingLevel < existingLevel ||
      (incomingLevel === existingLevel && incoming.priority > existing.priority)
    ) {
      commands[existingIdx] = {
        ...existing,
        priority: nextPriority,
        params: {
          ...existing.params,
          ...incoming.params,
        },
      };
    } else {
      commands[existingIdx] = {
        ...existing,
        priority: nextPriority,
      };
    }
  }

  private normalizeStingDuck(
    duck: StingDuckOption | undefined,
  ): { target: AudioDomain; duckLevel: number; fadeMs: number } | undefined {
    if (duck === undefined) return undefined;
    if (duck === null || typeof duck !== 'object') {
      const warning: ScheduleWarning = {
        field: 'sting.duck',
        message: 'scheduleSting() requires opts.duck to be an object when provided (duck skipped)',
      };
      this.lastWarnings.push(warning);
      this.onWarn?.(warning);
      return undefined;
    }
    const target = duck.target ?? 'music';
    if (typeof target !== 'string' || !VALID_AUDIO_DOMAINS.has(target)) {
      const warning: ScheduleWarning = {
        field: 'sting.duck.target',
        message: `scheduleSting() received an invalid duck target "${String(target)}" (duck skipped)`,
      };
      this.lastWarnings.push(warning);
      this.onWarn?.(warning);
      return undefined;
    }
    if (
      typeof duck.duckLevel !== 'number' ||
      !Number.isFinite(duck.duckLevel) ||
      duck.duckLevel < 0 ||
      duck.duckLevel > 1
    ) {
      const warning: ScheduleWarning = {
        field: 'sting.duck.duckLevel',
        message: `scheduleSting() requires finite duckLevel in [0, 1], got ${String(duck.duckLevel)} (duck skipped)`,
      };
      this.lastWarnings.push(warning);
      this.onWarn?.(warning);
      return undefined;
    }
    if (
      typeof duck.fadeMs !== 'number' ||
      !Number.isFinite(duck.fadeMs) ||
      duck.fadeMs < 0
    ) {
      const warning: ScheduleWarning = {
        field: 'sting.duck.fadeMs',
        message: `scheduleSting() requires finite fadeMs >= 0, got ${String(duck.fadeMs)} (duck skipped)`,
      };
      this.lastWarnings.push(warning);
      this.onWarn?.(warning);
      return undefined;
    }
    return {
      target: target as AudioDomain,
      duckLevel: duck.duckLevel,
      fadeMs: duck.fadeMs,
    };
  }

  private scheduleStingInternal(
    resourceId: string,
    opts?: ScheduleStingOptions,
  ): { sting: AudioCommand; duckCmd?: AudioCommand } | undefined {
    if (typeof resourceId !== 'string' || resourceId.trim().length === 0) {
      const warning: ScheduleWarning = {
        field: 'sting.resourceId',
        message: 'scheduleSting() requires a non-empty resourceId (skipped)',
      };
      this.lastWarnings.push(warning);
      this.onWarn?.(warning);
      return undefined;
    }
    const now = opts?.now;
    if (now !== undefined) {
      if (typeof now !== 'number' || !Number.isFinite(now)) {
        const warning: ScheduleWarning = {
          field: 'sting.now',
          message: 'scheduleSting() requires a finite number for opts.now when provided (skipped)',
        };
        this.lastWarnings.push(warning);
        this.onWarn?.(warning);
        return undefined;
      }
      if (this.isEntryOnCooldown(this.stingCooldowns.get(resourceId), now)) {
        return undefined;
      }
    }
    const normalizedDuck = this.normalizeStingDuck(opts?.duck);
    const params: Record<string, unknown> = {};
    if (opts?.fadeMs !== undefined) params.fadeMs = opts.fadeMs;
    if (normalizedDuck) params.duck = { ...normalizedDuck };
    const priority = opts?.priority ?? this.domainPriorities.music;
    const raw: AudioCommand = {
      domain: 'music',
      action: 'play',
      resourceId,
      priority,
      timing: 0,
      params,
    };
    const resolved = this.resolveCommand(raw);
    if (typeof now === 'number' && Number.isFinite(now)) {
      this.stingCooldowns.set(resourceId, {
        resourceId,
        lastPlayedMs: now,
        cooldownMs: this.cooldownFor(resourceId),
      });
    }
    const sting: AudioCommand = { ...resolved, action: 'sting' };
    const duckCmd: AudioCommand | undefined = normalizedDuck
      ? {
          domain: normalizedDuck.target,
          action: 'duck',
          resourceId: '__all__',
          priority: sting.priority,
          timing: 0,
          params: {
            duckLevel: normalizedDuck.duckLevel,
            fadeMs: normalizedDuck.fadeMs,
            reason: 'sting',
          },
        }
      : undefined;
    return duckCmd ? { sting, duckCmd } : { sting };
  }

  /** Clear all cooldowns (e.g. on scene change). */
  clearCooldowns(): void {
    this.cooldowns.clear();
    this.stingCooldowns.clear();
  }

  /**
   * Reset all runtime scheduling state (cooldowns, active layers, active music,
   * warnings) — e.g. on save LOAD or timeline rebase (F-da18a721).
   */
  reset(): void {
    this.cooldowns.clear();
    this.stingCooldowns.clear();
    this.activeLayers.clear();
    this.activeMusicId = null;
    this.lastWarnings = [];
  }

  /**
   * Warnings raised by the most recent {@link schedule} call. Empty when the
   * last plan scheduled cleanly. Lets consumers that did not supply an `onWarn`
   * callback still inspect why an incomplete plan produced no commands.
   */
  getLastWarnings(): ScheduleWarning[] {
    return [...this.lastWarnings];
  }

  /**
   * Rewrite a play/crossfade/start/stop/intensify/soften command's resourceId
   * from a logical effectId to an ingested audio hash (or variant filename)
   * when a file-source entry exists (F-b82f6f77, F-9dc26e9d).
   */
  private resolveCommand(cmd: AudioCommand): AudioCommand {
    const registry = this.soundRegistry;
    if (!registry) return cmd;
    if (
      cmd.action !== 'play' &&
      cmd.action !== 'crossfade' &&
      cmd.action !== 'start' &&
      cmd.action !== 'stop' &&
      cmd.action !== 'intensify' &&
      cmd.action !== 'soften'
    ) return cmd;
    if (!cmd.resourceId) return cmd;
    if (
      cmd.domain !== 'sfx' &&
      cmd.domain !== 'ambient' &&
      cmd.domain !== 'music' &&
      cmd.domain !== 'voice'
    ) return cmd;
    const entry = registry.get(cmd.resourceId);
    if (!entry || entry.source !== 'file') return cmd;
    const variant = registry.pickVariant(cmd.resourceId, this.variantRoll);
    const hash =
      variant && entry.hashes && Object.hasOwn(entry.hashes, variant)
        ? entry.hashes[variant]
        : undefined;
    const resourceId = hash ?? variant ?? cmd.resourceId;
    if (resourceId === cmd.resourceId) return cmd;
    return {
      ...cmd,
      resourceId,
      params: {
        ...cmd.params,
        effectId: cmd.resourceId,
        ...(variant ? { variant } : {}),
        ...(hash ? { hash } : {}),
      },
    };
  }

  /**
   * Build ducking commands based on active triggers, deduplicated per target
   * domain by deepest duckLevel, highest trigger priority, and corresponding
   * fadeMs (F-fc98fab3).
   */
  private buildDuckingCommands(commands: AudioCommand[]): AudioCommand[] {
    const triggerDomains = new Set(commands.filter((c) => c.action === 'play').map((c) => c.domain));
    const byTarget = new Map<AudioDomain, { duckLevel: number; fadeMs: number; priority: number }>();

    for (const rule of this.duckingRules) {
      if (!triggerDomains.has(rule.trigger)) continue;
      const priority = this.domainPriorities[rule.trigger];
      const existing = byTarget.get(rule.target);
      if (!existing) {
        byTarget.set(rule.target, {
          duckLevel: rule.duckLevel,
          fadeMs: rule.fadeMs,
          priority,
        });
      } else {
        const nextPriority = Math.max(existing.priority, priority);
        if (rule.duckLevel < existing.duckLevel) {
          byTarget.set(rule.target, {
            duckLevel: rule.duckLevel,
            fadeMs: rule.fadeMs,
            priority: nextPriority,
          });
        } else if (rule.duckLevel === existing.duckLevel && priority > existing.priority) {
          byTarget.set(rule.target, {
            duckLevel: existing.duckLevel,
            fadeMs: rule.fadeMs,
            priority: nextPriority,
          });
        } else {
          existing.priority = nextPriority;
        }
      }
    }

    const ducking: AudioCommand[] = [];
    for (const [target, chosen] of byTarget) {
      ducking.push({
        domain: target,
        action: 'duck',
        resourceId: '__all__',
        priority: chosen.priority,
        timing: 0,
        params: { duckLevel: chosen.duckLevel, fadeMs: chosen.fadeMs },
      });
    }

    return ducking;
  }
}
