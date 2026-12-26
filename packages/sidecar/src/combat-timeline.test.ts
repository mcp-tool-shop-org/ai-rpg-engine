import { describe, it, expect } from 'vitest';
import { createTestEngine, type EngineModule, type ResolvedEvent } from '@ai-rpg-engine/core';
import {
  DIGEST_SPEC_VERSION,
  METHODS,
  METHOD_PARAMS,
  NOTIFICATIONS,
  type CombatTimelineSummary,
  type RpcMessage,
  type SnapshotResult,
  type SubmitActionResult,
  type TickNotification,
} from './protocol.js';
import { SidecarServer } from './server.js';
import { SidecarClient } from './client.js';
import { projectCombatTimeline } from './combat-timeline.js';
import { canonicalStateHash, stateHash } from './serializer.js';

function c2FixtureModule(): EngineModule {
  return {
    id: 'test-c2-fixture',
    version: '1.0.0',
    register(ctx) {
      ctx.actions.registerVerb('telegraph-turn', (action, world) => {
        world.modules['combat-c2'] = {
          activeTelegraphs: {
            ogre: {
              intentId: 'int-1',
              actorId: 'ogre',
              label: 'Crushing Overhead',
              targetIds: ['hero'],
              countdown: 2,
              interruptTags: ['heavy', 'stun'],
              damageMultiplierQ: 1_500_000,
            },
          },
          interruptedTelegraphs: [],
          shieldStates: {
            ogre: { current: 3, max: 3, weaknesses: ['fire', 'heavy'] },
          },
          brokenEntities: {},
        };
        return [
          {
            id: `evt-telegraph-${world.meta.tick}`,
            tick: world.meta.tick,
            type: 'combat.intent.telegraphed',
            actorId: 'ogre',
            payload: {
              actorId: 'ogre',
              intentId: 'int-1',
              label: 'Crushing Overhead',
              targetIds: ['hero'],
              countdown: 2,
              interruptTags: ['heavy', 'stun'],
            },
            presentation: { priority: 'high', soundCues: ['combat.intent.telegraphed'] },
          },
        ];
      });

      ctx.actions.registerVerb('break-turn', (_action, world) => {
        world.modules['combat-c2'] = {
          activeTelegraphs: {},
          interruptedTelegraphs: [
            {
              intentId: 'int-1',
              targetId: 'ogre',
              byActorId: 'hero',
              label: 'Crushing Overhead',
              matchedTag: 'heavy',
              tick: world.meta.tick,
            },
          ],
          shieldStates: {
            ogre: { current: 0, max: 3, weaknesses: ['fire', 'heavy'] },
          },
          brokenEntities: {
            ogre: { stunTurnsRemaining: 2, brokenAtTick: world.meta.tick, restoreShieldTo: 3 },
          },
        };
        return [
          {
            id: `evt-interrupt-${world.meta.tick}`,
            tick: world.meta.tick,
            type: 'combat.intent.interrupted',
            actorId: 'hero',
            payload: {
              targetId: 'ogre',
              byActorId: 'hero',
              intentId: 'int-1',
              label: 'Crushing Overhead',
              matchedTag: 'heavy',
            },
            presentation: { priority: 'high', soundCues: ['combat.intent.interrupted'] },
          },
          {
            id: `evt-break-${world.meta.tick}`,
            tick: world.meta.tick,
            type: 'combat.entity.broken',
            actorId: 'hero',
            payload: {
              targetId: 'ogre',
              attackerId: 'hero',
              stunTurns: 2,
            },
            presentation: { priority: 'high', soundCues: ['combat.entity.broken'] },
          },
        ];
      });
    },
  };
}

function makeEngine() {
  return createTestEngine({
    modules: [c2FixtureModule()],
    playerId: 'hero',
    startZone: 'arena',
    entities: [
      {
        id: 'hero',
        blueprintId: 'hero',
        type: 'player',
        name: 'Hero',
        tags: ['player'],
        stats: {},
        resources: { hp: 20 },
        statuses: [],
        zoneId: 'arena',
      },
      {
        id: 'ogre',
        blueprintId: 'ogre',
        type: 'enemy',
        name: 'Ogre',
        tags: ['enemy'],
        stats: {},
        resources: { hp: 30 },
        statuses: [],
        zoneId: 'arena',
      },
    ],
    zones: [{ id: 'arena', roomId: 'arena', name: 'Arena', tags: [], neighbors: [] }],
  });
}

describe('projectCombatTimeline (F-9b526a57)', () => {
  it('returns empty collections when world.modules["combat-c2"] is absent and never mutates world', () => {
    const engine = makeEngine();
    const before = structuredClone(engine.world);
    const tl = projectCombatTimeline(engine.world);
    expect(tl).toEqual({
      activeTelegraphs: {},
      interruptedTelegraphs: [],
      shieldStates: {},
      brokenEntities: {},
    });
    expect(engine.world).toEqual(before);
  });

  it('sanitizes prototype keys, quantizes numbers, and deduplicates interrupted events', () => {
    const engine = makeEngine();
    const polluted = JSON.parse(
      '{"__proto__":{"intentId":"bad"},"ogre":{"intentId":"int-1","actorId":"ogre","label":"Slam","targetIds":["hero",42],"countdown":1.12345678,"interruptTags":["stun"],"damageMultiplierQ":1500000}}',
    );
    engine.world.modules['combat-c2'] = {
      activeTelegraphs: polluted,
      interruptedTelegraphs: [
        { intentId: 'int-0', targetId: 'ogre', byActorId: 'hero', label: 'Sweep', matchedTag: 'stun', tick: 3 },
      ],
      shieldStates: {
        ogre: { current: Number.NaN, max: 4, weaknesses: ['fire', null] },
      },
      brokenEntities: {
        ogre: { stunTurnsRemaining: 2, brokenAtTick: 3, restoreShieldTo: 4 },
      },
    };
    const events: ResolvedEvent[] = [
      {
        id: 'evt-dup',
        tick: 3,
        type: 'combat.intent.interrupted',
        payload: { intentId: 'int-0', targetId: 'ogre', byActorId: 'hero', label: 'Sweep', matchedTag: 'stun' },
      },
      {
        id: 'evt-new',
        tick: 4,
        type: 'combat.intent.interrupted',
        payload: { intentId: 'int-2', targetId: 'ogre', byActorId: 'hero', label: 'Roar', matchedTag: 'heavy' },
      },
    ];

    const tl = projectCombatTimeline(engine.world, events);
    expect(Object.keys(tl.activeTelegraphs)).toEqual(['ogre']);
    expect(tl.activeTelegraphs.ogre).toEqual({
      intentId: 'int-1',
      actorId: 'ogre',
      label: 'Slam',
      targetIds: ['hero'],
      countdown: 1.123457,
      interruptTags: ['stun'],
      damageMultiplierQ: 1500000,
    });
    expect(tl.interruptedTelegraphs).toEqual([
      { intentId: 'int-0', targetId: 'ogre', byActorId: 'hero', label: 'Sweep', matchedTag: 'stun', tick: 3 },
      { intentId: 'int-2', targetId: 'ogre', byActorId: 'hero', label: 'Roar', matchedTag: 'heavy', tick: 4 },
    ]);
    expect(tl.shieldStates.ogre).toEqual({ current: 0, max: 4, weaknesses: ['fire'] });
    expect(tl.brokenEntities.ogre).toEqual({ stunTurnsRemaining: 2, brokenAtTick: 3, restoreShieldTo: 4 });
  });
});

describe('sidecar capabilities.combatTimeline & SidecarServerOptions.felt (F-9b526a57, F-ada7105a)', () => {
  it('keeps METHOD_PARAMS.submitAction and DIGEST_SPEC_VERSION === 2 untouched', () => {
    expect(DIGEST_SPEC_VERSION).toBe(2);
    expect(METHOD_PARAMS[METHODS.SUBMIT_ACTION]).toEqual([
      'verb',
      'targetIds',
      'toolId',
      'parameters',
      'actorId',
    ]);
  });

  it('omits combatTimeline when not negotiated and echoes + attaches it without altering state hashes when negotiated', () => {
    const engineA = makeEngine();
    const sentA: RpcMessage[] = [];
    const serverA = new SidecarServer({ engine: engineA, engineVersion: '4.2.0-test' }, (m) => sentA.push(m));
    serverA.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: { capabilities: { canonicalHashes: true } } });
    expect(serverA.capabilities.combatTimeline).toBeUndefined();
    serverA.handle({ jsonrpc: '2.0', id: 2, method: METHODS.SNAPSHOT, params: {} });
    serverA.handle({ jsonrpc: '2.0', id: 3, method: METHODS.SUBMIT_ACTION, params: { verb: 'telegraph-turn' } });
    serverA.handle({ jsonrpc: '2.0', id: 4, method: METHODS.ADVANCE, params: { rounds: 1 } });

    const snapA = sentA.find((m) => m.id === 2)?.result as SnapshotResult;
    const actA = sentA.find((m) => m.id === 3)?.result as SubmitActionResult;
    const advA = sentA.find((m) => m.id === 4)?.result as SubmitActionResult;
    expect(snapA.combatTimeline).toBeUndefined();
    expect(actA.combatTimeline).toBeUndefined();
    expect(advA.combatTimeline).toBeUndefined();
    for (const msg of sentA.filter((m) => m.method === NOTIFICATIONS.TICK)) {
      expect((msg.params as TickNotification).combatTimeline).toBeUndefined();
    }

    const engineB = makeEngine();
    const sentB: RpcMessage[] = [];
    const serverB = new SidecarServer({ engine: engineB, engineVersion: '4.2.0-test' }, (m) => sentB.push(m));
    serverB.handle({
      jsonrpc: '2.0',
      id: 1,
      method: METHODS.INITIALIZE,
      params: { capabilities: { canonicalHashes: true, combatTimeline: true } },
    });
    expect(serverB.capabilities.combatTimeline).toBe(true);
    serverB.handle({ jsonrpc: '2.0', id: 2, method: METHODS.SNAPSHOT, params: {} });
    serverB.handle({ jsonrpc: '2.0', id: 3, method: METHODS.SUBMIT_ACTION, params: { verb: 'telegraph-turn' } });
    serverB.handle({ jsonrpc: '2.0', id: 4, method: METHODS.ADVANCE, params: { rounds: 1 } });
    serverB.handle({ jsonrpc: '2.0', id: 5, method: METHODS.SUBMIT_ACTION, params: { verb: 'break-turn' } });

    const snapB = sentB.find((m) => m.id === 2)?.result as SnapshotResult;
    const actB = sentB.find((m) => m.id === 3)?.result as SubmitActionResult;
    const advB = sentB.find((m) => m.id === 4)?.result as SubmitActionResult;
    const brkB = sentB.find((m) => m.id === 5)?.result as SubmitActionResult;

    // Hashes must be byte-identical whether combatTimeline is on or off.
    expect(snapB.hash).toBe(snapA.hash);
    expect(snapB.canonicalHash).toBe(snapA.canonicalHash);
    expect(actB.hash).toBe(actA.hash);
    expect(actB.canonicalHash).toBe(actA.canonicalHash);
    expect(advB.hash).toBe(advA.hash);
    expect(advB.canonicalHash).toBe(advA.canonicalHash);
    expect(brkB.hash).toBe(stateHash(engineB.world));
    expect(brkB.canonicalHash).toBe(canonicalStateHash(engineB.world));

    expect(snapB.combatTimeline).toEqual({
      activeTelegraphs: {},
      interruptedTelegraphs: [],
      shieldStates: {},
      brokenEntities: {},
    });
    expect(actB.combatTimeline?.activeTelegraphs.ogre?.label).toBe('Crushing Overhead');
    expect(actB.combatTimeline?.shieldStates.ogre).toEqual({ current: 3, max: 3, weaknesses: ['fire', 'heavy'] });
    expect(advB.combatTimeline?.activeTelegraphs.ogre?.label).toBe('Crushing Overhead');
    expect(brkB.combatTimeline?.brokenEntities.ogre?.stunTurnsRemaining).toBe(2);
    expect(brkB.combatTimeline?.interruptedTelegraphs).toHaveLength(1);

    const ticksB = sentB
      .filter((m) => m.method === NOTIFICATIONS.TICK)
      .map((m) => m.params as TickNotification);
    expect(ticksB).toHaveLength(3);
    expect(ticksB[0].combatTimeline).toEqual(actB.combatTimeline);
    expect(ticksB[1].combatTimeline).toEqual(advB.combatTimeline);
    expect(ticksB[2].combatTimeline).toEqual(brkB.combatTimeline);

    serverA.detach();
    serverB.detach();
  });

  it('rejects non-boolean capabilities.combatTimeline with INVALID_PARAMS', () => {
    const engine = makeEngine();
    const sent: RpcMessage[] = [];
    const server = new SidecarServer({ engine, engineVersion: '4.2.0-test' }, (m) => sent.push(m));
    server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: METHODS.INITIALIZE,
      params: { capabilities: { combatTimeline: 'yes' } },
    });
    const reply = sent.find((m) => m.id === 1);
    const err = reply?.error as { code?: number; message?: string } | undefined;
    expect(err?.code).toBe(-32602);
    expect(err?.message).toContain('capabilities.combatTimeline');
    server.detach();
  });

  it('threads SidecarServerOptions.felt into session FeltPresenter for custom C2 audio assets (F-ada7105a)', async () => {
    const engine = makeEngine();
    const clientRef: { current?: SidecarClient } = {};
    const server = new SidecarServer(
      {
        engine,
        engineVersion: '4.2.0-test',
        felt: {
          resolveSoundCue: (cue) =>
            cue === 'combat.entity.broken'
              ? { effectId: 'custom_c2_break', timing: 'immediate', intensity: 1.0 }
              : { effectId: cue, timing: 'with-text', intensity: 0.5 },
          resolveMusicSting: (cue) =>
            cue === 'combat.entity.broken' ? { trackId: 'custom_c2_break_sting' } : undefined,
        },
      },
      (msg) => clientRef.current?.handle(msg),
    );
    const client = new SidecarClient((msg) => server.handle(msg));
    clientRef.current = client;

    await client.initialize({ notifications: true, hashes: true, audio: true, combatTimeline: true });
    await client.snapshot();
    const res = await client.request<SubmitActionResult>(METHODS.SUBMIT_ACTION, { verb: 'break-turn' });

    expect(res.felt?.tone).toBe('combat');
    expect(res.felt?.urgency).toBe('critical');
    expect(res.felt?.interruptibility).toBe('soft-lock');
    expect(res.felt?.audio.some((c) => c.domain === 'sfx' && c.resourceId === 'custom_c2_break')).toBe(true);
    expect(res.felt?.audio.some((c) => c.action === 'sting' && c.resourceId === 'custom_c2_break_sting')).toBe(true);
    expect((res.combatTimeline as CombatTimelineSummary | undefined)?.brokenEntities.ogre?.stunTurnsRemaining).toBe(2);
    server.detach();
  });
});
